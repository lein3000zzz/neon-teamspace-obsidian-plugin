/**
 * A proxy in front of Neon, on the container's loopback, which the plugin is pointed at: the
 * test holds answers back, as a slow network would, or never gives them. Obsidian reaches it at
 * `proxy.url`, an http address on 127.0.0.1, which the plugin takes without https.
 */

import { request as forward, createServer, type IncomingMessage, type Server } from "node:http";

import { NEON } from "./neon";

type Match = (method: string, path: string) => boolean;

interface Gate {
  match: Match;
  /** Requests held, each answered once the gate opens. */
  held: Array<() => void>;
  open: boolean;
}

export class NeonProxy {
  /** Every request, in order, as `METHOD path`. */
  readonly seen: string[] = [];
  private readonly gates: Gate[] = [];
  private readonly hung: Match[] = [];
  private readonly sockets = new Set<import("node:net").Socket>();

  private constructor(
    private readonly server: Server,
    readonly url: string,
  ) {}

  static async start(): Promise<NeonProxy> {
    const target = new URL(NEON);
    let proxy: NeonProxy | null = null;
    const server = createServer((incoming, outgoing) => {
      void proxy!.handle(incoming, () => {
        const upstream = forward(
          {
            host: target.hostname,
            port: target.port === "" ? 80 : Number(target.port),
            method: incoming.method,
            path: incoming.url,
            headers: { ...incoming.headers, host: target.host },
          },
          (answer) => {
            outgoing.writeHead(answer.statusCode ?? 502, answer.headers);
            answer.pipe(outgoing);
          },
        );
        upstream.on("error", () => outgoing.destroy());
        incoming.pipe(upstream);
      });
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    const made = new NeonProxy(server, `http://127.0.0.1:${port}`);
    proxy = made;
    server.on("connection", (socket) => {
      made.sockets.add(socket);
      socket.on("close", () => made.sockets.delete(socket));
    });
    return made;
  }

  private async handle(incoming: IncomingMessage, send: () => void): Promise<void> {
    const method = incoming.method ?? "GET";
    const path = incoming.url ?? "/";
    this.seen.push(`${method} ${path}`);
    if (this.hung.some((match) => match(method, path))) return;
    const gate = this.gates.find((entry) => !entry.open && entry.match(method, path));
    if (gate !== undefined) await new Promise<void>((done) => gate.held.push(done));
    send();
  }

  /** Holds the answers to the requests `match` picks until `release` is called. */
  hold(match: Match): { count: () => number; release: () => void } {
    const gate: Gate = { match, held: [], open: false };
    this.gates.push(gate);
    return {
      count: () => gate.held.length,
      release: () => {
        gate.open = true;
        for (const done of gate.held.splice(0)) done();
      },
    };
  }

  /** Never answers the requests `match` picks. */
  hang(match: Match): void {
    this.hung.push(match);
  }

  async close(): Promise<void> {
    for (const gate of this.gates) {
      gate.open = true;
      for (const done of gate.held.splice(0)) done();
    }
    for (const socket of this.sockets) socket.destroy();
    await new Promise<void>((done) => this.server.close(() => done()));
  }
}

/** A matcher for a method and a path pattern. */
export function route(method: string, pattern: RegExp): Match {
  return (m, path) => m === method && pattern.test(path);
}
