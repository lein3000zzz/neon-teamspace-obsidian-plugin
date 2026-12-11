/**
 * Signing in to Neon over OAuth 2.1: discovery (RFC 8414), dynamic client registration
 * (RFC 7591), the authorization code flow with PKCE S256, and refresh tokens that rotate on
 * every use. The client is public, as every Neon client is: PKCE and the `state` check protect
 * the code, since any app may open `obsidian://`. The person chooses the workspaces on Neon's
 * consent page; the plugin asks for `read write`.
 *
 * A refresh token works once. Only one refresh runs at a time, and the new pair is saved before
 * it is used, so a refresh never sends a spent token.
 */

import type { Credentials } from "../api/client";
import { baseUrl } from "../api/client";
import { formBody, jsonOf, type Http, type HttpResponse } from "../api/http";
import { challengeOf, randomToken } from "./pkce";

/** The name the consent page shows for the plugin. */
export const CLIENT_NAME = "Neon Teamspace for Obsidian";
/** Where the browser comes back to in the app, through Obsidian's URI handler. */
export const PROTOCOL_REDIRECT = "obsidian://neon-teamspace/auth";
/** Where it comes back to on desktop over loopback, on whatever port is free. */
export const LOOPBACK_PATH = "/neon-teamspace/callback";
export const LOOPBACK_REDIRECT = `http://127.0.0.1${LOOPBACK_PATH}`;
export const SCOPES = "read write";
/** How long a sign-in may wait for the browser. */
export const SIGN_IN_TIMEOUT = 10 * 60 * 1000;
/** How long before it expires an access token is refreshed. */
const EXPIRY_MARGIN = 60 * 1000;

export interface ServerMetadata {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint?: string | null;
  revocation_endpoint?: string | null;
  code_challenge_methods_supported?: string[];
  /** Whether the server names itself in `iss` on every redirect back (RFC 9207). */
  authorization_response_iss_parameter_supported?: boolean;
}

export interface OAuthTokens {
  accessToken: string;
  refreshToken: string;
  /** When the access token expires, in ms since the epoch. */
  expiresAt: number;
  scope: string;
}

/** What the plugin keeps of a connection, in its data. */
export interface OAuthState {
  /** The server the client was registered with. */
  server: string;
  clientId: string | null;
  tokens: OAuthTokens | null;
}

export interface OAuthStore {
  load(): OAuthState | null;
  save(state: OAuthState): Promise<void>;
}

/** An authorization request waiting for the browser to come back. */
export interface PendingAuthorization {
  state: string;
  verifier: string;
  redirectUri: string;
  clientId: string;
  issuer: string;
  tokenEndpoint: string;
  resource: string;
  startedAt: number;
  /** Whether the server said it names itself in the redirect back, so one without `iss` is refused. */
  issRequired: boolean;
}

export class OAuthError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "OAuthError";
  }
}

/** Whether a URL may carry tokens: https, or http to this machine alone. */
export function secureUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "https:") return true;
    return (
      parsed.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(parsed.hostname)
    );
  } catch {
    return false;
  }
}

function oauthError(response: HttpResponse, fallback: string): OAuthError {
  const body = jsonOf(response) as { error?: unknown; error_description?: unknown } | null;
  const code = typeof body?.error === "string" ? body.error : `http_${response.status}`;
  const description =
    typeof body?.error_description === "string" ? body.error_description : fallback;
  return new OAuthError(code, description);
}

export class OAuthClient implements Credentials {
  private readonly base: string;
  private metadataCache: ServerMetadata | null = null;
  private refreshing: Promise<boolean> | null = null;

  constructor(
    server: string,
    private readonly http: Http,
    private readonly store: OAuthStore,
    private readonly now: () => number = Date.now,
  ) {
    this.base = baseUrl(server);
  }

  /**
   * The REST API, the resource the tokens are asked for, named after the issuer: the server's
   * public URL, which may differ from the address typed in.
   */
  private resourceOf(metadata: ServerMetadata): string {
    return `${baseUrl(metadata.issuer)}/api/v1`;
  }

  private state(): OAuthState {
    const saved = this.store.load();
    return saved !== null && saved.server === this.base
      ? saved
      : { server: this.base, clientId: null, tokens: null };
  }

  /** Whether tokens are saved for this server. */
  get signedIn(): boolean {
    return this.state().tokens !== null;
  }

  /** The server's authorization metadata, its endpoints checked. */
  async metadata(): Promise<ServerMetadata> {
    if (this.metadataCache) return this.metadataCache;
    const response = await this.http({
      url: `${this.base}/.well-known/oauth-authorization-server`,
      method: "GET",
      headers: { Accept: "application/json" },
    });
    const body = jsonOf(response) as Partial<ServerMetadata> | null;
    if (response.status !== 200 || body === null) {
      throw new OAuthError("no_metadata", "The server does not offer OAuth sign-in.");
    }
    const { issuer, authorization_endpoint, token_endpoint } = body;
    if (
      typeof issuer !== "string" ||
      typeof authorization_endpoint !== "string" ||
      typeof token_endpoint !== "string"
    ) {
      throw new OAuthError("no_metadata", "The server's OAuth metadata is incomplete.");
    }
    for (const url of [
      authorization_endpoint,
      token_endpoint,
      body.registration_endpoint,
      body.revocation_endpoint,
    ]) {
      if (typeof url === "string" && !secureUrl(url)) {
        throw new OAuthError(
          "insecure_endpoint",
          `The server names an endpoint that is not https: ${url}`,
        );
      }
    }
    const methods = body.code_challenge_methods_supported;
    if (Array.isArray(methods) && !methods.includes("S256")) {
      throw new OAuthError("no_pkce", "The server does not support PKCE with S256.");
    }
    this.metadataCache = { ...body, issuer, authorization_endpoint, token_endpoint };
    return this.metadataCache;
  }

  /** Registers the plugin as a client with both of its redirect URIs, and saves its id. */
  async register(): Promise<string> {
    const metadata = await this.metadata();
    if (typeof metadata.registration_endpoint !== "string") {
      throw new OAuthError(
        "registration_off",
        "The server does not let apps register; paste an API token instead.",
      );
    }
    const response = await this.http({
      url: metadata.registration_endpoint,
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        client_name: CLIENT_NAME,
        redirect_uris: [PROTOCOL_REDIRECT, LOOPBACK_REDIRECT],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    });
    const body = jsonOf(response) as { client_id?: unknown } | null;
    if (response.status !== 201 && response.status !== 200) {
      throw oauthError(response, "The server refused to register the plugin.");
    }
    if (typeof body?.client_id !== "string") {
      throw new OAuthError(
        "invalid_registration",
        "The server registered the plugin without an id.",
      );
    }
    await this.store.save({ ...this.state(), clientId: body.client_id });
    return body.client_id;
  }

  /** The URL to open in the browser, and what to keep until it comes back. */
  async authorize(redirectUri: string): Promise<{ url: string; pending: PendingAuthorization }> {
    const metadata = await this.metadata();
    // A client nobody is connected through is removed after a day, so a new connection
    // registers afresh; one that is connected keeps its client, and its consent is replaced.
    const saved = this.state();
    const clientId =
      saved.tokens !== null && saved.clientId !== null ? saved.clientId : await this.register();
    const verifier = randomToken(32);
    const state = randomToken(16);
    const url = new URL(metadata.authorization_endpoint);
    const params: Record<string, string> = {
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri,
      code_challenge: await challengeOf(verifier),
      code_challenge_method: "S256",
      scope: SCOPES,
      state,
      resource: this.resourceOf(metadata),
    };
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    return {
      url: url.toString(),
      pending: {
        state,
        verifier,
        redirectUri,
        clientId,
        issuer: metadata.issuer,
        tokenEndpoint: metadata.token_endpoint,
        resource: this.resourceOf(metadata),
        startedAt: this.now(),
        issRequired: metadata.authorization_response_iss_parameter_supported === true,
      },
    };
  }

  /** Exchanges the code the browser brought back for tokens, and saves them. */
  async complete(
    pending: PendingAuthorization,
    params: Record<string, string>,
  ): Promise<OAuthTokens> {
    if (params.state !== pending.state) {
      throw new OAuthError(
        "state_mismatch",
        "The sign-in came back for another request; start it again.",
      );
    }
    if (this.now() - pending.startedAt > SIGN_IN_TIMEOUT) {
      throw new OAuthError("expired", "The sign-in took too long; start it again.");
    }
    // RFC 9207: a server that names itself in every redirect back must have named itself.
    if (params.iss === undefined ? pending.issRequired : params.iss !== pending.issuer) {
      throw new OAuthError("issuer_mismatch", "The sign-in came back from another server.");
    }
    if (params.error !== undefined) {
      const denied = params.error === "access_denied";
      throw new OAuthError(
        params.error,
        denied ? "The connection was denied." : (params.error_description ?? params.error),
      );
    }
    if (params.code === undefined || params.code === "") {
      throw new OAuthError("invalid_response", "The sign-in came back without a code.");
    }
    const response = await this.http({
      url: pending.tokenEndpoint,
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: formBody({
        grant_type: "authorization_code",
        code: params.code,
        redirect_uri: pending.redirectUri,
        client_id: pending.clientId,
        code_verifier: pending.verifier,
        resource: pending.resource,
      }),
    });
    const tokens = this.tokensOf(response);
    if (tokens === null) throw oauthError(response, "The server refused the sign-in.");
    await this.store.save({ server: this.base, clientId: pending.clientId, tokens });
    return tokens;
  }

  private tokensOf(response: HttpResponse): OAuthTokens | null {
    if (response.status !== 200) return null;
    const body = jsonOf(response) as {
      access_token?: unknown;
      refresh_token?: unknown;
      expires_in?: unknown;
      scope?: unknown;
    } | null;
    if (typeof body?.access_token !== "string" || typeof body.refresh_token !== "string")
      return null;
    const lifetime = typeof body.expires_in === "number" ? body.expires_in : 3600;
    return {
      accessToken: body.access_token,
      refreshToken: body.refresh_token,
      expiresAt: this.now() + lifetime * 1000,
      scope: typeof body.scope === "string" ? body.scope : SCOPES,
    };
  }

  async accessToken(): Promise<string | null> {
    const tokens = this.state().tokens;
    if (tokens === null) return null;
    if (tokens.expiresAt - this.now() > EXPIRY_MARGIN) return tokens.accessToken;
    await this.refresh();
    return this.state().tokens?.accessToken ?? null;
  }

  /** Swaps the refresh token for a new pair; one at a time, however many ask. */
  refresh(): Promise<boolean> {
    this.refreshing ??= this.refreshOnce().finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  private async refreshOnce(): Promise<boolean> {
    const state = this.state();
    if (state.tokens === null || state.clientId === null) return false;
    let response: HttpResponse;
    let metadata: Awaited<ReturnType<OAuthClient["metadata"]>>;
    try {
      // Read once in a run of the plugin: with no network, as after a restart, it fails as the
      // refresh would.
      metadata = await this.metadata();
      response = await this.http({
        url: metadata.token_endpoint,
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body: formBody({
          grant_type: "refresh_token",
          refresh_token: state.tokens.refreshToken,
          client_id: state.clientId,
          resource: this.resourceOf(metadata),
        }),
      });
    } catch {
      // No answer: the refresh token may be spent or not. It is kept, for the server's grace
      // window to answer a retry with the same new pair.
      return false;
    }
    const tokens = this.tokensOf(response);
    if (tokens !== null) {
      await this.store.save({ ...state, tokens });
      return true;
    }
    const error = oauthError(response, "").code;
    // Signed out only if the token refused is still the one saved: a newer pair saved while
    // this request was out, by a sign-in or another refresh, stays.
    const current = this.state();
    if (current.tokens?.refreshToken !== state.tokens.refreshToken) return false;
    if (error === "invalid_grant") {
      await this.store.save({ ...current, tokens: null });
    } else if (error === "invalid_client") {
      await this.store.save({ ...current, clientId: null, tokens: null });
    }
    return false;
  }

  /** Ends the connection on the server, as far as it answers, and forgets the tokens. */
  async signOut(): Promise<void> {
    const state = this.state();
    if (state.tokens !== null && state.clientId !== null) {
      try {
        const metadata = await this.metadata();
        if (typeof metadata.revocation_endpoint === "string") {
          await this.http({
            url: metadata.revocation_endpoint,
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: formBody({ token: state.tokens.refreshToken, client_id: state.clientId }),
          });
        }
      } catch {
        // Signing out locally does not wait for a server that does not answer.
      }
    }
    await this.store.save({ ...state, tokens: null });
  }
}

/** Opens the browser, and waits for it to come back with what the redirect URI carried. */
export interface Redirect {
  /** The redirect URI to send. */
  uri: string;
  /** What the browser brings back for the request whose state is `state`. */
  wait(state: string): Promise<Record<string, string>>;
  close(): void;
}

/** Signs in: opens the consent page, waits for the browser, and exchanges the code. */
export async function signIn(
  client: OAuthClient,
  redirect: Redirect,
  open: (url: string) => void,
): Promise<OAuthTokens> {
  try {
    const { url, pending } = await client.authorize(redirect.uri);
    open(url);
    const params = await redirect.wait(pending.state);
    return await client.complete(pending, params);
  } finally {
    redirect.close();
  }
}
