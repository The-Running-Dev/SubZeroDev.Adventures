import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { ApiError, request } from "../../api/client";
import { useLocale } from "../../app/locale/useLocale";
import { useAccount } from "../../app/providers/AccountProvider";
import { ResourceState } from "../../components/ResourceState";
import { useOnline } from "../../pwa/usePwa";
import "./invite-requests.css";

export default function InviteRequestPage() {
  const { t } = useTranslation("account");
  const { apiUrl, identity, loading, error: accountError } = useAccount();
  const online = useOnline();
  const { locale } = useLocale();
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [received, setReceived] = useState(false);
  const [error, setError] = useState<string>();

  async function submit() {
    setBusy(true);
    setError(undefined);
    try {
      await request(apiUrl, "/api/invite-requests", {
        method: "POST",
        public: true,
        body: { email, locale },
      });
      setEmail("");
      setReceived(true);
    } catch (failure) {
      const code = failure instanceof ApiError ? failure.code : "";
      setError(
        code === "invalid_email"
          ? "inviteInvalidEmail"
          : code === "rate_limited"
            ? "inviteRateLimited"
            : "inviteFailed",
      );
    } finally {
      setBusy(false);
    }
  }

  const showForm =
    !received &&
    online &&
    !loading &&
    !accountError &&
    identity.kind !== "member" &&
    identity.inviteRequestsEnabled;

  return (
    <section className="archive invite-request" aria-labelledby="invite-title">
      <div className="archive-heading">
        <h1 id="invite-title">{t("requestInvite")}</h1>
      </div>
      {received ? (
        <p role="status">{t("inviteReceived")}</p>
      ) : !online ? (
        <ResourceState state="offline" />
      ) : loading ? (
        <ResourceState state="loading" />
      ) : accountError ? (
        <ResourceState state="error" error={accountError} />
      ) : identity.kind === "member" ? (
        <p>{t("inviteAlreadyMember")}</p>
      ) : showForm ? (
        <form
          id="invite-form"
          className="invite-form"
          onSubmit={(event) => {
            event.preventDefault();
            if (!busy && email.trim()) void submit();
          }}
        >
          <p>{t("inviteIntro")}</p>
          <label htmlFor="invite-email">{t("inviteEmail")}</label>
          <input
            id="invite-email"
            name="email"
            type="email"
            autoComplete="email"
            maxLength={254}
            required
            disabled={busy}
            value={email}
            onChange={(event) => setEmail(event.target.value)}
          />
          {error && <p role="alert">{t(error)}</p>}
        </form>
      ) : (
        <p>{t("inviteUnavailable")}</p>
      )}
      <div className="invite-actions">
        {showForm && (
          // Outside the form so it can share a row with the way back; `form` keeps
          // it the form's submit button, Enter in the email field included.
          <button
            type="submit"
            form="invite-form"
            className="cabinet-button primary"
            disabled={busy || !email.trim()}
          >
            {t(busy ? "inviteSending" : "inviteSubmit")}
          </button>
        )}
        <Link to="/" className="cabinet-button quiet">
          {t("inviteBackToLibrary")}
        </Link>
      </div>
    </section>
  );
}
