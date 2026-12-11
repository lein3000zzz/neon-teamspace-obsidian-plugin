import { requestUrl } from "obsidian";

import { limited, type Http } from "./http";

/** The network through Obsidian's `requestUrl`, which no CORS policy limits. */
const requestUrlHttp: Http = async (request) => {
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

/** The network through `requestUrl`, each request waiting a limited time for its answer. */
export const obsidianHttp: Http = limited(requestUrlHttp, {
  setTimeout: (callback, ms) => window.setTimeout(callback, ms),
  clearTimeout: (id) => window.clearTimeout(id),
});
