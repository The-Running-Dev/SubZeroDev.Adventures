import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { ApiError, request } from "../../api/client";
import { useAccount } from "../../app/providers/AccountProvider";
import "./invite-requests.css";

type Outcome = "confirming" | "confirmed" | "invalid" | "failed";

/** The token rides in the fragment, so it never reaches a server log or a Referer. */
function readToken(): string {
  return decodeURIComponent(window.location.hash.slice(1));
}

export default function ConfirmInvitePage() {
  const { t } = useTranslation("account");
  const { apiUrl } = useAccount();
  const [token] = useState(readToken);
  const [outcome, setOutcome] = useState<Outcome>(
    token ? "confirming" : "invalid",
  );

  const confirm = useCallback(
    async (signal?: AbortSignal) => {
      setOutcome("confirming");
      try {
        await request(apiUrl, "/api/invite-requests/confirm", {
          method: "POST",
          public: true,
          body: { token },
          signal,
        });
        if (!signal?.aborted) setOutcome("confirmed");
      } catch (failure) {
        if (signal?.aborted) return;
        setOutcome(
          failure instanceof ApiError && failure.code === "invalid_token"
            ? "invalid"
            : "failed",
        );
      }
    },
    [apiUrl, token],
  );

  useEffect(() => {
    if (!token) return;
    // Drop the token from the address bar and history once it has been read.
    window.history.replaceState(
      window.history.state,
      "",
      window.location.pathname + window.location.search,
    );
    const controller = new AbortController();
    void confirm(controller.signal);
    return () => controller.abort();
  }, [confirm, token]);

  return (
    <section
      className="archive invite-request"
      aria-labelledby="invite-confirm-title"
    >
      <div className="archive-heading">
        <h1 id="invite-confirm-title">{t("confirmInvite")}</h1>
      </div>
      {outcome === "confirming" ? (
        <p role="status">{t("inviteConfirming")}</p>
      ) : outcome === "confirmed" ? (
        <p role="status">{t("inviteConfirmed")}</p>
      ) : outcome === "invalid" ? (
        <p role="alert">{t("inviteConfirmInvalid")}</p>
      ) : (
        <p role="alert">{t("inviteConfirmFailed")}</p>
      )}
      <div className="invite-actions">
        {outcome === "invalid" ? (
          <Link to="/request-invite" className="cabinet-button">
            {t("requestInvite")}
          </Link>
        ) : outcome === "failed" ? (
          <button
            type="button"
            className="cabinet-button"
            onClick={() => void confirm()}
          >
            {t("inviteConfirmRetry")}
          </button>
        ) : null}
        <Link to="/" className="cabinet-button quiet">
          {t("inviteBackToLibrary")}
        </Link>
      </div>
    </section>
  );
}
