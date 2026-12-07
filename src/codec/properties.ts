/**
 * A database row's properties as a note's front matter, and back. Each property is a key named
 * after it, with its value as Obsidian's properties show it: text, a number, a checkbox, an
 * option's name, a list of names, or a date. A date with an end is written `start/end`, as ISO
 * 8601 writes an interval. Computed properties are written but never sent back.
 */

/** An option of a select, multi-select or status property. */
export interface PropertyOption {
  id: string;
  name: string;
}

/** A property of a row's database, with the row's value, as the server reads it out. */
export interface RowProperty {
  id: string;
  name: string;
  type: string;
  /** The value as the API gives it: options and people by id; null without one. */
  value: unknown;
  /** The value as people read it; null without one. */
  text: string | null;
  /** The check a write of the property may send, when the server gives one. */
  etag?: string;
  /** A select's, multi-select's or status's options. */
  options?: PropertyOption[];
}

/** A member of the workspace, for person properties. */
export interface Member {
  id: string;
  name: string;
}

export interface Row {
  properties: readonly RowProperty[];
  members?: readonly Member[];
}

/** Properties the server computes, which take no value. */
const COMPUTED = new Set([
  "unique_id",
  "created_time",
  "created_by",
  "last_edited_time",
  "last_edited_by",
]);

/** Whether a property's value can be written. */
export function writable(property: RowProperty): boolean {
  return property.type !== "title" && !COMPUTED.has(property.type);
}

function names(
  ids: unknown,
  lookup: ReadonlyMap<string, string>,
  text: string | null,
): string[] | null {
  if (Array.isArray(ids)) {
    const found = ids.map((id) => (typeof id === "string" ? (lookup.get(id) ?? id) : String(id)));
    return found.length > 0 ? found : null;
  }
  if (typeof ids === "string") return [lookup.get(ids) ?? ids];
  return text === null || text === "" ? null : text.split(", ");
}

function optionsOf(property: RowProperty): Map<string, string> {
  return new Map((property.options ?? []).map((option) => [option.id, option.name]));
}

function membersOf(row: Row): Map<string, string> {
  return new Map((row.members ?? []).map((member) => [member.id, member.name]));
}

/** A property's value as front matter holds it, or null for none. */
export function frontmatterValue(property: RowProperty, row: Row): unknown {
  const { value, text } = property;
  switch (property.type) {
    case "text":
    case "url":
      return typeof value === "string" && value !== "" ? value : null;
    case "number":
      return typeof value === "number" ? value : null;
    case "checkbox":
      return value === true;
    case "select":
    case "status":
      if (typeof value === "string") return optionsOf(property).get(value) ?? text ?? value;
      return null;
    case "multi_select":
      return names(value, optionsOf(property), text);
    case "person":
    case "created_by":
    case "last_edited_by":
      return names(value, membersOf(row), text);
    case "date": {
      if (typeof value === "string") return value;
      if (value !== null && typeof value === "object") {
        const { start, end } = value as { start?: unknown; end?: unknown };
        if (typeof start !== "string") return null;
        return typeof end === "string" ? `${start}/${end}` : start;
      }
      return null;
    }
    case "created_time":
    case "last_edited_time":
      return typeof value === "string" ? value : null;
    default:
      return text === null || text === "" ? null : text;
  }
}

/** A row's properties as front matter, in the database's order, its title left out. */
export function rowFrontmatter(row: Row): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const property of row.properties) {
    if (property.type === "title") continue;
    out[property.name] = frontmatterValue(property, row);
  }
  return out;
}

/** A value as the comparison sees it: empty values are null, lists keep their order. */
function normalise(value: unknown): unknown {
  if (value === undefined || value === null || value === "") return null;
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) {
    const items = value
      .filter((item) => item !== null && item !== "")
      .map((item) => normalise(item));
    return items.length > 0 ? items : null;
  }
  return value;
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(normalise(a)) === JSON.stringify(normalise(b));
}

/** What a push would change in a row's properties, from its note's front matter. */
export interface RowChanges {
  /** The new values by property id, as `PATCH /api/v1/rows/{id}` takes them; null clears. */
  values: Record<string, unknown>;
  /** The check of each changed property, by id, when the server gave one. */
  expect: Record<string, string>;
  /** The properties whose new value cannot be sent, and why. */
  problems: Array<{ property: string; message: string }>;
}

type Converted = { value: unknown } | { problem: string };

function list(value: unknown): unknown[] {
  if (value === null || value === undefined || value === "") return [];
  return Array.isArray(value) ? value : [value];
}

function byName(entries: readonly PropertyOption[], name: unknown): string | null {
  if (typeof name !== "string") return null;
  const wanted = name.trim().toLowerCase();
  const found = entries.find((entry) => entry.id === name || entry.name.toLowerCase() === wanted);
  return found?.id ?? null;
}

function day(value: unknown): string | null {
  if (value instanceof Date) {
    const iso = value.toISOString();
    return iso.endsWith("T00:00:00.000Z") ? iso.slice(0, 10) : iso;
  }
  if (typeof value !== "string") return null;
  const text = value.trim();
  return /^\d{4}-\d{2}-\d{2}(?:[T ][0-9:.]+(?:Z|[+-]\d{2}:?\d{2})?)?$/.test(text) ? text : null;
}

/** The API value of a property, from what front matter holds. */
function convert(property: RowProperty, value: unknown, row: Row): Converted {
  if (normalise(value) === null) {
    return { value: property.type === "checkbox" ? false : null };
  }
  switch (property.type) {
    case "text":
    case "url":
      if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
        return { value: String(value) };
      }
      return { problem: "takes text" };
    case "number": {
      const number =
        typeof value === "number" ? value : typeof value === "string" ? Number(value.trim()) : NaN;
      return Number.isFinite(number) ? { value: number } : { problem: "takes a number" };
    }
    case "checkbox":
      if (typeof value === "boolean") return { value };
      if (value === "true" || value === "false") return { value: value === "true" };
      return { problem: "takes true or false" };
    case "select":
    case "status": {
      const id = byName(property.options ?? [], value);
      return id === null
        ? { problem: `has no option named ${JSON.stringify(value)}` }
        : { value: id };
    }
    case "multi_select": {
      const ids: string[] = [];
      for (const name of list(value)) {
        const id = byName(property.options ?? [], name);
        if (id === null) return { problem: `has no option named ${JSON.stringify(name)}` };
        ids.push(id);
      }
      return { value: ids };
    }
    case "person": {
      const members = (row.members ?? []).map((member) => ({ id: member.id, name: member.name }));
      const ids: string[] = [];
      for (const name of list(value)) {
        const id = byName(members, name);
        if (id === null) return { problem: `names no member called ${JSON.stringify(name)}` };
        ids.push(id);
      }
      return { value: ids };
    }
    case "date": {
      if (typeof value === "string" && value.includes("/")) {
        const [start, end] = value.split("/", 2);
        const from = day(start);
        const to = day(end);
        return from !== null && to !== null
          ? { value: { start: from, end: to } }
          : { problem: "takes a date" };
      }
      const point = day(value);
      return point === null ? { problem: "takes a date" } : { value: point };
    }
    default:
      return { problem: "cannot be written" };
  }
}

/**
 * What changed in a row's properties, comparing its note's front matter with the row as it was
 * pulled. A key the front matter no longer has changes nothing; an empty value clears the
 * property.
 */
export function rowChanges(frontmatter: Readonly<Record<string, unknown>>, row: Row): RowChanges {
  const changes: RowChanges = { values: {}, expect: {}, problems: [] };
  for (const property of row.properties) {
    if (!writable(property) || !Object.hasOwn(frontmatter, property.name)) continue;
    const current = frontmatter[property.name];
    if (same(current, frontmatterValue(property, row))) continue;
    const converted = convert(property, current, row);
    if ("problem" in converted) {
      changes.problems.push({
        property: property.name,
        message: `${property.name} ${converted.problem}`,
      });
      continue;
    }
    changes.values[property.id] = converted.value;
    if (property.etag !== undefined) changes.expect[property.id] = property.etag;
  }
  return changes;
}
