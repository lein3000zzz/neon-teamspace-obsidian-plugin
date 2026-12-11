import { describe, expect, it } from "vitest";

import { NeonClient, staticToken } from "../../src/api/client";
import { NeonApiError } from "../../src/api/errors";
import { ANSWER_WAIT, answerWait, limited, type Http, type HttpTimers } from "../../src/api/http";
import { MemoryBases } from "../../src/sync/index-store";
import { PathLinks } from "../../src/sync/links";
import { SyncEngine } from "../../src/sync/engine";
import { MemoryStateFiles, StateStore } from "../../src/sync/state";
import { ManualTimers } from "../fixtures/sync";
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
  });

  it("waits longer for a large upload or download", () => {
    const url = "https://neon.example.com/api/v1/files/f";
    expect(answerWait({ url, method: "GET", expectedBytes: 0 })).toBe(ANSWER_WAIT);
    expect(answerWait({ url, method: "GET", expectedBytes: 10 * 1024 * 1024 })).toBe(
      ANSWER_WAIT + 40_000,
    );
    expect(
      answerWait({
        url: "https://x/api/v1/pages/p/files",
        method: "POST",
        body: new ArrayBuffer(512 * 1024),
      }),
    ).toBe(ANSWER_WAIT + 2_000);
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
