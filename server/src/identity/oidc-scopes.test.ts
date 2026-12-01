/**
 * What the OIDC client asks its issuer for (issue #121), against a stand-in issuer: discovery
 * and the code grant are replaced, so `start` builds a real authorization URL from real
 * metadata and `finish` reads real claims, without a network or TLS. `oidc.test.ts` covers
 * the network side.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import * as actual from "openid-client";

const grant = vi.hoisted(() => ({
  claims: {} as Record<string, unknown>,
}));

vi.mock("openid-client", async (importOriginal) => {
  const original = await importOriginal<typeof import("openid-client")>();
  return {
    ...original,
    discovery: vi.fn(
      async (
        issuer: URL,
        clientId: string,
        clientSecret: string,
        clientAuth: actual.ClientAuth,
      ) =>
        new original.Configuration(
          {
            issuer: issuer.href,
            authorization_endpoint: new URL("auth", issuer).href,
            token_endpoint: new URL("token", issuer).href,
          },
          clientId,
          clientSecret,
          clientAuth,
        ),
    ),
    authorizationCodeGrant: vi.fn(async () => ({
      claims: () => grant.claims,
    })),
  };
});

const { createOidcProvider } = await import("./oidc.js");
const { oidcScopes } = await import("./registry.js");

const ISSUER = "https://issuer.test/realms/members/";
const REDIRECT = "https://api.test/api/auth/members/callback";

afterEach(() => {
  grant.claims = {};
});

async function requestedScope(scope?: string): Promise<string | null> {
  const provider = await createOidcProvider(
    "members",
    ISSUER,
    "adventures",
    "client-secret",
    undefined,
    scope,
  );
  const { url } = await provider.start(REDIRECT);
  return new URL(url).searchParams.get("scope");
}

describe("OIDC scopes", () => {
  it("asks for openid, profile and email by default", async () => {
    expect(await requestedScope()).toBe("openid profile email");
  });

  it("asks for only what the deployment configures", async () => {
    expect(await requestedScope(oidcScopes("openid"))).toBe("openid");
  });

  it.each([undefined, "", "   "])(
    "keeps the default when OIDC_SCOPES is %j",
    (value) => {
      expect(oidcScopes(value)).toBe("openid profile email");
    },
  );

  it("normalises the spacing of a configured list", () => {
    expect(oidcScopes("  openid\toffline_access  ")).toBe(
      "openid offline_access",
    );
  });

  it("links a sign-in whose token carries no name or email", async () => {
    grant.claims = { sub: "member-subject" };
    const provider = await createOidcProvider(
      "members",
      ISSUER,
      "adventures",
      "client-secret",
      undefined,
      "openid",
    );
    const { state, stash } = await provider.start(REDIRECT);

    const identity = await provider.finish({
      code: "code",
      state,
      stash,
      redirectUri: REDIRECT,
    });

    expect(identity).toEqual({ subject: "member-subject" });
  });
});
