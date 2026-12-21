import { useEffect, useMemo, useState } from "react";
import {
  presentTemplate,
  verifySidecar,
  type Origin,
  type VerifiedSidecar,
} from "@subzerodev/translate/core";
import type { PlayAction, PlayState } from "./browser-client";

/**
 * Presentation-only translation for the online play view. Nothing here reaches the engine,
 * the session store or a submission: ids, availability and the serialized game are the same
 * whichever language is shown.
 */

export interface PresentedState {
  readonly text: string;
  readonly origin: Origin;
  readonly actions: readonly PlayAction[];
}

/** The visible variables of the current frame, which is all a template may bind to. */
function visibleBindings(state: PlayState): Record<string, string> {
  const stats = (
    state.view.kindView as { stats?: { var: string; value: unknown }[] }
  ).stats;
  const bindings: Record<string, string> = {};
  for (const stat of stats ?? []) bindings[stat.var] = String(stat.value);
  return bindings;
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
  const { textKey, text } = state.scene.body;
  if (!sidecar) return { text, origin: "source", actions: state.actions };

  const template = Object.hasOwn(state.strings, textKey)
    ? state.strings[textKey]
    : undefined;
  const scene =
    template === undefined
      ? { text, origin: "source" as const }
      : presentTemplate(
          textKey,
          template,
          text,
          visibleBindings(state),
          sidecar,
        );

  const label = (key: string | undefined, current: string): string => {
    if (key === undefined) return current;
    const entry = sidecar.entries.get(key);
    return entry && !entry.variants ? entry.text : current;
  };
  return {
    text: scene.text,
    origin: scene.origin,
    actions: state.actions.map((action) => ({
      ...action,
      label: label(action.labelKey, action.label),
      ...(action.reason === undefined
        ? {}
        : { reason: label(action.reasonKey, action.reason) }),
    })),
  };
}

const loaded = new Map<string, Promise<unknown>>();

/** Drops fetched sidecar files; for tests that need a cold start. */
export function clearSidecarCache(): void {
  loaded.clear();
}

/** One fetch per campaign file and language; a missing or malformed file is just "no sidecar". */
function loadSidecarFile(campaignId: string, locale: string): Promise<unknown> {
  const url = `${import.meta.env.BASE_URL}translations/${encodeURIComponent(campaignId)}.${locale}.json`;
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
    void loadSidecarFile(campaignId, locale).then((file) => {
      if (!current) return;
      setResult({
        key,
        sidecar: verifySidecar(
          file,
          { id: campaignId, version, strings },
          locale,
        ),
      });
    });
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
