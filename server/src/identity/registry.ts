/**
 * Assembles the configured `IdentityProvider`s from the environment at startup. Unset
 * credentials for a provider simply omit it from the map -- routes/identity.ts answers
 * `oauth_not_configured` for a provider that isn't present.
 *
 * `OIDC_PROVIDER_NAME` names the one generic OIDC provider this deployment configures --
 * "members" in production, pointed at Platform's identity provider via `OIDC_ISSUER_URL`.
 * Swapping providers, or adding a second, is an environment-variable change; nothing here
 * names a vendor. Client authentication is RFC 6749's Basic auth, the only kind any
 * configured issuer has needed since the move to `members` (issue #123).
 */
import { DEFAULT_SCOPE, createOidcProvider } from "./oidc.js";
import { createDevIdentityProvider } from "./dev.js";
import type { IdentityProvider } from "./provider.js";

export async function loadIdentityProviders(): Promise<
  ReadonlyMap<string, IdentityProvider>
> {
  const providers = new Map<string, IdentityProvider>();

  // `dev.ts`'s fake provider -- localhost sign-in with no issuer to configure (docs/
  // preview.md). Refused outright in production regardless of `DEV_IDENTITY`, so this can
  // never reach the deployed API by nothing more than a stray environment variable: the
  // deployed docker-compose.yml would have to both set `NODE_ENV=production` (it already
  // does) *and* stop setting it, which is not something one variable slipping in can do.
  if (process.env.DEV_IDENTITY === "1") {
    if (process.env.NODE_ENV === "production") {
      throw new Error(
        "DEV_IDENTITY=1 is refused when NODE_ENV=production -- this provider is a fake sign-in and must never run on the deployed API.",
      );
    }
    providers.set("dev", createDevIdentityProvider());
    return providers;
  }

  const oidcIssuer = process.env.OIDC_ISSUER_URL;
  const oidcClientId = process.env.OIDC_CLIENT_ID;
  const oidcClientSecret = process.env.OIDC_CLIENT_SECRET;
  if (oidcIssuer && oidcClientId && oidcClientSecret) {
    // `||`, not `??` -- docker-compose.yml's `${OIDC_PROVIDER_NAME:-}` interpolation makes
    // an unset value an empty string inside the container, not literally absent.
    const name = process.env.OIDC_PROVIDER_NAME || "oidc";
    providers.set(
      name,
      await createOidcProvider(
        name,
        oidcIssuer,
        oidcClientId,
        oidcClientSecret,
        oidcScopes(process.env.OIDC_SCOPES),
      ),
    );
  }

  return providers;
}

/**
 * `OIDC_SCOPES`, space-separated as OAuth writes them. Unset or blank -- docker-compose.yml's
 * `${OIDC_SCOPES:-}` makes unset an empty string -- keeps the default (issue #121).
 */
export function oidcScopes(value: string | undefined): string {
  const scopes = (value ?? "").split(/\s+/).filter(Boolean);
  return scopes.length > 0 ? scopes.join(" ") : DEFAULT_SCOPE;
}
