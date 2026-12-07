import { describe, expect, it } from "vitest";

import {
  CLIENT_NAME,
  LOOPBACK_REDIRECT,
  OAuthClient,
  OAuthError,
  PROTOCOL_REDIRECT,
  SIGN_IN_TIMEOUT,
  secureUrl,
  signIn,
  type OAuthState,
  type OAuthStore,
  type Redirect,
} from "../../src/auth/oauth";
import { base64url, challengeOf, randomToken } from "../../src/auth/pkce";
import { apiError, fakeServer, type Answer, type Received } from "../fixtures/server";

const BASE = "https://neon.example.com";

const METADATA = {
  issuer: BASE,
  authorization_endpoint: `${BASE}/api/v1/oauth/authorize`,
  token_endpoint: `${BASE}/api/v1/oauth/token`,
  registration_endpoint: `${BASE}/api/v1/oauth/register`,
  revocation_endpoint: `${BASE}/api/v1/oauth/revoke`,
  code_challenge_methods_supported: ["S256"],
};

function memoryStore(initial: OAuthState | null = null): OAuthStore & { saved: OAuthState[] } {
  let state = initial;
  const saved: OAuthState[] = [];
  return {
    saved,
    load: () => state,
    save: (next) => {
      state = next;
      saved.push(next);
      return Promise.resolve();
    },
  };
}

type Routes = Partial<Record<string, (request: Received) => Answer>>;

/** An authorization server in memory, with Neon's endpoints. */
function authServer(routes: Routes = {}) {
  const tokens = {
    access_token: "nwo_access",
    refresh_token: "nwr_refresh",
    token_type: "Bearer",
    expires_in: 3600,
    scope: "read write",
  };
  return fakeServer((request) => {
    const route = routes[request.path];
    if (route) return route(request);
    switch (request.path) {
      case "/.well-known/oauth-authorization-server":
        return { status: 200, json: METADATA };
      case "/api/v1/oauth/register":
        return { status: 201, json: { client_id: "client-1" } };
      case "/api/v1/oauth/token":
        return { status: 200, json: tokens };
      case "/api/v1/oauth/revoke":
        return { status: 200, text: "" };
      default:
        return apiError(404, "not_found");
    }
  });
}

const connected = (expiresAt: number): OAuthState => ({
  server: BASE,
  clientId: "client-1",
  tokens: { accessToken: "nwo_old", refreshToken: "nwr_old", expiresAt, scope: "read write" },
});

describe("PKCE", () => {
  it("computes the S256 challenge of RFC 7636's example", async () => {
    expect(await challengeOf("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe(
      "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    );
  });

  it("makes verifiers of 43 base64url characters, each different", () => {
    const verifier = randomToken(32);
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(randomToken(32)).not.toBe(verifier);
    expect(base64url(new Uint8Array([251, 255]))).toBe("-_8");
  });
});

describe("secureUrl", () => {
  it("lets tokens go over https, or over http to this machine alone", () => {
    expect(secureUrl("https://neon.example.com/x")).toBe(true);
    expect(secureUrl("http://127.0.0.1:8080/x")).toBe(true);
    expect(secureUrl("http://localhost/x")).toBe(true);
    expect(secureUrl("http://neon.example.com/x")).toBe(false);
    expect(secureUrl("not a url")).toBe(false);
  });
});

describe("OAuthClient", () => {
  it("reads the server's metadata, and refuses endpoints that are not https", async () => {
    const good = authServer();
    expect((await new OAuthClient(BASE, good.http, memoryStore()).metadata()).issuer).toBe(BASE);
    const insecure = authServer({
      "/.well-known/oauth-authorization-server": () => ({
        status: 200,
        json: { ...METADATA, token_endpoint: "http://neon.example.com/token" },
      }),
    });
    await expect(
      new OAuthClient(BASE, insecure.http, memoryStore()).metadata(),
    ).rejects.toMatchObject({
      code: "insecure_endpoint",
    });
    const plain = authServer({
      "/.well-known/oauth-authorization-server": () => ({
        status: 200,
        json: { ...METADATA, code_challenge_methods_supported: ["plain"] },
      }),
    });
    await expect(new OAuthClient(BASE, plain.http, memoryStore()).metadata()).rejects.toMatchObject(
      {
        code: "no_pkce",
      },
    );
    const none = authServer({
      "/.well-known/oauth-authorization-server": () => apiError(404, "not_found"),
    });
    await expect(new OAuthClient(BASE, none.http, memoryStore()).metadata()).rejects.toMatchObject({
      code: "no_metadata",
    });
  });

  it("registers as a public client with both redirect URIs", async () => {
    const server = authServer();
    const store = memoryStore();
    expect(await new OAuthClient(BASE, server.http, store).register()).toBe("client-1");
    const registration = server.received.find(
      (request) => request.path === "/api/v1/oauth/register",
    )!;
    expect(registration.json).toEqual({
      client_name: CLIENT_NAME,
      redirect_uris: [PROTOCOL_REDIRECT, LOOPBACK_REDIRECT],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    });
    expect(store.load()).toEqual({ server: BASE, clientId: "client-1", tokens: null });
  });

  it("says so when the server lets no app register", async () => {
    const server = authServer({
      "/.well-known/oauth-authorization-server": () => ({
        status: 200,
        json: { ...METADATA, registration_endpoint: null },
      }),
    });
    await expect(
      new OAuthClient(BASE, server.http, memoryStore()).register(),
    ).rejects.toMatchObject({
      code: "registration_off",
    });
  });

  it("asks for read and write with PKCE S256 and a state, for the REST API", async () => {
    const server = authServer();
    const client = new OAuthClient(BASE, server.http, memoryStore());
    const { url, pending } = await client.authorize(PROTOCOL_REDIRECT);
    const params = new URL(url).searchParams;
    expect(url.startsWith(METADATA.authorization_endpoint)).toBe(true);
    expect(Object.fromEntries(params)).toEqual({
      response_type: "code",
      client_id: "client-1",
      redirect_uri: PROTOCOL_REDIRECT,
      code_challenge: await challengeOf(pending.verifier),
      code_challenge_method: "S256",
      scope: "read write",
      state: pending.state,
      resource: `${BASE}/api/v1`,
    });
  });

  it("names the resource after the issuer, the server's public URL", async () => {
    const server = authServer({
      "/.well-known/oauth-authorization-server": () => ({
        status: 200,
        json: { ...METADATA, issuer: "https://public.example.com/" },
      }),
    });
    const { url, pending } = await new OAuthClient(BASE, server.http, memoryStore()).authorize(
      PROTOCOL_REDIRECT,
    );
    expect(new URL(url).searchParams.get("resource")).toBe("https://public.example.com/api/v1");
    expect(pending.resource).toBe("https://public.example.com/api/v1");
  });

  it("registers anew for a new connection, and keeps a connected client", async () => {
    const fresh = authServer();
    await new OAuthClient(
      BASE,
      fresh.http,
      memoryStore({ server: BASE, clientId: "stale", tokens: null }),
    ).authorize(PROTOCOL_REDIRECT);
    expect(fresh.received.some((request) => request.path === "/api/v1/oauth/register")).toBe(true);
    const live = authServer();
    const { pending } = await new OAuthClient(
      BASE,
      live.http,
      memoryStore(connected(Date.now() + 3_600_000)),
    ).authorize(PROTOCOL_REDIRECT);
    expect(pending.clientId).toBe("client-1");
    expect(live.received.some((request) => request.path === "/api/v1/oauth/register")).toBe(false);
  });

  it("forgets a connection made with another server", () => {
    const client = new OAuthClient(
      "https://other.example.com",
      authServer().http,
      memoryStore(connected(0)),
    );
    expect(client.signedIn).toBe(false);
  });

  it("exchanges the code with the verifier, and saves the tokens", async () => {
    const server = authServer();
    const store = memoryStore();
    const client = new OAuthClient(BASE, server.http, store, () => 1_000);
    const { pending } = await client.authorize(PROTOCOL_REDIRECT);
    const tokens = await client.complete(pending, {
      code: "the-code",
      state: pending.state,
      iss: BASE,
    });
    expect(tokens).toEqual({
      accessToken: "nwo_access",
      refreshToken: "nwr_refresh",
      expiresAt: 3_601_000,
      scope: "read write",
    });
    const exchange = server.received.find((request) => request.path === "/api/v1/oauth/token")!;
    expect(Object.fromEntries(exchange.form)).toEqual({
      grant_type: "authorization_code",
      code: "the-code",
      redirect_uri: PROTOCOL_REDIRECT,
      client_id: "client-1",
      code_verifier: pending.verifier,
      resource: `${BASE}/api/v1`,
    });
    expect(store.load()?.tokens?.refreshToken).toBe("nwr_refresh");
    expect(client.signedIn).toBe(true);
  });

  it("refuses a callback for another request, from another server, too late, or denied", async () => {
    let now = 0;
    const server = authServer();
    const client = new OAuthClient(BASE, server.http, memoryStore(), () => now);
    const { pending } = await client.authorize(PROTOCOL_REDIRECT);
    const refused = async (params: Record<string, string>): Promise<string> => {
      const error = await client.complete(pending, params).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(OAuthError);
      return (error as OAuthError).code;
    };
    expect(await refused({ code: "c", state: "forged" })).toBe("state_mismatch");
    expect(await refused({ code: "c", state: pending.state, iss: "https://evil.example" })).toBe(
      "issuer_mismatch",
    );
    expect(await refused({ error: "access_denied", state: pending.state })).toBe("access_denied");
    expect(await refused({ state: pending.state })).toBe("invalid_response");
    now = SIGN_IN_TIMEOUT + 1;
    expect(await refused({ code: "c", state: pending.state })).toBe("expired");
    expect(server.received.some((request) => request.path === "/api/v1/oauth/token")).toBe(false);
  });

  it("refuses a callback without iss from a server that names itself in every one", async () => {
    const naming = authServer({
      "/.well-known/oauth-authorization-server": () => ({
        status: 200,
        json: { ...METADATA, authorization_response_iss_parameter_supported: true },
      }),
    });
    const client = new OAuthClient(BASE, naming.http, memoryStore());
    const { pending } = await client.authorize(PROTOCOL_REDIRECT);
    await expect(
      client.complete(pending, { code: "c", state: pending.state }),
    ).rejects.toMatchObject({ code: "issuer_mismatch" });
    await expect(
      client.complete(pending, { error: "access_denied", state: pending.state }),
    ).rejects.toMatchObject({ code: "issuer_mismatch" });
    expect(naming.received.some((request) => request.path === "/api/v1/oauth/token")).toBe(false);
    expect(
      (await client.complete(pending, { code: "c", state: pending.state, iss: BASE })).accessToken,
    ).toBe("nwo_access");
    for (const supported of [false, undefined]) {
      const quiet = authServer({
        "/.well-known/oauth-authorization-server": () => ({
          status: 200,
          json: { ...METADATA, authorization_response_iss_parameter_supported: supported },
        }),
      });
      const other = new OAuthClient(BASE, quiet.http, memoryStore());
      const started = await other.authorize(PROTOCOL_REDIRECT);
      expect(
        (await other.complete(started.pending, { code: "c", state: started.pending.state }))
          .accessToken,
      ).toBe("nwo_access");
    }
  });

  it("reports the server's refusal of a code", async () => {
    const server = authServer({
      "/api/v1/oauth/token": () => ({
        status: 400,
        json: { error: "invalid_grant", error_description: "Spent." },
      }),
    });
    const client = new OAuthClient(BASE, server.http, memoryStore());
    const { pending } = await client.authorize(PROTOCOL_REDIRECT);
    await expect(
      client.complete(pending, { code: "c", state: pending.state }),
    ).rejects.toMatchObject({
      code: "invalid_grant",
      message: "Spent.",
    });
  });

  it("uses the access token until a minute before it expires, then refreshes", async () => {
    let now = 0;
    const server = authServer();
    const store = memoryStore(connected(120_000));
    const client = new OAuthClient(BASE, server.http, store, () => now);
    expect(await client.accessToken()).toBe("nwo_old");
    now = 61_000;
    expect(await client.accessToken()).toBe("nwo_access");
    const refresh = server.received.find((request) => request.path === "/api/v1/oauth/token")!;
    expect(Object.fromEntries(refresh.form)).toEqual({
      grant_type: "refresh_token",
      refresh_token: "nwr_old",
      client_id: "client-1",
      resource: `${BASE}/api/v1`,
    });
    expect(store.load()?.tokens?.refreshToken).toBe("nwr_refresh");
  });

  it("refreshes once however many ask at the same time", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const server = fakeServer(async (request) => {
      if (request.path === "/.well-known/oauth-authorization-server")
        return { status: 200, json: METADATA };
      await gate;
      return {
        status: 200,
        json: { access_token: "nwo_new", refresh_token: "nwr_new", expires_in: 3600 },
      };
    });
    const client = new OAuthClient(BASE, server.http, memoryStore(connected(0)), () => 0);
    const asked = [client.refresh(), client.refresh(), client.accessToken()];
    await new Promise((resolve) => setTimeout(resolve, 10));
    release();
    expect(await Promise.all(asked)).toEqual([true, true, "nwo_new"]);
    expect(
      server.received.filter((request) => request.path === "/api/v1/oauth/token"),
    ).toHaveLength(1);
  });

  it("signs out when the refresh token is refused, and forgets a client the server removed", async () => {
    const grant = authServer({
      "/api/v1/oauth/token": () => ({ status: 400, json: { error: "invalid_grant" } }),
    });
    const grantStore = memoryStore(connected(0));
    expect(await new OAuthClient(BASE, grant.http, grantStore).refresh()).toBe(false);
    expect(grantStore.load()).toEqual({ server: BASE, clientId: "client-1", tokens: null });
    const client = authServer({
      "/api/v1/oauth/token": () => ({ status: 401, json: { error: "invalid_client" } }),
    });
    const clientStore = memoryStore(connected(0));
    expect(await new OAuthClient(BASE, client.http, clientStore).refresh()).toBe(false);
    expect(clientStore.load()).toEqual({ server: BASE, clientId: null, tokens: null });
  });

  it("keeps a newer pair saved while a refused refresh was out", async () => {
    for (const error of ["invalid_grant", "invalid_client"]) {
      const store = memoryStore(connected(0));
      const newer = connected(3_600_000);
      newer.tokens!.refreshToken = "nwr_newer";
      const server = authServer({
        "/api/v1/oauth/token": () => {
          // Another refresh, or a sign-in, saved its pair first.
          void store.save(newer);
          return { status: 400, json: { error } };
        },
      });
      expect(await new OAuthClient(BASE, server.http, store).refresh()).toBe(false);
      expect(store.load()).toEqual(newer);
    }
  });

  it("keeps the tokens when the server is busy or does not answer", async () => {
    const busy = authServer({
      "/api/v1/oauth/token": () => ({ status: 429, json: { error: "rate_limited" } }),
    });
    const busyStore = memoryStore(connected(0));
    expect(await new OAuthClient(BASE, busy.http, busyStore).refresh()).toBe(false);
    expect(busyStore.load()?.tokens?.refreshToken).toBe("nwr_old");
    let metadataServed = false;
    const offline = new OAuthClient(
      BASE,
      (request) => {
        if (request.url.endsWith("/oauth-authorization-server") && !metadataServed) {
          metadataServed = true;
          return authServer().http(request);
        }
        return Promise.reject(new Error("offline"));
      },
      memoryStore(connected(0)),
    );
    expect(await offline.refresh()).toBe(false);
    expect(offline.signedIn).toBe(true);
  });

  it("revokes the grant when signing out, and signs out even when the server does not answer", async () => {
    const server = authServer();
    const store = memoryStore(connected(0));
    await new OAuthClient(BASE, server.http, store).signOut();
    const revoke = server.received.find((request) => request.path === "/api/v1/oauth/revoke")!;
    expect(Object.fromEntries(revoke.form)).toEqual({ token: "nwr_old", client_id: "client-1" });
    expect(store.load()?.tokens).toBeNull();
    const offlineStore = memoryStore(connected(0));
    await new OAuthClient(BASE, () => Promise.reject(new Error("offline")), offlineStore).signOut();
    expect(offlineStore.load()?.tokens).toBeNull();
  });
});

describe("signIn", () => {
  it("opens the consent page, waits for the browser, exchanges the code and closes the redirect", async () => {
    const server = authServer();
    const client = new OAuthClient(BASE, server.http, memoryStore());
    const events: string[] = [];
    let opened = "";
    const redirect: Redirect = {
      uri: PROTOCOL_REDIRECT,
      wait: (state) => {
        events.push("wait");
        return Promise.resolve({ code: "c", state, iss: BASE });
      },
      close: () => events.push("close"),
    };
    const tokens = await signIn(client, redirect, (url) => {
      opened = url;
      events.push("open");
    });
    expect(tokens.accessToken).toBe("nwo_access");
    expect(new URL(opened).searchParams.get("redirect_uri")).toBe(PROTOCOL_REDIRECT);
    expect(events).toEqual(["open", "wait", "close"]);
  });

  it("closes the redirect when signing in fails", async () => {
    const client = new OAuthClient(BASE, authServer().http, memoryStore());
    let closed = false;
    const redirect: Redirect = {
      uri: PROTOCOL_REDIRECT,
      wait: () => Promise.reject(new Error("timed out")),
      close: () => {
        closed = true;
      },
    };
    await expect(signIn(client, redirect, () => undefined)).rejects.toThrow("timed out");
    expect(closed).toBe(true);
  });
});
