import { useTranslation } from "react-i18next";
import { Suspense, useEffect, useState } from "react";
import { Outlet, useLocation } from "react-router";
import { PlayerHost } from "../features/play/PlayerHost";
import { ResourceState } from "../components/ResourceState";
import { PwaStatus } from "../pwa/PwaStatus";
import { Header } from "../Header";
import { AccountPanel } from "../play/AccountPanel";
import { MatrixRain } from "../play/MatrixRain";
import { useInvitePending } from "../features/admin/useInvitePending";
import { useAccount } from "./providers/AccountProvider";
import { useTheme } from "./providers/ThemeProvider";
import { PlayerShellContext, type PlayerShellState } from "./playerShell";
import { ErrorBoundary } from "./ErrorBoundary";

export function AppShell() {
  const location = useLocation();
  const { t } = useTranslation("titles");
  useEffect(() => {
    const path = location.pathname;
    const key = path.startsWith("/offline")
      ? "offline"
      : path.startsWith("/play/")
        ? "play"
        : path === "/"
          ? "library"
          : path === "/ranking"
            ? "ranking"
            : path === "/profile"
              ? "profile"
              : path === "/content"
                ? "content"
                : path === "/captures"
                  ? "captures"
                  : path === "/start"
                    ? "start"
                    : path === "/request-invite"
                      ? "requestInvite"
                      : path === "/request-invite/confirm"
                        ? "confirmInvite"
                        : path === "/discussions"
                          ? "discussions"
                          : path.startsWith("/discussions/")
                            ? "thread"
                            : path.startsWith("/u/")
                              ? "publicProfile"
                              : "missing";
    document.title = `${t(key)} · SubZeroDev Adventures`;
  }, [location.pathname, t]);
  const { theme, changeTheme } = useTheme();
  const account = useAccount();
  const pendingInvites = useInvitePending();
  const [player, setPlayer] = useState<PlayerShellState | null>(null);
  const current =
    location.pathname === "/ranking"
      ? "standings"
      : location.pathname === "/content"
        ? "content"
        : location.pathname === "/start"
          ? "start"
          : location.pathname.startsWith("/discussions")
            ? "discussions"
            : location.pathname === "/profile" ||
                location.pathname.startsWith("/u/")
              ? "profile"
              : player?.title
                ? "playing"
                : "shelf";
  return (
    <PlayerShellContext.Provider value={setPlayer}>
      {theme === "matrix" && <MatrixRain />}
      <main
        className={player?.hidden ? "play-main onboarding-active" : "play-main"}
      >
        <a className="skip-link" href="#route-content">
          {t("skip", { ns: "shell" })}
        </a>
        <Header
          hidden={player?.hidden}
          current={current}
          playingTitle={player?.title}
          onSelectShelf={player?.onSelectShelf}
          theme={theme}
          onThemeChange={changeTheme}
        >
          {account.apiUrl && (
            <AccountPanel
              apiUrl={account.apiUrl}
              identity={account.identity}
              loading={account.loading}
              authError={account.authError}
              onChanged={account.refreshIdentity}
              isAdmin={account.isAdmin}
              pendingInvites={pendingInvites}
              profileAvailable={
                location.pathname !== "/profile" &&
                account.identity.kind !== "anonymous"
              }
            />
          )}
        </Header>
        <PwaStatus playing={Boolean(player?.title)} />
        <div id="route-content" tabIndex={-1}>
          <PlayerHost key={account.sessionGeneration} />
          <ErrorBoundary key={location.pathname + location.search}>
            <Suspense fallback={<ResourceState state="loading" />}>
              <Outlet />
            </Suspense>
          </ErrorBoundary>
        </div>
        {!player?.hidden && (
          <footer className="site-footer">
            {t("poweredBy", { ns: "shell" })}{" "}
            <a href="https://game-engine.subzerodev.com/">GodComplex</a>
          </footer>
        )}
      </main>
    </PlayerShellContext.Provider>
  );
}
