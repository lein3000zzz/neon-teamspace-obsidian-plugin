import { requestUrl } from "obsidian";

import type { Http } from "./http";

/** The network through Obsidian's `requestUrl`, which no CORS policy limits. */
export const obsidianHttp: Http = async (request) => {
  const headers = { ...request.headers };
  const contentType = headers["Content-Type"];
  delete headers["Content-Type"];
  const response = await requestUrl({
    url: request.url,
    method: request.method,
    headers,
    ...(contentType === undefined ? {} : { contentType }),
    ...(request.body === undefined ? {} : { body: request.body }),
    throw: false,
  });
  const lower: Record<string, string> = {};
  for (const [name, value] of Object.entries(response.headers)) lower[name.toLowerCase()] = value;
  return { status: response.status, headers: lower, body: response.arrayBuffer };
};
