import { useEffect, useMemo, useState } from "react";
import {
  presentTemplate,
  type PresentedText,
  type SidecarSource,
  verifySidecar,
  type Origin,
  type VerifiedSidecar,
} from "@subzerodev/translate/core";
import type { PlayAction, PlayState } from "./browser-client";
import type { BrowserCampaign, BrowserDemo } from "./composition";

/**
 * Presentation-only translation for the online play view. Nothing here reaches the engine,
 * the session store or a submission: ids, availability and the serialized game are the same
 * whichever language is shown.
 */

export interface PresentedState {
  readonly text: string;
  readonly origin: Origin;
  readonly actions: readonly PlayAction[];
  /** The session's string table with plain translated entries (stat labels, ...) laid over it. */
  readonly strings: PlayState["strings"];
  readonly sidecar: VerifiedSidecar | undefined;
}

/**
 * Everything needed to present a past scene later in another language: the raw key, the
 * text the engine rendered, and the bindings of that frame. History keeps these instead of
 * resolved wording, so it follows the language switch like the live scene does.
 */
export interface SceneSnapshot {
  readonly textKey: string;
  readonly text: string;
  readonly bindings: Readonly<Record<string, string>>;
}

export function snapshotOf(state: PlayState): SceneSnapshot {
  return {
    textKey: state.scene.body.textKey,
    text: state.scene.body.text,
    bindings: visibleBindings(state),
  };
}

export function presentSnapshot(
  snapshot: SceneSnapshot,
  strings: PlayState["strings"],
  sidecar: VerifiedSidecar | undefined,
): PresentedText {
  const template = Object.hasOwn(strings, snapshot.textKey)
    ? strings[snapshot.textKey]
    : undefined;
  return template === undefined
    ? { text: snapshot.text, origin: "source" }
    : presentTemplate(
        snapshot.textKey,
        template,
        snapshot.text,
        snapshot.bindings,
        sidecar,
      );
}

/** A plain label (no tokens, no phrase variants) from the sidecar, else what was resolved. */
export function presentLabel(
  key: string | undefined,
  current: string,
  sidecar: VerifiedSidecar | undefined,
): string {
  if (key === undefined) return current;
  const entry = sidecar?.entries.get(key);
  return entry && !entry.variants ? entry.text : current;
}

/**
 * The values the engine substituted into the current scene's template, keyed by the placeholder
 * as written (scope removed), which is all a translated template may bind to. The engine reports
 * them (0.19.6), so a variable of an attached side quest binds the same as a base one.
 */
function visibleBindings(state: PlayState): Record<string, string> {
  return state.scene.body.bindings ?? {};
}

/**
 * The whole current scene together: prose from the raw scene key and its translated
 * template, choices and unavailable reasons from the same sidecar. Anything the sidecar
 * cannot prove it covers keeps the text the engine rendered.
 */
export function presentState(
  state: PlayState,
  sidecar: VerifiedSidecar | undefined,
): PresentedState {
  const { text } = state.scene.body;
  if (!sidecar) {
    return {
      text,
      origin: "source",
      actions: state.actions,
      strings: state.strings,
      sidecar,
    };
  }
  const scene = presentSnapshot(snapshotOf(state), state.strings, sidecar);
  const strings = { ...state.strings };
  for (const [key, entry] of sidecar.entries) {
    if (!entry.variants && !/\{[a-zA-Z_]/.test(entry.text)) {
      strings[key] = entry.text;
    }
  }
  return {
    text: scene.text,
    origin: scene.origin,
    strings,
    sidecar,
    actions: state.actions.map((action) => ({
      ...action,
      label: presentLabel(action.labelKey, action.label, sidecar),
      ...(action.reason === undefined
        ? {}
        : { reason: presentLabel(action.reasonKey, action.reason, sidecar) }),
    })),
  };
}

/**
 * The feed that publishes the campaigns publishes their translations too, so a translation
 * ships with the English it was made from.
 */
const CONTENT_FEED_URL =
  "https://the-running-dev.github.io/SubZeroDev.Adventures.Content/";

const loaded = new Map<string, Promise<unknown>>();

/** Drops fetched sidecar files; for tests that need a cold start. */
export function clearSidecarCache(): void {
  loaded.clear();
}

/** One fetch per URL; a missing or malformed file is just "no sidecar". */
function loadSidecarFile(url: string): Promise<unknown> {
  let pending = loaded.get(url);
  if (!pending) {
    pending = fetch(url)
      .then((response) => (response.ok ? response.json() : undefined))
      .catch(() => undefined);
    loaded.set(url, pending);
  }
  return pending;
}

/**
 * A campaign's verified translation from this site's own copy and the feed's, entry by
 * entry with the feed winning. The site's copy still covers what the feed has not
 * translated, and offline play, where the feed is out of reach.
 */
async function loadSidecar(
  source: SidecarSource,
  locale: string,
): Promise<VerifiedSidecar | undefined> {
  const path = `translations/${encodeURIComponent(source.id)}.${locale}.json`;
  const files = await Promise.all(
    [import.meta.env.BASE_URL, CONTENT_FEED_URL].map((base) =>
      loadSidecarFile(`${base}${path}`),
    ),
  );
  const [own, feed] = files.map((file) => verifySidecar(file, source, locale));
  if (!own || !feed) return feed ?? own;
  return {
    ...feed,
    entries: new Map([...own.entries, ...feed.entries]),
    rejected: [...own.rejected, ...feed.rejected],
  };
}

/**
 * The verified sidecar for the active run, or undefined while loading, for the source
 * language, or when none matches. A response that arrives after the language, campaign or
 * revision changed is ignored. Play never waits on it.
 */
export function useSidecar(
  state: PlayState | undefined,
  campaignId: string | undefined,
  version: string | undefined,
  locale: string,
): VerifiedSidecar | undefined {
  const [result, setResult] = useState<{
    key: string;
    sidecar: VerifiedSidecar | undefined;
  }>();
  const strings = state?.strings;
  const sessionId = state?.sessionId;
  const key = `${campaignId}|${version}|${locale}|${sessionId}`;

  useEffect(() => {
    if (!campaignId || !version || !strings || locale === "en") return;
    let current = true;
    void loadSidecar({ id: campaignId, version, strings }, locale).then(
      (sidecar) => {
        if (current) setResult({ key, sidecar });
      },
    );
    return () => {
      current = false;
    };
  }, [campaignId, version, locale, strings, key]);

  return result?.key === key ? result.sidecar : undefined;
}

export function usePresentedState(
  state: PlayState | undefined,
  campaignId: string | undefined,
  version: string | undefined,
  locale: string,
): PresentedState | undefined {
  const sidecar = useSidecar(state, campaignId, version, locale);
  return useMemo(
    () => (state ? presentState(state, sidecar) : undefined),
    [state, sidecar],
  );
}

// ---------------------------------------------------------------------------
// Library: the catalog block (title, description, duration, content notice)
// ---------------------------------------------------------------------------

const CATALOG_FIELDS = [
  "title",
  "description",
  "duration",
  "contentNotice",
] as const;

/** The source text of each catalog field, under the keys a sidecar uses for it. */
function catalogSource(campaign: BrowserCampaign): Record<string, string> {
  return Object.fromEntries(
    CATALOG_FIELDS.map((field) => [`$catalog.${field}`, campaign[field]]),
  );
}

/** Field by field: a field with no verified entry keeps its English text. */
export function localizeCampaign<T extends BrowserCampaign>(
  campaign: T,
  sidecar: VerifiedSidecar | undefined,
): T {
  if (!sidecar) return campaign;
  const out: Record<string, unknown> = { ...(campaign as BrowserCampaign) };
  for (const field of CATALOG_FIELDS) {
    const entry = sidecar.entries.get(`$catalog.${field}`);
    if (entry && !entry.variants) out[field] = entry.text;
  }
  return out as unknown as T;
}

/**
 * A list of catalog entries shown in the chosen language, whatever fetched it (the browser
 * demo or the API). Ids, versions and every other field are the originals. Entries show
 * English until their sidecar has loaded and verified.
 */
export function useLocalizedCatalog<T extends BrowserCampaign>(
  campaigns: readonly T[] | undefined,
  locale: string,
): readonly T[] | undefined {
  const [loaded, setLoaded] = useState<{
    campaigns: readonly T[];
    locale: string;
    sidecars: ReadonlyMap<string, VerifiedSidecar | undefined>;
  }>();

  useEffect(() => {
    if (!campaigns || locale === "en") return;
    let current = true;
    void Promise.all(
      campaigns.map(async (campaign) => {
        const sidecar = await loadSidecar(
          {
            id: campaign.campaignId,
            version: campaign.version,
            strings: catalogSource(campaign),
          },
          locale,
        );
        return [campaign.campaignId, sidecar] as const;
      }),
    ).then((pairs) => {
      if (current) setLoaded({ campaigns, locale, sidecars: new Map(pairs) });
    });
    return () => {
      current = false;
    };
  }, [campaigns, locale]);

  return useMemo(() => {
    if (!campaigns || locale === "en") return campaigns;
    if (loaded?.campaigns !== campaigns || loaded.locale !== locale)
      return campaigns;
    return campaigns.map((campaign) =>
      localizeCampaign(campaign, loaded.sidecars.get(campaign.campaignId)),
    );
  }, [campaigns, locale, loaded]);
}

/**
 * The demo with its catalog shown in the chosen language. Ids, versions, kinds and every
 * other field are the originals, so selection, links and saves are unaffected.
 */
export function useLocalizedDemo(
  demo: BrowserDemo | undefined,
  locale: string,
): BrowserDemo | undefined {
  const catalog = useLocalizedCatalog(demo?.catalog, locale);
  return useMemo(() => {
    if (!demo || !catalog || catalog === demo.catalog) return demo;
    const byId = new Map(catalog.map((c) => [c.campaignId, c]));
    return {
      ...demo,
      catalog,
      findCampaign: (id: string) => {
        const found = demo.findCampaign(id);
        return found && (byId.get(id) ?? found);
      },
    };
  }, [demo, catalog]);
}
