import * as http from "node:http";

import { afterEach, describe, expect, it, vi } from "vitest";

import { LOOPBACK_PATH, PROTOCOL_REDIRECT } from "../../src/auth/oauth";
import {
  ProtocolCallbacks,
  loopbackRedirect,
  type HttpServerModule,
} from "../../src/auth/redirect";

const timers = {
  setTimeout: (callback: () => void, ms: number): number =>
    setTimeout(callback, ms) as unknown as number,
  clearTimeout: (id: number): void => clearTimeout(id),
};

afterEach(() => {
  vi.useRealTimers();
});

/** A GET to the loopback server, as the browser sends it. */
function get(url: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    http
      .get(url, (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => (body += chunk));
        response.on("end", () => resolve({ status: response.statusCode ?? 0, body }));
      })
      .on("error", reject);
  });
}

describe("ProtocolCallbacks", () => {
  it("hands an obsidian:// callback to the sign-in that waits for its state", async () => {
    const callbacks = new ProtocolCallbacks(timers);
    const redirect = callbacks.redirect();
    expect(redirect.uri).toBe(PROTOCOL_REDIRECT);
    const waiting = redirect.wait("state-1");
    expect(callbacks.deliver({ code: "c", state: "other" })).toBe(false);
    expect(callbacks.deliver({ code: "c" })).toBe(false);
    expect(callbacks.deliver({ code: "c", state: "state-1" })).toBe(true);
    expect(await waiting).toEqual({ code: "c", state: "state-1" });
    expect(callbacks.deliver({ code: "again", state: "state-1" })).toBe(false);
  });

  it("gives up after the timeout", async () => {
    vi.useFakeTimers();
    const callbacks = new ProtocolCallbacks({
      setTimeout: (callback, ms) => setTimeout(callback, ms) as unknown as number,
      clearTimeout: (id) => clearTimeout(id),
    });
    const waiting = callbacks.redirect(1000).wait("s");
    vi.advanceTimersByTime(1001);
    await expect(waiting).rejects.toThrow(/did not come back/);
    expect(callbacks.deliver({ state: "s" })).toBe(false);
  });

  it("cancels a sign-in when its redirect closes, or the plugin unloads", async () => {
    const callbacks = new ProtocolCallbacks(timers);
    const first = callbacks.redirect();
    const waiting = first.wait("a");
    first.close();
    await expect(waiting).rejects.toThrow(/cancelled/);
    const second = callbacks.redirect().wait("b");
    callbacks.cancelAll();
    await expect(second).rejects.toThrow(/cancelled/);
    expect(callbacks.deliver({ state: "b" })).toBe(false);
  });
});

describe("loopbackRedirect", () => {
  const module = http as unknown as HttpServerModule;

  it("listens on 127.0.0.1 and takes the callback for its state", async () => {
    const redirect = await loopbackRedirect(module, timers);
    try {
      const url = new URL(redirect.uri);
      expect(url.hostname).toBe("127.0.0.1");
      expect(url.pathname).toBe(LOOPBACK_PATH);
      const waiting = redirect.wait("s1");
      const other = await get(`${url.origin}/elsewhere`);
      expect(other.status).toBe(404);
      const page = await get(`${redirect.uri}?code=c&state=s1&iss=x`);
      expect(page.status).toBe(200);
      expect(page.body).toContain("go back to Obsidian");
      expect(await waiting).toEqual({ code: "c", state: "s1", iss: "x" });
    } finally {
      redirect.close();
    }
  });

  it("cancels the wait and stops listening when it closes before the browser comes back", async () => {
    let handler: Parameters<HttpServerModule["createServer"]>[0] | null = null;
    let closes = 0;
    const fake: HttpServerModule = {
      createServer: (handle) => {
        handler = handle;
        return {
          listen: (_port, _host, callback) => callback(),
          address: () => ({ port: 4321 }),
          close: () => (closes += 1),
          on: () => undefined,
        };
      },
    };
    const redirect = await loopbackRedirect(fake, timers);
    const waiting = redirect.wait("s3");
    redirect.close();
    await expect(waiting).rejects.toThrow(/cancelled/);
    expect(closes).toBe(1);
    const answered: number[] = [];
    handler!(
      { method: "GET", url: `${LOOPBACK_PATH}?code=c&state=s3` },
      { writeHead: (status) => answered.push(status), end: () => undefined },
    );
    expect(answered).toEqual([410]);
    await expect(redirect.wait("s3")).rejects.toThrow(/cancelled/);
    redirect.close();
    expect(closes).toBe(1);
  });

  it("keeps a callback that came before the wait, and ignores another state", async () => {
    const redirect = await loopbackRedirect(module, timers);
    try {
      await get(`${redirect.uri}?code=wrong&state=other`);
      await get(`${redirect.uri}?code=c&state=s2`);
      expect(await redirect.wait("s2")).toEqual({ code: "c", state: "s2" });
    } finally {
      redirect.close();
    }
  });
});
