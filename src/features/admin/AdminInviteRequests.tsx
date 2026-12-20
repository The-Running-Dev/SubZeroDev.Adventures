import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { ApiError, request } from "../../api/client";
import { useAccount } from "../../app/providers/AccountProvider";
import { useLocale } from "../../app/locale/useLocale";
import { IconButton } from "../../components/IconButton";
import { ResourceState } from "../../components/ResourceState";
import { useOnline } from "../../pwa/usePwa";
import { useInvitePending } from "./useInvitePending";

const queuePath = "/api/admin/invite-requests";

interface InviteRequest {
  readonly id: number;
  readonly email: string;
  readonly status:
    | "pending"
    | "reviewing"
    | "inviting"
    | "invited"
    | "mail_accepted"
    | "closed";
  readonly revision: number;
  readonly createdAt: string;
  /** Platform's last answer, shown beside the status; Platform keeps the operation itself. */
  readonly platformState:
    "invited" | "enrolled" | "unsent" | "unknown" | "failed" | null;
  readonly platformUsername: string | null;
  readonly platformDetail: string | null;
}

type ReviewAction = "approve" | "decline" | "resend";

export function AdminInviteRequests() {
  const { apiUrl, identity, isAdmin, refreshToken } = useAccount();
  return apiUrl && isAdmin && identity.canManageInviteRequests ? (
    <InviteQueue
      key={JSON.stringify([apiUrl, identity.playerId, refreshToken])}
    />
  ) : null;
}

function InviteQueue() {
  const { apiUrl, identity, refreshToken } = useAccount();
  const { t } = useTranslation("admin");
  const online = useOnline();
  const client = useQueryClient();
  const [cursors, setCursors] = useState<number[]>([]);
  const before = cursors.at(-1);
  const queryKey = [
    "private",
    apiUrl,
    identity.playerId,
    refreshToken,
    "invite-requests",
  ] as const;
  const query = useQuery({
    queryKey: [...queryKey, before],
    queryFn: ({ signal }) =>
      request<{ requests: InviteRequest[]; next: number | null }>(
        apiUrl,
        before === undefined ? queuePath : `${queuePath}?before=${before}`,
        { signal },
      ),
    gcTime: 0,
  });
  const review = useMutation({
    mutationFn: ({
      id,
      revision,
      action,
    }: {
      id: number;
      revision: number;
      action: ReviewAction;
    }) =>
      request(apiUrl, `${queuePath}/${id}`, {
        method: "POST",
        body: { action, revision },
      }),
    onSettled: () => client.invalidateQueries({ queryKey }),
  });
  const next = query.data?.next;
  const waiting = useInvitePending();

  // The email and Discord notices link to `/?admin#invite-requests`.
  useEffect(() => {
    if (query.isSuccess && window.location.hash === "#invite-requests")
      document.getElementById("invite-requests")?.scrollIntoView?.();
  }, [query.isSuccess]);

  return (
    <section
      className="admin-block"
      id="invite-requests"
      aria-labelledby="invite-queue-title"
    >
      <h2 className="admin-heading" id="invite-queue-title">
        {t("invites.title")}
        {waiting > 0 && (
          <span
            className="admin-count"
            aria-label={t("invites.waiting", { count: waiting })}
          >
            {waiting}
          </span>
        )}
      </h2>
      <p className="admin-note">{t("invites.note")}</p>
      {query.isPending && <ResourceState state="loading" />}
      {query.isError && (
        <ResourceState
          state="error"
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      )}
      {review.isError && (
        <p role="alert">
          {t(
            review.error instanceof ApiError && review.error.status === 409
              ? "invites.conflict"
              : review.error instanceof ApiError &&
                  review.error.status === 503 &&
                  review.error.code === "invites_not_configured"
                ? "invites.notConfigured"
                : "invites.failed",
          )}
        </p>
      )}
      {query.isSuccess && (
        <>
          {query.data.requests.length === 0 && <p>{t("invites.empty")}</p>}
          <div className="admin-table-scroll" tabIndex={0}>
            <table className="admin-table">
              <thead>
                <tr>
                  <th scope="col">{t("invites.email")}</th>
                  <th scope="col">{t("invites.requested")}</th>
                  <th scope="col">{t("invites.status")}</th>
                  <th scope="col">{t("invites.username")}</th>
                  <th scope="col">
                    <span className="visually-hidden">{t("actions")}</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {query.data.requests.map((item) => (
                  <InviteRow
                    key={item.id}
                    item={item}
                    disabled={!online || review.isPending}
                    busyAction={
                      review.isPending && review.variables.id === item.id
                        ? review.variables.action
                        : undefined
                    }
                    onReview={(action) =>
                      review.mutate({
                        id: item.id,
                        revision: item.revision,
                        action,
                      })
                    }
                  />
                ))}
              </tbody>
            </table>
          </div>
          {(before !== undefined || next != null) && (
            <div className="admin-pager">
              {before !== undefined && (
                <IconButton
                  icon="chevronLeft"
                  label={t("invites.newer")}
                  onClick={() => setCursors(cursors.slice(0, -1))}
                />
              )}
              {next != null && (
                <IconButton
                  icon="chevronRight"
                  label={t("invites.older")}
                  onClick={() => setCursors([...cursors, next])}
                />
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}

function InviteRow({
  item,
  disabled,
  busyAction,
  onReview,
}: {
  item: InviteRequest;
  disabled: boolean;
  /** The action this row is waiting on, which shows a spinner in its own button. */
  busyAction: ReviewAction | undefined;
  onReview: (action: ReviewAction) => void;
}) {
  const { t } = useTranslation("admin");
  const { date } = useLocale();
  const open = item.status === "pending" || item.status === "reviewing";
  const note =
    item.platformState && item.platformState !== "invited"
      ? t(`invites.platform.${item.platformState}`)
      : undefined;

  return (
    <tr>
      <td>{item.email}</td>
      <td>
        {date(item.createdAt, { dateStyle: "medium", timeStyle: "short" })}
      </td>
      <td>
        {t(`invites.states.${item.status}`)}
        {note && <small className="admin-cell-note">{note}</small>}
        {item.platformDetail && (
          <small className="admin-cell-note">{item.platformDetail}</small>
        )}
      </td>
      <td>{item.platformUsername && <code>{item.platformUsername}</code>}</td>
      <td className="admin-actions">
        {open && (
          <IconButton
            icon="check"
            label={t("invites.approve")}
            hint={t("invites.approveHint")}
            disabled={disabled}
            busy={busyAction === "approve"}
            onClick={() => onReview("approve")}
          />
        )}
        {item.status === "inviting" && (
          <IconButton
            icon="sync"
            label={t("invites.retry")}
            hint={t("invites.retryHint")}
            disabled={disabled}
            busy={busyAction === "approve"}
            onClick={() => onReview("approve")}
          />
        )}
        {(item.status === "invited" ||
          (item.status === "inviting" && item.platformState === "unknown")) && (
          <IconButton
            icon="mailCheck"
            label={t("invites.resend")}
            hint={t("invites.resendHint")}
            disabled={disabled}
            busy={busyAction === "resend"}
            onClick={() => onReview("resend")}
          />
        )}
        {open && (
          <IconButton
            icon="close"
            tone="danger"
            label={t("invites.decline")}
            hint={t("invites.declineHint")}
            disabled={disabled}
            busy={busyAction === "decline"}
            onClick={() => onReview("decline")}
          />
        )}
      </td>
    </tr>
  );
}
