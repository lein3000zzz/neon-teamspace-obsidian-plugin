/** What a sync and a check say when Neon will not tell whom the connection acts as. */

import { describe, expect, it } from "vitest";

import { NeonClient } from "../../src/api/client";
import { NeonApiError } from "../../src/api/errors";
import { OAuthClient, type OAuthState } from "../../src/auth/oauth";
import { whoamiProblem } from "../../src/sync/engine";
import { harness } from "../fixtures/sync";

function refusing(error: unknown, signIn: "oauth" | "token" = "oauth") {
  const h = harness();
  h.settings.signIn = signIn;
  h.neon.whoami = () => Promise.reject(error instanceof Error ? error : new Error(String(error)));
  return h;
}

describe("a sync Neon does not let in", () => {
  it("says it could not reach the server, once, and what to check", async () => {
    const h = refusing(
      new NeonApiError(0, "unreachable", "Neon did not answer: net::ERR_CONNECTION_REFUSED"),
    );
    const result = await h.engine.sync();
    expect(result.errors.map((error) => error.message)).toEqual([
      "Could not reach https://neon.example.com (net::ERR_CONNECTION_REFUSED). Check the address in Settings → Neon Teamspace, and your network.",
    ]);
    await expect(h.engine.check()).rejects.toThrow(/^Could not reach/);
  });

  it("says Neon ended the sign-in, for a connection made through the browser", async () => {
    const h = refusing(new NeonApiError(401, "unauthorized", "the API token does not work"));
    expect((await h.engine.sync()).errors[0]!.message).toBe(
      "Neon ended this device's sign-in. Connect again in Settings → Neon Teamspace.",
    );
    const signedOut = refusing(new NeonApiError(401, "signed_out", "Not signed in to Neon."));
    expect((await signedOut.engine.sync()).errors[0]!.message).toMatch(/^Neon ended/);
  });

  it("says Neon refused the API token pasted in", async () => {
    const h = refusing(
      new NeonApiError(401, "unauthorized", "the API token does not work"),
      "token",
    );
    expect((await h.engine.sync()).errors[0]!.message).toMatch(
      /^Neon refused the API token: it is unknown, revoked or expired/,
    );
  });

  it("says a server that answers otherwise is not Neon", async () => {
    const h = harness();
    h.neon.whoami = () => Promise.resolve(null as never);
    expect((await h.engine.sync()).errors[0]!.message).toBe(
      "https://neon.example.com does not answer as a Neon Teamspace server.",
    );
    await expect(h.engine.check()).rejects.toThrow(/does not answer as a Neon Teamspace server/);
  });

  it("says anything else is Neon's refusal", async () => {
    const h = refusing(new NeonApiError(403, "forbidden", "Not for you."));
    expect((await h.engine.sync()).errors[0]!.message).toBe("Neon refused the sync: Not for you.");
  });

  it("names a sign-in Neon ended before the next sync, as the reason none runs", () => {
    const h = harness();
    h.settings.signedOut = true;
    h.connected.yes = false;
    expect(h.engine.blocker()).toMatch(/^Neon ended this device's sign-in/);
  });

  it("says a server older than 0.2.3 must be updated, before listing anything", async () => {
    const h = harness();
    h.neon.dialect = undefined;

    const result = await h.engine.sync();

    expect(result.ran).toBe(false);
    expect(result.errors[0]!.message).toBe(
      "This Neon Teamspace server is older than 0.2.3, which syncing needs. Ask its owner to update it.",
    );
    expect(h.neon.calls).toEqual(["whoami "]);
    await expect(h.engine.check()).rejects.toThrow(/older than 0\.2\.3/);
  });

  it("names the setting that keeps a sync from running", () => {
    const h = harness();
    h.settings.syncs = false;
    expect(h.engine.blocker()).toBe(
      "To sync from this device, turn on 'This device syncs with Neon' in Settings → Neon Teamspace.",
    );
    expect(h.engine.canConnect()).toBe(false);
    h.settings.syncs = true;
    h.connected.yes = false;
    expect(h.engine.blocker()).toBe("Connect to Neon in Settings → Neon Teamspace.");
    expect(h.engine.canConnect()).toBe(true);
    h.settings.signIn = "token";
    expect(h.engine.blocker()).toBe(
      "Paste an API token in Settings → Neon Teamspace to connect to Neon.",
    );
    expect(h.engine.canConnect()).toBe(false);
    h.connected.yes = true;
    h.settings.workspaces = [];
    expect(h.engine.blocker()).toBe("Choose the workspaces to sync in Settings → Neon Teamspace.");
  });
});

describe("an expired sign-in on a device with no network", () => {
  it("says the server could not be reached, not that it refused", async () => {
    const offline = () => Promise.reject(new Error("net::ERR_INTERNET_DISCONNECTED"));
    let state: OAuthState = {
      server: "https://neon.example.com",
      clientId: "client-1",
      tokens: { accessToken: "a", refreshToken: "r", expiresAt: 0, scope: "read write" },
    };
    // Its OAuth metadata not read yet, as after any restart.
    const oauth = new OAuthClient(
      "https://neon.example.com",
      offline,
      {
        load: () => state,
        save: (next) => {
          state = next;
          return Promise.resolve();
        },
      },
      () => 60 * 60 * 1000,
    );
    const api = new NeonClient("https://neon.example.com", offline, oauth, () => 60 * 60 * 1000);

    const error = await api.whoami().catch((thrown: unknown) => thrown);

    expect(
      whoamiProblem(error, {
        server: "https://neon.example.com",
        root: "Neon",
        attachments: "_attachments",
        workspaces: [],
        syncs: true,
        signIn: "oauth",
      }),
    ).toBe(
      "Could not reach https://neon.example.com (net::ERR_INTERNET_DISCONNECTED). Check the address in Settings → Neon Teamspace, and your network.",
    );
    expect(state.tokens?.refreshToken).toBe("r");
  });
});
