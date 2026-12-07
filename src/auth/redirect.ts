/**
 * The two ways the browser comes back after the consent page: Obsidian's own URI,
 * `obsidian://neon-teamspace/auth`, which every platform has, and a loopback address on the
 * desktop app, for systems where the URI would open a second Obsidian. Either way only a
 * request this plugin started, named by its `state`, is answered.
 */

import { LOOPBACK_PATH, PROTOCOL_REDIRECT, SIGN_IN_TIMEOUT, type Redirect } from "./oauth";

interface Waiter {
  resolve(params: Record<string, string>): void;
  reject(error: Error): void;
  timer: number;
}

/** Hands what an `obsidian://` URI carried to the sign-in that waits for it. */
export class ProtocolCallbacks {
  private readonly waiting = new Map<string, Waiter>();

  constructor(
    private readonly timers: {
      setTimeout(callback: () => void, ms: number): number;
      clearTimeout(id: number): void;
    },
  ) {}

  /** Gives the parameters to the sign-in whose state they carry; false when none waits. */
  deliver(params: Record<string, string>): boolean {
    const state = params.state;
    const waiter = state === undefined ? undefined : this.waiting.get(state);
    if (state === undefined || waiter === undefined) return false;
    this.waiting.delete(state);
    this.timers.clearTimeout(waiter.timer);
    waiter.resolve(params);
    return true;
  }

  /** A redirect through the URI, for one sign-in. */
  redirect(timeout = SIGN_IN_TIMEOUT): Redirect {
    let state: string | null = null;
    return {
      uri: PROTOCOL_REDIRECT,
      wait: (expected) =>
        new Promise((resolve, reject) => {
          state = expected;
          const timer = this.timers.setTimeout(() => {
            this.waiting.delete(expected);
            reject(new Error("The browser did not come back; start signing in again."));
          }, timeout);
          this.waiting.set(expected, { resolve, reject, timer });
        }),
      close: () => {
        if (state === null) return;
        const waiter = this.waiting.get(state);
        if (waiter) {
          this.timers.clearTimeout(waiter.timer);
          this.waiting.delete(state);
          waiter.reject(new Error("Signing in was cancelled."));
        }
      },
    };
  }

  /** Ends every sign-in that waits, as the plugin unloads. */
  cancelAll(): void {
    for (const [state, waiter] of this.waiting) {
      this.timers.clearTimeout(waiter.timer);
      this.waiting.delete(state);
      waiter.reject(new Error("Signing in was cancelled."));
    }
  }
}

/** What the loopback redirect needs of Node's `http` module. */
export interface HttpServerModule {
  createServer(
    handler: (
      request: { url?: string | undefined; method?: string | undefined },
      response: {
        writeHead(status: number, headers: Record<string, string>): unknown;
        end(body?: string): unknown;
      },
    ) => void,
  ): {
    listen(port: number, host: string, callback: () => void): unknown;
    address(): { port: number } | string | null;
    close(): unknown;
    on(event: "error", listener: (error: Error) => void): unknown;
  };
}

const PAGE = (message: string): string =>
  `<!doctype html><meta charset="utf-8"><title>Neon Teamspace</title><p>${message}</p>`;

/**
 * A redirect to a server on 127.0.0.1, on a port the system picks; Neon accepts any port for a
 * loopback redirect URI it has registered.
 */
export async function loopbackRedirect(
  http: HttpServerModule,
  timers: { setTimeout(callback: () => void, ms: number): number; clearTimeout(id: number): void },
  timeout = SIGN_IN_TIMEOUT,
): Promise<Redirect> {
  let deliver: ((params: Record<string, string>) => void) | null = null;
  let fail: ((error: Error) => void) | null = null;
  let closed = false;
  const received: Record<string, string>[] = [];
  const server = http.createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (request.method !== "GET" || url.pathname !== LOOPBACK_PATH) {
      response.writeHead(404, { "Content-Type": "text/html; charset=utf-8" });
      response.end(PAGE("Not found."));
      return;
    }
    if (closed) {
      response.writeHead(410, { "Content-Type": "text/html; charset=utf-8" });
      response.end(PAGE("This sign-in has ended. Start it again in Obsidian."));
      return;
    }
    const params = Object.fromEntries(url.searchParams.entries());
    response.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    });
    response.end(PAGE("You can close this tab and go back to Obsidian."));
    if (deliver) deliver(params);
    else received.push(params);
  });
  const port = await new Promise<number>((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address !== null && typeof address === "object") resolve(address.port);
      else reject(new Error("The loopback server has no port."));
    });
  });
  let timer: number | null = null;
  return {
    uri: `http://127.0.0.1:${port}${LOOPBACK_PATH}`,
    wait: (state) =>
      new Promise((resolve, reject) => {
        if (closed) {
          reject(new Error("Signing in was cancelled."));
          return;
        }
        const accept = (params: Record<string, string>): boolean => {
          if (params.state !== state) return false;
          if (timer !== null) timers.clearTimeout(timer);
          deliver = null;
          fail = null;
          resolve(params);
          return true;
        };
        if (received.some(accept)) return;
        deliver = (params) => {
          accept(params);
        };
        fail = reject;
        timer = timers.setTimeout(() => {
          deliver = null;
          fail = null;
          reject(new Error("The browser did not come back; start signing in again."));
        }, timeout);
      }),
    // Ends the sign-in: a wait still pending fails, and the server takes no more callbacks.
    close: () => {
      if (closed) return;
      closed = true;
      if (timer !== null) timers.clearTimeout(timer);
      deliver = null;
      received.length = 0;
      const waiting = fail;
      fail = null;
      waiting?.(new Error("Signing in was cancelled."));
      server.close();
    },
  };
}
