/**
 * The callback against an issuer that sends `iss` on its authorization response (RFC 9207),
 * as Keycloak does. Discovery is replaced so the metadata can advertise it; the code grant
 * is the real one, so `openid-client` validates the callback exactly as it does in
 * production. The token endpoint is a stub that refuses the code: reaching it at all proves
 * the callback passed validation, which is the part that failed every members sign-in.
 */
import { describe, expect, it, vi } from "vitest";
import * as actual from "openid-client";

const ISSUER = "https://issuer.test/realms/members";
const REDIRECT = "https://api.test/api/auth/members/callback";

const tokenRequests = vi.hoisted(() => ({ count: 0 }));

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
      ) => {
        const config = new original.Configuration(
          {
            issuer: issuer.href,
            authorization_endpoint: `${issuer.href}/auth`,
            token_endpoint: `${issuer.href}/token`,
            authorization_response_iss_parameter_supported: true,
          },
          clientId,
          clientSecret,
          clientAuth,
        );
        config[original.customFetch] = async () => {
          tokenRequests.count += 1;
          return new Response(JSON.stringify({ error: "invalid_grant" }), {
            status: 400,
            headers: { "content-type": "application/json" },
          });
        };
        return config;
      },
    ),
  };
});

const { createOidcProvider } = await import("./oidc.js");

/** Why the callback failed, `cause` included -- `openid-client` puts the detail there. */
function reason(error: unknown): string {
  const e = error as { message?: string; error?: string; cause?: unknown };
  const cause = (e.cause as { message?: string } | undefined)?.message;
  return [e.message, e.error, cause].filter(Boolean).join(" / ");
}

async function callback(iss?: string): Promise<string> {
  tokenRequests.count = 0;
  const provider = await createOidcProvider(
    "members",
    ISSUER,
    "adventures",
    "client-secret",
    undefined,
    "openid",
  );
  const { state, stash } = await provider.start(REDIRECT);
  return provider
    .finish({
      code: "code",
      state,
      stash,
      redirectUri: REDIRECT,
      ...(iss ? { iss } : {}),
    })
    .then(
      () => "signed in",
      (error: unknown) => reason(error),
    );
}

describe("OIDC callback from an issuer that sends iss", () => {
  it("passes the issuer's iss through, so the code reaches the token endpoint", async () => {
    const error = await callback(new URL(ISSUER).href);
    expect(tokenRequests.count).toBe(1);
    expect(error).toMatch(/invalid_grant/);
  });

  it("refuses a callback whose iss names another issuer, before redeeming the code", async () => {
    const error = await callback("https://elsewhere.test/");
    expect(tokenRequests.count).toBe(0);
    expect(error).toMatch(/iss/);
  });

  it("refuses a callback without iss -- the failure the route used to cause", async () => {
    const error = await callback();
    expect(tokenRequests.count).toBe(0);
    expect(error).toMatch(/"iss" \(issuer\) missing/);
  });
});
