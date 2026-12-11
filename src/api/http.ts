/**
 * The one way the plugin reaches the network. In Obsidian it is `requestUrl`, which no CORS
 * policy limits; the tests give a fake server instead.
 */

export type Method = "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface HttpRequest {
  url: string;
  method: Method;
  headers?: Record<string, string>;
  /** The body: text, or bytes for an upload. */
  body?: string | ArrayBuffer;
  /** For a download, about how many bytes the answer holds, which gives it longer to come. */
  expectedBytes?: number | null;
}

export interface HttpResponse {
  status: number;
  /** The headers, their names in lower case. */
  headers: Record<string, string>;
  body: ArrayBuffer;
}

export type Http = (request: HttpRequest) => Promise<HttpResponse>;

/** Timers, the window's in Obsidian. */
export interface HttpTimers {
  setTimeout(callback: () => void, ms: number): number;
  clearTimeout(id: number): void;
}

/** How long a request waits for its answer with nothing to send or receive beyond JSON. */
export const ANSWER_WAIT = 60_000;

/** The largest file Neon takes unless its owner raised the limit, for a download of unknown size. */
const DEFAULT_FILE = 50 * 1024 * 1024;

/**
 * How many bytes a second a file is given to go at: 32 KiB, a slow phone's or ADSL line's
 * uplink, at about 256 kbit/s.
 */
const FILE_RATE = 32 * 1024;

/** The longest a file is waited for: Neon gives an upload 15 minutes, and a minute more. */
const FILE_WAIT_MAX = 16 * 60_000;

/**
 * How long a request may take: a minute, and a second more for each 256 KiB of JSON it sends.
 * A file uploaded, or downloaded, is given a minute and a second for each 32 KiB, up to the 16
 * minutes Neon gives an upload, so a slow line carries it.
 */
export function answerWait(request: HttpRequest): number {
  const download = request.method === "GET" && request.url.includes("/api/v1/files/");
  if (request.body instanceof ArrayBuffer || download) {
    const bytes =
      (request.body instanceof ArrayBuffer ? request.body.byteLength : 0) +
      (download ? (request.expectedBytes ?? DEFAULT_FILE) : 0);
    return Math.min(ANSWER_WAIT + Math.ceil(bytes / FILE_RATE) * 1000, FILE_WAIT_MAX);
  }
  const sent = typeof request.body === "string" ? request.body.length : 0;
  return ANSWER_WAIT + Math.ceil(sent / (256 * 1024)) * 1000;
}

/** A request that got no answer within its wait, which may still be under way. */
export class TimedOut extends Error {
  constructor(seconds: number) {
    super(`no answer within ${seconds} seconds`);
    this.name = "TimedOut";
  }
}

/**
 * The network with a limit on how long each request waits: one with no answer by then fails as
 * no answer does, while the first, which cannot be called back, may still arrive. A sync does
 * not send it again at once, beside it, but at the next sync, with its key where it has one.
 */
export function limited(http: Http, timers: HttpTimers): Http {
  return (request) =>
    new Promise((resolve, reject) => {
      const wait = answerWait(request);
      const id = timers.setTimeout(() => {
        reject(new TimedOut(Math.round(wait / 1000)));
      }, wait);
      http(request).then(
        (response) => {
          timers.clearTimeout(id);
          resolve(response);
        },
        (error: unknown) => {
          timers.clearTimeout(id);
          reject(error instanceof Error ? error : new Error(String(error)));
        },
      );
    });
}

const decoder = new TextDecoder();
const encoder = new TextEncoder();

export function textOf(response: HttpResponse): string {
  return decoder.decode(response.body);
}

/** The body as JSON, or null when it is empty or not JSON. */
export function jsonOf(response: HttpResponse): unknown {
  const text = textOf(response);
  if (text.trim() === "") return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

export function bytesOf(text: string): ArrayBuffer {
  const bytes = encoder.encode(text);
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}

/** A form, as `application/x-www-form-urlencoded`. */
export function formBody(fields: Record<string, string | undefined>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined) params.append(key, value);
  }
  return params.toString();
}

/** One part of a multipart form: a field, or a file. */
export interface FormPart {
  name: string;
  value: string | ArrayBuffer;
  filename?: string;
  contentType?: string;
}

/** A `multipart/form-data` body and the content type that names its boundary. */
export function multipartBody(
  parts: readonly FormPart[],
  boundary: string,
): { body: ArrayBuffer; contentType: string } {
  const chunks: Uint8Array[] = [];
  const quote = (text: string): string => text.replace(/["\\\r\n]/g, (c) => encodeURIComponent(c));
  for (const part of parts) {
    let head = `--${boundary}\r\nContent-Disposition: form-data; name="${quote(part.name)}"`;
    if (part.filename !== undefined) head += `; filename="${quote(part.filename)}"`;
    head += "\r\n";
    if (part.contentType !== undefined) head += `Content-Type: ${part.contentType}\r\n`;
    head += "\r\n";
    chunks.push(encoder.encode(head));
    chunks.push(
      typeof part.value === "string" ? encoder.encode(part.value) : new Uint8Array(part.value),
    );
    chunks.push(encoder.encode("\r\n"));
  }
  chunks.push(encoder.encode(`--${boundary}--\r\n`));
  const length = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const body = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { body: body.buffer, contentType: `multipart/form-data; boundary=${boundary}` };
}
