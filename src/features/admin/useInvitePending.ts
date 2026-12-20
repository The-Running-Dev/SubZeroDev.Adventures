import { useQuery } from "@tanstack/react-query";
import { request } from "../../api/client";
import { useAccount } from "../../app/providers/AccountProvider";

/** How often the badge looks again. The owner is also told by email and Discord. */
const REFRESH_MS = 60_000;

/**
 * How many confirmed invite requests wait for a decision, for the badge on the Admin link
 * (`GET /api/admin/invite-requests/pending`). Zero for anyone who cannot manage the queue, and
 * no request is made for them. The key sits under the queue's own, so a decision made in the
 * queue refreshes the badge too.
 */
export function useInvitePending(): number {
  const { apiUrl, identity, isAdmin, refreshToken } = useAccount();
  const enabled = Boolean(
    apiUrl && isAdmin && identity.canManageInviteRequests,
  );
  const query = useQuery({
    queryKey: [
      "private",
      apiUrl,
      identity.playerId,
      refreshToken,
      "invite-requests",
      "pending",
    ],
    queryFn: ({ signal }) =>
      request<{ pending: number }>(
        apiUrl,
        "/api/admin/invite-requests/pending",
        { signal },
      ),
    enabled,
    refetchInterval: REFRESH_MS,
    gcTime: 0,
  });
  return enabled ? (query.data?.pending ?? 0) : 0;
}
