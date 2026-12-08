import { bytesOf, textOf, type Http, type HttpRequest, type Method } from "../../src/api/http";

/** A request as the fake server received it. */
export interface Received {
  method: Method;
  url: string;
  path: string;
  query: URLSearchParams;
  headers: Record<string, string>;
  body: string | ArrayBuffer | undefined;
  /** The body as text, or "" without one. */
  text: string;
  /** The body as JSON, for a JSON request. */
  json: unknown;
  /** The body as a form, for a form request. */
  form: URLSearchParams;
}

/** What the fake server answers. */
export interface Answer {
  status: number;
  json?: unknown;
  text?: string;
  body?: ArrayBuffer;
  headers?: Record<string, string>;
}

export type Handler = (request: Received) => Answer | Promise<Answer>;

function parseJson(text: string): unknown {
  if (text === "") return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/** A server in memory: each request goes to the handler, and is kept to look at. */
export function fakeServer(handler: Handler): { http: Http; received: Received[] } {
  const received: Received[] = [];
  const http: Http = async (request: HttpRequest) => {
    const url = new URL(request.url);
    const text =
      request.body === undefined
        ? ""
        : typeof request.body === "string"
          ? request.body
          : textOf({ status: 0, headers: {}, body: request.body });
    const json = parseJson(text);
    const entry: Received = {
      method: request.method,
      url: request.url,
      path: url.pathname,
      query: url.searchParams,
      headers: request.headers ?? {},
      body: request.body,
      text,
      json,
      form: new URLSearchParams(text),
    };
    received.push(entry);
    const answer = await handler(entry);
    const body =
      answer.body ??
      bytesOf(answer.json !== undefined ? JSON.stringify(answer.json) : (answer.text ?? ""));
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(answer.headers ?? {}))
      headers[name.toLowerCase()] = value;
    return { status: answer.status, headers, body };
  };
  return { http, received };
}

/** An error as Neon answers it. */
export function apiError(status: number, code: string, message = code): Answer {
  return { status, json: { error: { code, message } } };
}
