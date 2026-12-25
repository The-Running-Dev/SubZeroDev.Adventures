import { useMemo, useState } from "react";
import { Link, useHref } from "react-router";
import { useTranslation } from "react-i18next";
import { useLibrary } from "./useLibrary";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useAccount } from "../../app/providers/AccountProvider";
import { deleteStoryProgress } from "../../api/progress";
import { STORY_DELETED } from "../play/storyDeleted";
import { useOnline } from "../../pwa/usePwa";
import { useLocale } from "../../app/locale/useLocale";
import { Panel } from "../../components/Panel";
import { Stat } from "../../components/Stat";
import { ResourceState } from "../../components/ResourceState";
import { BadgeGrid } from "../../play/BadgeGrid";
import { playEarnedBadgeCount } from "../../play/badges";
import type { BrowserCampaign } from "../../play/composition";
import type { CampaignProgress } from "../../play/identity";
import "./library.css";

const playPath = (campaignId: string) =>
  `/play/${encodeURIComponent(campaignId)}`;

/*
 * The library home in the disk-library dress it wore before the Frontend series: one
 * `.archive` screen, a `.dossier-grid` of numbered disks, and the selected disk's briefing
 * folded open beneath it (`play.css` owns every one of those classes, and the phone rules
 * for them). The newer pieces -- continue playing, search and filter, the record and the
 * network panels -- sit inside or beside that frame rather than replacing it.
 */
export default function Library() {
  const { t } = useTranslation("library");
  const { t: tx } = useTranslation("playerExtras");
  const { number } = useLocale();
  const online = useOnline();
  const { account, catalog, progress, saves, badges, stats } = useLibrary();
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState("all");
  const [selectedId, setSelectedId] = useState<string>();
  const campaigns = useMemo(
    () => (catalog.data?.campaigns ?? []).filter((c) => !c.hidden),
    [catalog.data],
  );
  const progressById = new Map(
    progress.data?.progress.map((p) => [p.campaignId, p]),
  );
  const resumable = new Set(saves.data?.saves.map((s) => s.campaignId));
  const latest = [...(saves.data?.saves ?? [])]
    .sort((a, b) => b.savedAt.localeCompare(a.savedAt))
    .find((save) => campaigns.some((c) => c.campaignId === save.campaignId));
  const continuing = campaigns.find((c) => c.campaignId === latest?.campaignId);
  const owned = Boolean(account.identity.playerId && account.apiUrl);
  // `started` is only offered to a signed-in player, so a selection left over from before a
  // sign-out has to fall back rather than survive as a blank control over an empty grid.
  const activeFilter = filter === "started" && !owned ? "all" : filter;
  const visible = campaigns.filter(
    (c) =>
      (!search ||
        `${c.title} ${c.description}`
          .toLocaleLowerCase()
          .includes(search.toLocaleLowerCase())) &&
      (activeFilter === "all" ||
        (activeFilter === "featured" && c.featured) ||
        (activeFilter === "started" && progressById.has(c.campaignId))),
  );
  // A selection the search or filter has hidden falls back to the first disk still on the
  // shelf, so one briefing is always open -- the old library's resting state.
  const selected =
    visible.find((c) => c.campaignId === selectedId) ?? visible[0];
  const entries = progress.data?.progress ?? [];
  const progressLabel = (entry: CampaignProgress) => (
    <>
      {t(entry.status === "ended" ? "finished" : "inProgress", {
        count: entry.stepCount,
      })}
      {entry.endings.total > 0 && (
        <>
          {" "}
          ·{" "}
          {t("endings", {
            found: number(entry.endings.found),
            total: number(entry.endings.total),
          })}
        </>
      )}
    </>
  );
  const diskStatus = (campaign: BrowserCampaign) =>
    campaign.mine
      ? tx(campaign.visibility === "public" ? "published" : "private")
      : tx(campaign.featured ? "featured" : "ready");
  const state = (query: {
    isPending: boolean;
    error: unknown;
    refetch: () => unknown;
  }) => (
    <ResourceState
      state={!online ? "offline" : query.isPending ? "loading" : "error"}
      error={query.error}
      onRetry={
        online
          ? () => {
              void query.refetch();
            }
          : undefined
      }
    />
  );
  return (
    <div className="library-page">
      <section className="archive" aria-labelledby="library-title">
        <div className="archive-heading">
          <p className="eyebrow">{tx("insertDisk")}</p>
          <h1 id="library-title">{t("title")}</h1>
          <p>{t("intro")}</p>
        </div>
        {!owned && !account.loading && (
          <p className="library-welcome">{t("welcomeBody")}</p>
        )}
        {owned && (
          <section
            className="library-continue"
            aria-labelledby="continue-title"
          >
            <h2 id="continue-title" className="eyebrow">
              {t("continueTitle")}
            </h2>
            {saves.isPending || saves.error ? (
              state(saves)
            ) : continuing ? (
              <div className="library-continue-row">
                <strong>{continuing.title}</strong>
                {online ? (
                  <Link
                    className="cabinet-button primary"
                    to={playPath(continuing.campaignId)}
                  >
                    {t("continue")}
                    <span className="visually-hidden">
                      : {continuing.title}
                    </span>
                  </Link>
                ) : (
                  <span className="cabinet-button quiet" aria-disabled="true">
                    {t("reconnect")}
                  </span>
                )}
              </div>
            ) : (
              <p>{t("noSave")}</p>
            )}
          </section>
        )}
        <div className="library-toolbar">
          <label>
            <span>{t("search")}</span>
            <input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </label>
          <label>
            <span>{t("filter")}</span>
            <select
              value={activeFilter}
              onChange={(e) => setFilter(e.target.value)}
            >
              <option value="all">{t("all")}</option>
              <option value="featured">{t("featured")}</option>
              {owned && <option value="started">{t("started")}</option>}
            </select>
          </label>
          <div className="library-toolbar-links">
            {account.identity.kind !== "member" &&
              account.identity.inviteRequestsEnabled && (
                <Link className="cabinet-button quiet" to="/request-invite">
                  {t("account:requestInvite")}
                </Link>
              )}
            <Link className="cabinet-button quiet" to="/start">
              {t("gettingStarted")}
            </Link>
            <Link className="cabinet-button quiet" to="/offline">
              {t("offline:title")}
            </Link>
          </div>
        </div>
        {catalog.isPending || catalog.error ? (
          state(catalog)
        ) : visible.length ? (
          <div className="dossier-grid" aria-label={tx("dossiers")}>
            {visible.map((campaign, index) => {
              const isSelected = campaign === selected;
              // An odd-numbered shelf's final tile has no partner column, so it spans both
              // and drops the left-column border that only separates adjacent tiles.
              const isLastOdd =
                index === visible.length - 1 && visible.length % 2 === 1;
              const entry = progressById.get(campaign.campaignId);
              // Numbered by position in the whole catalog, so a disk keeps its number when
              // a search or filter hides the ones before it.
              const diskNumber = String(
                campaigns.indexOf(campaign) + 1,
              ).padStart(2, "0");
              return (
                <div
                  key={campaign.campaignId}
                  className={[
                    "dossier-tile",
                    isLastOdd
                      ? "dossier-span-full"
                      : index % 2 === 0
                        ? "dossier-col-left"
                        : "",
                  ]
                    .filter(Boolean)
                    .join(" ")}
                >
                  <button
                    type="button"
                    className={[
                      "dossier",
                      campaign.featured ? "dossier-featured" : "",
                      isSelected ? "is-selected" : "",
                    ]
                      .filter(Boolean)
                      .join(" ")}
                    onClick={() => setSelectedId(campaign.campaignId)}
                    aria-pressed={isSelected}
                  >
                    {/* The `{" "}`s are for the button's accessible name: `.dossier` is a
                        grid, which drops whitespace-only text between its items visually,
                        but without them the name runs "FEATUREDFirst10 min" together. */}
                    <span className="dossier-number">
                      {tx("disk", { number: diskNumber })} //{" "}
                      {diskStatus(campaign)}
                    </span>{" "}
                    <strong>{campaign.title}</strong>{" "}
                    {campaign.duration && <span>{campaign.duration}</span>}{" "}
                    {entry && (
                      <span className="dossier-progress">
                        {progressLabel(entry)}
                      </span>
                    )}
                  </button>
                  {isSelected && (
                    <DossierBrief
                      campaign={campaign}
                      resumable={resumable.has(campaign.campaignId)}
                      played={
                        owned && (!!entry || resumable.has(campaign.campaignId))
                      }
                      online={online}
                    />
                  )}
                </div>
              );
            })}
          </div>
        ) : (
          <ResourceState state="empty" />
        )}
      </section>
      {owned && (
        <Panel aria-labelledby="your-record-title">
          <h2 id="your-record-title">
            {t("yourRecord", {
              name: account.identity.displayName ?? t("guest"),
            })}
          </h2>
          {progress.isPending || progress.error ? (
            state(progress)
          ) : (
            <dl className="stat-grid">
              <Stat label={t("storiesStarted")} value={entries.length} />
              <Stat
                label={t("storiesFinished")}
                value={entries.filter((p) => p.status === "ended").length}
              />
              <Stat
                label={t("steps")}
                value={entries.reduce((n, p) => n + p.stepCount, 0)}
              />
              <Stat
                label={t("achievements")}
                value={entries.reduce((n, p) => n + p.achievements.length, 0)}
              />
            </dl>
          )}
          {badges.isPending || badges.error ? (
            state(badges)
          ) : (
            <details className="library-badges">
              <summary>
                {t("badges", {
                  count: playEarnedBadgeCount(badges.data?.badges ?? []),
                })}
              </summary>
              <BadgeGrid badges={badges.data?.badges ?? []} />
            </details>
          )}
          <Link to="/profile">{t("viewProfile")}</Link>
        </Panel>
      )}
      {account.apiUrl && (
        <Panel aria-labelledby="network-title">
          <h2 id="network-title">{t("network")}</h2>
          <p>{t("networkBody")}</p>
          {stats.isPending || stats.error
            ? state(stats)
            : stats.data && (
                <dl className="stat-grid">
                  <Stat label={t("players")} value={stats.data.players} />
                  <Stat label={t("runs")} value={stats.data.sessions} />
                  <Stat
                    label={t("completedRuns")}
                    value={stats.data.sessionsFinished}
                  />
                  <Stat label={t("steps")} value={stats.data.stepsTaken} />
                  <Stat
                    label={t("achievements")}
                    value={stats.data.achievementsUnlocked}
                  />
                  <Stat
                    label={t("badgesLabel")}
                    value={stats.data.badgesUnlocked}
                  />
                </dl>
              )}
        </Panel>
      )}
    </div>
  );
}

/*
 * The selected disk's briefing, folded open inside its own tile (`.dossier-brief`): the
 * campaign's file eyebrow, the description, what kind of program it is, the content notice,
 * the one action that loads it, and the permanent link to the same place.
 */
function DossierBrief({
  campaign,
  resumable,
  played,
  online,
}: {
  campaign: BrowserCampaign;
  resumable: boolean;
  /** There is something of this player's to delete. */
  played: boolean;
  online: boolean;
}) {
  const { t } = useTranslation("library");
  const { t: tx } = useTranslation("playerExtras");
  const path = playPath(campaign.campaignId);
  const permalink = new URL(useHref(path), window.location.origin).href;
  return (
    <div className="dossier-brief">
      <p className="eyebrow">
        {tx(`eyebrows.${campaign.campaignId}`, {
          defaultValue: tx("unclassified"),
        })}
      </p>
      <p className="dossier-description">{campaign.description}</p>
      <p className="briefing-meta">
        {t(`kinds.${campaign.kindId}`, { defaultValue: campaign.kindId })}
        {campaign.duration && <> · {campaign.duration}</>}
      </p>
      {campaign.contentNotice && (
        <details className="briefing-notice">
          <summary>{t("contentNotice")}</summary>
          <p>{campaign.contentNotice}</p>
        </details>
      )}
      <div className="briefing-actions">
        {online ? (
          <Link className="cabinet-button primary" to={path}>
            {tx(resumable ? "resumeRun" : "loadSelected")}
            <span className="visually-hidden">: {campaign.title}</span>
          </Link>
        ) : (
          <span className="cabinet-button quiet" aria-disabled="true">
            {t("reconnect")}
          </span>
        )}
      </div>
      {played && online && (
        <DeleteRuns key={campaign.campaignId} campaign={campaign} />
      )}
      <p className="briefing-permalink">
        {tx("permalink")} <Link to={path}>{permalink}</Link>
      </p>
    </div>
  );
}

/** Two presses: the first says what will go, the second removes it. */
function DeleteRuns({ campaign }: { campaign: BrowserCampaign }) {
  const { t } = useTranslation("library");
  const { apiUrl } = useAccount();
  const queries = useQueryClient();
  const [asking, setAsking] = useState(false);
  const remove = useMutation({
    mutationFn: () => deleteStoryProgress(apiUrl, campaign.campaignId),
    onSuccess: () => {
      setAsking(false);
      window.dispatchEvent(
        new CustomEvent(STORY_DELETED, { detail: campaign.campaignId }),
      );
    },
    // Also after a failure: part of the story may already be gone.
    onSettled: () =>
      queries.invalidateQueries({
        predicate: (query) =>
          query.queryKey[0] === "private" &&
          ["progress", "saves", "badges"].includes(String(query.queryKey[4])),
      }),
  });
  if (!asking)
    return (
      <div className="briefing-actions">
        <button
          type="button"
          className="cabinet-button quiet"
          onClick={() => setAsking(true)}
        >
          {t("deleteRuns")}
        </button>
      </div>
    );
  return (
    <div role="group" aria-label={t("deleteRuns")}>
      <p>{t("deleteRunsWarning", { title: campaign.title })}</p>
      {remove.isError && <p role="alert">{t("deleteRunsFailed")}</p>}
      <div className="briefing-actions">
        <button
          type="button"
          className="cabinet-button"
          disabled={remove.isPending}
          onClick={() => remove.mutate()}
        >
          {t(remove.isPending ? "deleteRunsBusy" : "deleteRunsConfirm")}
        </button>
        <button
          type="button"
          className="cabinet-button quiet"
          disabled={remove.isPending}
          onClick={() => setAsking(false)}
        >
          {t("deleteRunsCancel")}
        </button>
      </div>
    </div>
  );
}
