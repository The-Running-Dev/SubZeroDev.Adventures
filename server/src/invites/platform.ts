/**
 * Platform's invitation service (SubZeroDev.Platform `workloads/identity-provider`, "The invitation
 * service"), as the invite queue's Approve and Resend reach it. The service creates the member in the
 * members realm and has Keycloak email the setup link; it keeps the operation's record, resend and
 * expiry. This side holds only the bearer secret, which can start and resend invitations and nothing
 * else.
 *
 * Each invitation is named by a key this side chooses (`inviteKey`), so a retry of Approve continues
 * the same invitation and never sends a second email; only Resend asks for one.
 */

export type PlatformInviteState =
  "invited" | "enrolled" | "unsent" | "unknown" | "failed";

export interface PlatformInviteAnswer {
  readonly operation: string;
  readonly state: PlatformInviteState;
  readonly username?: string;
  readonly detail?: string;
}

/** Platform refused, or could not be reached. Nothing here says whether an email went out. */
export class PlatformInviteError extends Error {
  readonly status: number | undefined;
  readonly code: string;
  constructor(status: number | undefined, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export interface PlatformInvites {
  start(key: string, email: string): Promise<PlatformInviteAnswer>;
  resend(key: string): Promise<PlatformInviteAnswer>;
}

/** The key Platform knows a request by. Stable for the row, at least 8 characters. */
export const inviteKey = (requestId: number) =>
  `adventures-invite-${requestId}`;

const STATES = new Set<string>([
  "invited",
  "enrolled",
  "unsent",
  "unknown",
  "failed",
]);

function answerFrom(body: unknown): PlatformInviteAnswer {
  const value = (body ?? {}) as Record<string, unknown>;
  if (
    typeof value.operation !== "string" ||
    typeof value.state !== "string" ||
    !STATES.has(value.state)
  )
    throw new PlatformInviteError(
      undefined,
      "invalid_answer",
      "Platform answered without an operation and state",
    );
  return {
    operation: value.operation,
    state: value.state as PlatformInviteState,
    ...(typeof value.username === "string" && { username: value.username }),
    ...(typeof value.detail === "string" && {
      detail: value.detail.slice(0, 500),
    }),
  };
}

/**
 * An invitation is a few Keycloak admin requests on Platform's side, each with its own 30-second
 * deadline, so this waits longer than any one of them.
 */
const TIMEOUT_MS = 100_000;

export function platformInvites(
  baseUrl: string,
  secret: string,
  fetcher: typeof fetch = fetch,
): PlatformInvites {
  const base = baseUrl.replace(/\/+$/, "");
  async function call(path: string, body?: unknown) {
    let response: Response;
    try {
      response = await fetcher(`${base}${path}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${secret}`,
          ...(body !== undefined && { "content-type": "application/json" }),
        },
        ...(body !== undefined && { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      throw new PlatformInviteError(
        undefined,
        "unreachable",
        "Platform's invitation service did not answer",
      );
    }
    const parsed: unknown = await response.json().catch(() => undefined);
    if (response.ok) return answerFrom(parsed);
    const error = (parsed ?? {}) as { error?: unknown; detail?: unknown };
    throw new PlatformInviteError(
      response.status,
      typeof error.error === "string" ? error.error : "refused",
      typeof error.detail === "string"
        ? error.detail.slice(0, 500)
        : `Platform answered ${response.status}`,
    );
  }
  return {
    start: (key, email) => call("/invites", { requestId: key, email }),
    resend: (key) => call(`/invites/${encodeURIComponent(key)}/resend`),
  };
}

/** `PLATFORM_INVITES_URL` and `PLATFORM_INVITES_SECRET`, both or neither. */
export function parsePlatformInvites(
  url: string | undefined,
  secret: string | undefined,
): PlatformInvites | undefined {
  const base = url?.trim();
  const key = secret?.trim();
  if (!base && !key) return undefined;
  if (!base || !key)
    throw new Error(
      "PLATFORM_INVITES_URL and PLATFORM_INVITES_SECRET must be set together",
    );
  let parsed: URL;
  try {
    parsed = new URL(base);
  } catch {
    throw new Error("PLATFORM_INVITES_URL must be an http or https URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
    throw new Error("PLATFORM_INVITES_URL must be an http or https URL");
  if (key.length < 32)
    throw new Error("PLATFORM_INVITES_SECRET must be at least 32 characters");
  return platformInvites(base, key);
}
