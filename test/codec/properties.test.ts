import { parse, stringify } from "yaml";
import { describe, expect, it } from "vitest";

import { pull, pushRow, type Row, type Yaml } from "../../src/codec";
import { frontmatterBlock, splitFrontmatter } from "../../src/codec/frontmatter";
import { rowChanges, rowFrontmatter, writable } from "../../src/codec/properties";
import { fixtureLinks, NOTE_PATH } from "../fixtures/links";

const yaml: Yaml = {
  parse: (text) => parse(text) as unknown,
  stringify: (value) => stringify(value),
};

const row: Row = {
  members: [
    { id: "m1", name: "Ada Lovelace" },
    { id: "m2", name: "Grace Hopper" },
  ],
  properties: [
    { id: "p0", name: "Name", type: "title", value: "Fix login", text: "Fix login" },
    {
      id: "p1",
      name: "Status",
      type: "status",
      value: "o2",
      text: "In progress",
      etag: "e1",
      options: [
        { id: "o1", name: "To do" },
        { id: "o2", name: "In progress" },
        { id: "o3", name: "Done" },
      ],
    },
    {
      id: "p2",
      name: "Tags",
      type: "multi_select",
      value: ["t1", "t2"],
      text: "bug, auth",
      options: [
        { id: "t1", name: "bug" },
        { id: "t2", name: "auth" },
        { id: "t3", name: "ui" },
      ],
    },
    { id: "p3", name: "Owner", type: "person", value: ["m1"], text: "Ada Lovelace" },
    {
      id: "p4",
      name: "Due",
      type: "date",
      value: { start: "2026-12-10", end: "2026-12-12" },
      text: null,
    },
    { id: "p5", name: "Estimate", type: "number", value: 3, text: "3" },
    { id: "p6", name: "Done", type: "checkbox", value: null, text: null },
    {
      id: "p7",
      name: "Link",
      type: "url",
      value: "https://example.com",
      text: "https://example.com",
    },
    { id: "p8", name: "Notes", type: "text", value: null, text: null },
    { id: "p9", name: "ID", type: "unique_id", value: 42, text: "NW-42" },
    { id: "p10", name: "Created", type: "created_time", value: "2026-12-01T10:00:00Z", text: null },
  ],
};

describe("a row's properties as front matter", () => {
  it("are written by name, in order, as Obsidian's properties show them", () => {
    expect(rowFrontmatter(row)).toEqual({
      Status: "In progress",
      Tags: ["bug", "auth"],
      Owner: ["Ada Lovelace"],
      Due: "2026-12-10/2026-12-12",
      Estimate: 3,
      Done: false,
      Link: "https://example.com",
      Notes: null,
      ID: "NW-42",
      Created: "2026-12-01T10:00:00Z",
    });
    expect(Object.keys(rowFrontmatter(row))[0]).toBe("Status");
  });

  it("change nothing while the front matter says what was pulled", () => {
    expect(rowChanges(rowFrontmatter(row), row)).toEqual({ values: {}, expect: {}, problems: [] });
    expect(rowChanges({}, row).values).toEqual({});
  });

  it("send each changed value as the API takes it, with its check", () => {
    const changed = {
      ...rowFrontmatter(row),
      Status: "done",
      Tags: ["ui"],
      Owner: ["Grace Hopper", "m1"],
      Due: "2026-12-11",
      Estimate: "5",
      Done: true,
      Notes: "Written in Obsidian",
      ID: "NW-1",
    };
    expect(rowChanges(changed, row)).toEqual({
      values: {
        p1: "o3",
        p2: ["t3"],
        p3: ["m2", "m1"],
        p4: "2026-12-11",
        p5: 5,
        p6: true,
        p8: "Written in Obsidian",
      },
      expect: { p1: "e1" },
      problems: [],
    });
  });

  it("clear a value emptied in Obsidian", () => {
    const cleared = { ...rowFrontmatter(row), Status: null, Tags: [], Link: "", Due: null };
    expect(rowChanges(cleared, row).values).toEqual({ p1: null, p2: null, p4: null, p7: null });
  });

  it("read a date range, and a date YAML gave as a date", () => {
    const changed = { ...rowFrontmatter(row), Due: "2026-12-01/2026-12-31" };
    expect(rowChanges(changed, row).values).toEqual({
      p4: { start: "2026-12-01", end: "2026-12-31" },
    });
    const dated = { ...rowFrontmatter(row), Due: new Date("2026-12-24T00:00:00Z") };
    expect(rowChanges(dated, row).values).toEqual({ p4: "2026-12-24" });
  });

  it("refuse what the property cannot take, and send the rest", () => {
    const changed = {
      ...rowFrontmatter(row),
      Status: "Blocked",
      Tags: ["bug", "nope"],
      Owner: ["Nobody"],
      Estimate: "many",
      Due: "soon",
      Done: "yes",
      Notes: ["a", "list"],
      Link: "https://example.org",
    };
    const changes = rowChanges(changed, row);
    expect(changes.values).toEqual({ p7: "https://example.org" });
    expect(changes.problems.map((problem) => problem.property)).toEqual([
      "Status",
      "Tags",
      "Owner",
      "Due",
      "Estimate",
      "Done",
      "Notes",
    ]);
    expect(changes.problems[0]!.message).toBe('Status has no option named "Blocked"');
  });

  it("never write the title or a computed property", () => {
    expect(row.properties.filter(writable).map((property) => property.name)).not.toContain("ID");
    expect(row.properties.filter(writable).map((property) => property.name)).not.toContain("Name");
  });
});

describe("front matter", () => {
  it("is split from the body only at the very start", () => {
    expect(splitFrontmatter("---\na: 1\n---\nbody\n")).toEqual({
      block: "---\na: 1\n---\n",
      yaml: "a: 1",
      body: "body\n",
    });
    expect(splitFrontmatter("---\n---\nbody")).toEqual({
      block: "---\n---\n",
      yaml: "",
      body: "body",
    });
    expect(splitFrontmatter("text\n---\na: 1\n---\n").block).toBeNull();
    expect(splitFrontmatter("---\n\nA page's text\n\n---\n").block).toBeNull();
    expect(splitFrontmatter('---\n# a comment\n"quoted key": 1\n---\n').yaml).toBe(
      '# a comment\n"quoted key": 1',
    );
    expect(splitFrontmatter("---\nnot closed\n").block).toBeNull();
  });

  it("is written between two fences", () => {
    expect(frontmatterBlock("a: 1\n")).toBe("---\na: 1\n---\n");
    expect(frontmatterBlock("")).toBe("---\n---\n");
  });

  it("of a row note holds its properties and keeps the note's own keys", () => {
    const previous = "---\nStatus: To do\nmine: kept\n---\nOld body.\n";
    const { note } = pull({
      dialect: 1,
      index: fixtureLinks,
      path: NOTE_PATH,
      lineBreaks: "hard",
      markdown: "<!-- block a -->\nNew body.\n",
      previous,
      row,
      yaml,
    });
    const { yaml: written, body } = splitFrontmatter(note);
    expect(body).toBe("New body.\n");
    expect(parse(written!)).toEqual({ ...rowFrontmatter(row), mine: "kept" });
  });

  it("of a row note is left as written when it already says the same", () => {
    const written = frontmatterBlock(yaml.stringify({ ...rowFrontmatter(row), mine: 1 })).replace(
      "Status: In progress",
      "Status:     In progress",
    );
    const { note } = pull({
      dialect: 1,
      index: fixtureLinks,
      path: NOTE_PATH,
      lineBreaks: "hard",
      markdown: "<!-- block a -->\nBody.\n",
      previous: `${written}Body.\n`,
      row,
      yaml,
    });
    expect(note).toBe(`${written}Body.\n`);
  });

  it("of a row note is kept as written, and reported, when it does not read as keys", () => {
    for (const written of [
      "---\nStatus: Doing\nmy-notes: [unclosed\nreviewed: true\n---\n",
      "---\n# a list, not keys\n- a\n- b\n---\n",
    ]) {
      const pulled = pull({
        dialect: 1,
        index: fixtureLinks,
        path: NOTE_PATH,
        lineBreaks: "hard",
        markdown: "<!-- block a -->\nNew body.\n",
        previous: `${written}Body.\n`,
        row,
        yaml,
      });
      expect(pulled.note).toBe(`${written}New body.\n`);
      expect(pulled.frontmatterProblem).toBe(true);
    }
    const comments = pull({
      dialect: 1,
      index: fixtureLinks,
      path: NOTE_PATH,
      lineBreaks: "hard",
      markdown: "<!-- block a -->\nBody.\n",
      previous: "---\n# only a comment\n---\nBody.\n",
      row,
      yaml,
    });
    expect(comments.frontmatterProblem).toBe(false);
    expect(parse(splitFrontmatter(comments.note).yaml!)).toEqual(rowFrontmatter(row));
  });

  it("of a row note goes to its properties on a push", () => {
    expect(pushRow("Status: Done\nmine: 1", row, yaml).values).toEqual({ p1: "o3" });
    expect(pushRow(null, row, yaml).values).toEqual({});
  });

  it("needs YAML to pull a row", () => {
    expect(() =>
      pull({
        dialect: 1,
        index: fixtureLinks,
        path: NOTE_PATH,
        lineBreaks: "hard",
        markdown: "",
        row,
      }),
    ).toThrow(/YAML/);
  });
});
