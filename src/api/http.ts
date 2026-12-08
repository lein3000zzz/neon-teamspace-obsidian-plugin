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
}

export interface HttpResponse {
  status: number;
  /** The headers, their names in lower case. */
  headers: Record<string, string>;
  body: ArrayBuffer;
}

export type Http = (request: HttpRequest) => Promise<HttpResponse>;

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
