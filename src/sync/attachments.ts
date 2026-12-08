/** The files a page's markdown shows, and the kind of block a local file uploads as. */

import type { FileKind } from "../api/types";

/** A file a page's markdown shows: its URL on the server and the name its link gives. */
export interface FileRef {
  url: string;
  name: string;
}

const FILE_LINK =
  /(!?)\[((?:\\.|[^\]\\\n])*)\]\((\/api\/v1\/files\/[0-9A-Za-z-]+)(?:\s+"(?:\\.|[^"\\])*")?\)/g;

/** Markdown's backslash escapes undone. */
function unescape(text: string): string {
  return text.replace(/\\([!-/:-@[-`{-~])/g, "$1");
}

/** The files a page's markdown shows, each once, in order: images, file blocks and links. */
export function fileRefs(markdown: string): FileRef[] {
  const refs = new Map<string, FileRef>();
  for (const match of markdown.matchAll(FILE_LINK)) {
    const url = match[3]!;
    if (refs.has(url)) continue;
    const name = unescape(match[2]!).trim();
    refs.set(url, { url, name: name === "" ? url.slice(url.lastIndexOf("/") + 1) : name });
  }
  return [...refs.values()];
}

const KINDS: Record<string, FileKind> = {
  png: "image",
  jpg: "image",
  jpeg: "image",
  gif: "image",
  webp: "image",
  avif: "image",
  svg: "image",
  mp4: "video",
  webm: "video",
  ogv: "video",
  mov: "video",
  mp3: "audio",
  wav: "audio",
  ogg: "audio",
  oga: "audio",
  flac: "audio",
  aac: "audio",
  m4a: "audio",
};

/** The kind of block a file uploads as, by its extension; `file` for any other. */
export function fileKind(path: string): FileKind {
  const dot = path.lastIndexOf(".");
  return dot < 0 ? "file" : (KINDS[path.slice(dot + 1).toLowerCase()] ?? "file");
}

const EXTENSIONS: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/avif": ".avif",
  "image/svg+xml": ".svg",
  "video/mp4": ".mp4",
  "video/webm": ".webm",
  "audio/mpeg": ".mp3",
  "application/pdf": ".pdf",
};

/** A downloaded file's name, with the extension its type gives when the name has none. */
export function nameWithExtension(name: string, contentType: string | undefined): string {
  if (/\.[A-Za-z0-9]{1,8}$/.test(name)) return name;
  const extension = EXTENSIONS[(contentType ?? "").split(";")[0]!.trim().toLowerCase()];
  return extension === undefined ? name : `${name}${extension}`;
}
