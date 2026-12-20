import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { ApiError, request } from "../../api/client";
import { useAccount } from "../../app/providers/AccountProvider";
import { useLocale } from "../../app/locale/useLocale";
import { IconButton } from "../../components/IconButton";
import { ResourceState } from "../../components/ResourceState";
import { useOnline } from "../../pwa/usePwa";

const queuePath = "/api/admin/invite-requests";

interface InviteRequest {
  readonly id: number;
  readonly email: string;
  readonly status: "pending" | "reviewing" | "mail_accepted" | "closed";
  readonly revision: number;
  readonly createdAt: string;
  readonly platformOperationId: string | null;
}

type ReviewAction =
  | { action: "start" | "accept" | "close" }
  | {
      action: "record";
      operationId: string;
    };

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
        body: { ...action, revision },
      }),
    onSettled: () => client.invalidateQueries({ queryKey }),
  });
  const next = query.data?.next;

  return (
    <section className="admin-block" aria-labelledby="invite-queue-title">
      <h2 className="admin-heading" id="invite-queue-title">
        {t("invites.title")}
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
                  <th scope="col">{t("invites.operation")}</th>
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
          {before !== undefined && (
            <button
              type="button"
              className="admin-sync"
              onClick={() => setCursors(cursors.slice(0, -1))}
            >
              {t("invites.newer")}
            </button>
          )}
          {next != null && (
            <button
              type="button"
              className="admin-sync"
              onClick={() => setCursors([...cursors, next])}
            >
              {t("invites.older")}
            </button>
          )}
        </>
      )}
    </section>
  );
}

function InviteRow({
  item,
  disabled,
  onReview,
}: {
  item: InviteRequest;
  disabled: boolean;
  onReview: (action: ReviewAction) => void;
}) {
  const { t } = useTranslation("admin");
  const { date } = useLocale();
  const [operationId, setOperationId] = useState("");

  return (
    <tr>
      <td>{item.email}</td>
      <td>
        {date(item.createdAt, { dateStyle: "medium", timeStyle: "short" })}
      </td>
      <td>{t(`invites.states.${item.status}`)}</td>
      <td>
        {item.platformOperationId && <code>{item.platformOperationId}</code>}
      </td>
      <td className="admin-actions">
        {item.status === "pending" && (
          <IconButton
            icon="play"
            label={t("invites.start")}
            hint={t("invites.startHint")}
            disabled={disabled}
            onClick={() => onReview({ action: "start" })}
          />
        )}
        {item.status === "reviewing" &&
          (item.platformOperationId ? (
            <IconButton
              icon="mailCheck"
              label={t("invites.accept")}
              hint={t("invites.acceptHint")}
              disabled={disabled}
              onClick={() => onReview({ action: "accept" })}
            />
          ) : (
            <form
              onSubmit={(event) => {
                event.preventDefault();
                if (!disabled)
                  onReview({
                    action: "record",
                    operationId: operationId.trim(),
                  });
              }}
            >
              <input
                aria-label={t("invites.operationFor", { email: item.email })}
                placeholder="r-…"
                required
                maxLength={26}
                pattern="r-[a-f0-9]{24}"
                value={operationId}
                onChange={(event) => setOperationId(event.target.value)}
              />
              <IconButton
                type="submit"
                icon="save"
                label={t("invites.record")}
                hint={t("invites.recordHint")}
                disabled={disabled}
              />
            </form>
          ))}
        {(item.status === "pending" || item.status === "reviewing") && (
          <IconButton
            icon="close"
            tone="danger"
            label={t("invites.close")}
            hint={t("invites.closeHint")}
            disabled={disabled}
            onClick={() => onReview({ action: "close" })}
          />
        )}
      </td>
    </tr>
  );
}
