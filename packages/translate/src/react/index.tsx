/**
 * React adapter: a provider, a hook per message and one for batches. Knows nothing about
 * any app's types. The requested locale and the locale actually shown are separate.
 */

import {
  createContext,
  createElement,
  useContext,
  useMemo,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import {
  TranslationClient,
  type AuthoredSource,
  type MessageDescriptor,
  type TranslationResolution,
} from "../core/index.ts";

interface Context {
  readonly client: TranslationClient;
  readonly locale: string;
}

const TranslationContext = createContext<Context | undefined>(undefined);

export function TranslationProvider({
  client,
  locale,
  children,
}: {
  client: TranslationClient;
  /** The locale the user asked for. */
  locale: string;
  children?: ReactNode;
}) {
  const value = useMemo(() => ({ client, locale }), [client, locale]);
  return createElement(TranslationContext.Provider, { value }, children);
}

function useContextOrThrow(): Context {
  const value = useContext(TranslationContext);
  if (!value) throw new Error("useMessage needs a <TranslationProvider>");
  return value;
}

/** Re-renders when any generation settles. */
function useClientVersion(client: TranslationClient): number {
  return useSyncExternalStore(
    client.subscribe,
    client.getVersion,
    client.getVersion,
  );
}

/** Resolves one message; schedules generation on a miss when the client has a transport. */
export function useMessage(
  descriptor: MessageDescriptor,
): TranslationResolution {
  const { client, locale } = useContextOrThrow();
  const version = useClientVersion(client);
  // `version` is part of the snapshot: a settled generation must produce a new resolution.
  return useMemo(
    () => client.resolve(descriptor, locale),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      client,
      locale,
      version,
      descriptor.namespace,
      descriptor.key,
      descriptor.sourceText,
      descriptor.sourceRevision,
      descriptor.context,
    ],
  );
}

/** Resolves a list; all misses in one render join the same batch. */
export function useMessages(
  descriptors: readonly MessageDescriptor[],
): TranslationResolution[] {
  const { client, locale } = useContextOrThrow();
  const version = useClientVersion(client);
  return useMemo(
    () => descriptors.map((descriptor) => client.resolve(descriptor, locale)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [client, locale, version, descriptors],
  );
}

/** Which locale is being shown right now (the requested one only once its text arrived). */
export function useRequestedLocale(): string {
  return useContextOrThrow().locale;
}

/**
 * Authored lookup over an i18next-shaped instance, structurally typed so the package does
 * not depend on i18next. A message counts as authored only when the target language really
 * has the key: i18next's fallback to the source language is not a translation.
 */
export interface I18nextLike {
  exists(
    key: string,
    options: { lng: string; ns: string; fallbackLng: false },
  ): boolean;
  getFixedT(lng: string, ns: string): (key: string) => string;
}

export function i18nextAuthored(i18n: I18nextLike): AuthoredSource {
  return {
    lookup(descriptor, targetLocale) {
      const lng = targetLocale.split("-")[0]!;
      if (
        !i18n.exists(descriptor.key, {
          lng,
          ns: descriptor.namespace,
          fallbackLng: false,
        })
      ) {
        return undefined;
      }
      return i18n.getFixedT(lng, descriptor.namespace)(descriptor.key);
    },
  };
}
