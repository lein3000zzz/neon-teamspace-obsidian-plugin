import { describe, expect, it } from "vitest";

import { NeonClient, staticToken } from "../../src/api/client";
import { NeonApiError } from "../../src/api/errors";
import { ANSWER_WAIT, answerWait, limited, type Http, type HttpTimers } from "../../src/api/http";
import { MemoryBases } from "../../src/sync/index-store";
import { PathLinks } from "../../src/sync/links";
import { SyncEngine } from "../../src/sync/engine";
import { MemoryStateFiles, StateStore } from "../../src/sync/state";
import { ManualTimers, harness } from "../fixtures/sync";
import { MemoryVault } from "../fixtures/vault";

/** A server that takes every request and never answers. */
const silent: Http = () => new Promise(() => undefined);

/** Timers whose waits end as soon as the test lets promises run. */
const prompt: HttpTimers = {
  setTimeout: (callback) => {
    void Promise.resolve().then(callback);
    return 1;
  },
  clearTimeout: () => undefined,
};

describe("a request with no answer", () => {
  it("fails once its wait is over, as no answer does", async () => {
    const timers = new ManualTimers();
    const http = limited(silent, timers);
    let failed: unknown = null;
    void http({ url: "https://neon.example.com/api/v1/whoami", method: "GET" }).catch(
      (error: unknown) => {
        failed = error;
      },
    );
    timers.advance(ANSWER_WAIT - 1);
    await Promise.resolve();
    expect(failed).toBeNull();
    timers.advance(1);
    await Promise.resolve();
    expect(failed).toBeInstanceOf(Error);
  });

  it("is a transient error of the client, which a sync sends again", async () => {
    const api = new NeonClient(
      "https://neon.example.com",
      limited(silent, prompt),
      staticToken("t"),
    );
    const error = await api.whoami().catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(NeonApiError);
    expect((error as NeonApiError).transient).toBe(true);
    expect((error as NeonApiError).code).toBe("timed_out");
  });

  it("waits for a file as long as a slow line takes, up to Neon's own limit", () => {
    const url = "https://neon.example.com/api/v1/files/f";
    expect(answerWait({ url, method: "GET", expectedBytes: 0 })).toBe(ANSWER_WAIT);
    // 32 KiB a second, about 256 kbit/s.
    expect(answerWait({ url, method: "GET", expectedBytes: 10 * 1024 * 1024 })).toBe(
      ANSWER_WAIT + 320_000,
    );
    const upload = (bytes: number) =>
      answerWait({
        url: "https://x/api/v1/pages/p/files",
        method: "POST",
        body: new ArrayBuffer(bytes),
      });
    expect(upload(512 * 1024)).toBe(ANSWER_WAIT + 16_000);
    // A 20 MiB file on a 1 Mbit/s uplink takes 160 seconds.
    expect(upload(20 * 1024 * 1024)).toBeGreaterThan(160_000);
    expect(upload(1024 * 1024 * 1024)).toBe(16 * 60_000);
    // JSON is small: a minute, and a second for each 256 KiB.
    expect(
      answerWait({
        url: "https://x/api/v1/pages/p/markdown",
        method: "PATCH",
        body: "x".repeat(512 * 1024),
      }),
    ).toBe(ANSWER_WAIT + 2_000);
  });

  it("is not sent again beside itself in the sync, as it may still be under way", async () => {
    const h = harness();
    const id = h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Photos", "Text");
    await h.engine.sync();
    await h.vault.writeBinary("big.pdf", new ArrayBuffer(1024));
    await h.vault.write("Neon/Acme/General/Photos.md", "Text\n\n![[big.pdf]]\n");
    let uploads = 0;
    h.neon.uploadFile = () => {
      uploads += 1;
      return Promise.reject(
        new NeonApiError(0, "timed_out", "Neon did not answer: no answer within 700 seconds"),
      );
    };

    const result = await h.engine.sync();

    expect(uploads).toBe(1);
    expect(result.errors[0]!.message).toBe(
      "Could not upload big.pdf: Neon did not answer: no answer within 700 seconds",
    );
    expect(h.neon.textOf(id)).toBe("Text");
  });

  it("ends the sync, and lets the next one run", async () => {
    const vault = new MemoryVault();
    const timers = new ManualTimers();
    const api = new NeonClient(
      "https://neon.example.com",
      limited(silent, prompt),
      staticToken("t"),
    );
    const engine = new SyncEngine({
      api: () => api,
      vault,
      links: new PathLinks(() => [...vault.files.keys()]),
      states: new StateStore(new MemoryStateFiles(), "device"),
      bases: new MemoryBases(),
      settings: () => ({
        server: "https://neon.example.com",
        root: "Neon",
        attachments: "_attachments",
        workspaces: ["w"],
        syncs: true,
      }),
      lineBreaks: () => "hard",
      claimRoot: () => Promise.resolve(true),
      confirmFirstSync: () => Promise.resolve(true),
      timers,
      sleep: () => Promise.resolve(),
    });

    const first = await engine.sync();
    expect(first.ran).toBe(false);
    expect(engine.busy).toBe(false);
    const second = await engine.sync();
    expect(second.ran).toBe(false);
  });
});
