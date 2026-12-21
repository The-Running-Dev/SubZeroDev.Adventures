/**
 * Server side: resolves eligible messages against the app's own registered content, applies
 * its policy, shares work, enforces limits and stores validated output. Provider credentials
 * stay here. Environment-neutral apart from what the injected provider and store need.
 */

import {
  checkPlaceholders,
  messageIdentity,
  normalizeLocale,
  type MessageDescriptor,
  type TranslateRequest,
  type TranslateResponseItem,
  type TranslateTransport,
} from "../core/index.ts";

/** A provider turns many source texts into target texts; it knows nothing about policy. */
export interface TranslationProvider {
  readonly id: string;
  /** Bumped when output may change (model, glossary); part of the cache identity. */
  readonly profile: string;
  readonly limits: {
    readonly maxItems: number;
    readonly maxCharacters: number;
  };
  translate(request: {
    readonly sourceLocale: string;
    readonly targetLocale: string;
    readonly texts: readonly string[];
  }): Promise<readonly string[]>;
}

export interface TranslationStore {
  get(
    identity: string,
  ):
    | TranslateResponseItem
    | undefined
    | Promise<TranslateResponseItem | undefined>;
  set(identity: string, item: TranslateResponseItem): void | Promise<void>;
}

export function createMemoryStore(): TranslationStore & {
  readonly size: number;
} {
  const items = new Map<string, TranslateResponseItem>();
  return {
    get: (identity) => items.get(identity),
    set: (identity, item) => void items.set(identity, item),
    get size() {
      return items.size;
    },
  };
}

/** Reversible and obviously not Bulgarian: tests can assert exactly what was "translated". */
export function createDeterministicProvider(
  options: {
    id?: string;
    wrap?: (text: string, targetLocale: string) => string;
  } = {},
): TranslationProvider & { calls: number; characters: number } {
  const wrap = options.wrap ?? ((text, locale) => `[${locale}] ${text}`);
  const provider = {
    id: options.id ?? "deterministic",
    profile: "1",
    limits: { maxItems: 128, maxCharacters: 30_000 },
    calls: 0,
    characters: 0,
    async translate(request: {
      targetLocale: string;
      texts: readonly string[];
    }) {
      provider.calls++;
      provider.characters += request.texts.reduce(
        (sum, text) => sum + text.length,
        0,
      );
      return request.texts.map((text) => wrap(text, request.targetLocale));
    },
  };
  return provider;
}

export interface ServiceOptions {
  readonly provider: TranslationProvider;
  readonly store: TranslationStore;
  /**
   * The trust boundary. Returns the text this app has registered and approved for the
   * descriptor's key and revision, or undefined. The client's own `sourceText` is only used
   * if it equals that.
   */
  readonly resolveSource: (descriptor: MessageDescriptor) => string | undefined;
  /** Authorization and provider-eligibility; runs before any cache read. */
  readonly allow?: (
    descriptor: MessageDescriptor,
    targetLocale: string,
  ) => boolean;
  readonly supportedLocales: readonly string[];
  /** Daily provider characters; 0 or unset means no generation budget check. */
  readonly dailyCharacters?: number;
  readonly now?: () => number;
  readonly onEvent?: (event: ServiceEvent) => void;
}

/** Counts and timings only; never text. */
export type ServiceEvent =
  | { type: "request"; messages: number; locale: string }
  | { type: "cache_hit"; count: number }
  | { type: "provider_call"; items: number; characters: number; ms: number }
  | {
      type: "rejected";
      count: number;
      reason:
        "ineligible" | "unknown_source" | "tokens" | "budget" | "provider";
    };

export function createTranslationService(
  options: ServiceOptions,
): TranslateTransport {
  const inflight = new Map<
    string,
    Promise<TranslateResponseItem | undefined>
  >();
  const now = options.now ?? Date.now;
  let day = Math.floor(now() / 86_400_000);
  let used = 0;
  const emit = options.onEvent ?? (() => {});

  async function generate(
    targets: {
      identity: string;
      descriptor: MessageDescriptor;
      source: string;
    }[],
    targetLocale: string,
  ): Promise<void> {
    const { provider } = options;
    const batches: (typeof targets)[] = [];
    let current: typeof targets = [];
    let size = 0;
    for (const target of targets) {
      const length = target.source.length;
      if (
        current.length > 0 &&
        (current.length >= provider.limits.maxItems ||
          size + length > provider.limits.maxCharacters)
      ) {
        batches.push(current);
        current = [];
        size = 0;
      }
      current.push(target);
      size += length;
    }
    if (current.length > 0) batches.push(current);

    await Promise.all(
      batches.map(async (batch) => {
        const characters = batch.reduce(
          (sum, item) => sum + item.source.length,
          0,
        );
        const today = Math.floor(now() / 86_400_000);
        if (today !== day) {
          day = today;
          used = 0;
        }
        if (
          options.dailyCharacters &&
          used + characters > options.dailyCharacters
        ) {
          emit({ type: "rejected", count: batch.length, reason: "budget" });
          return;
        }
        used += characters;
        const started = now();
        try {
          const out = await provider.translate({
            sourceLocale: batch[0]!.descriptor.sourceLocale,
            targetLocale,
            texts: batch.map((item) => item.source),
          });
          emit({
            type: "provider_call",
            items: batch.length,
            characters,
            ms: now() - started,
          });
          if (out.length !== batch.length)
            throw new Error("provider returned the wrong number of items");
          for (const [index, item] of batch.entries()) {
            const text = out[index]!;
            const verdict = checkPlaceholders(item.source, text);
            if (!verdict.ok || text.trim() === "") {
              emit({ type: "rejected", count: 1, reason: "tokens" });
              continue;
            }
            await options.store.set(item.identity, { text, origin: "machine" });
          }
        } catch {
          emit({ type: "rejected", count: batch.length, reason: "provider" });
        }
      }),
    );
  }

  return async (request: TranslateRequest) => {
    const targetLocale = normalizeLocale(request.targetLocale);
    const result = new Map<string, TranslateResponseItem>();
    if (
      !targetLocale ||
      !options.supportedLocales.map(normalizeLocale).includes(targetLocale)
    )
      return result;
    emit({
      type: "request",
      messages: request.messages.length,
      locale: targetLocale,
    });

    const missing: {
      identity: string;
      descriptor: MessageDescriptor;
      source: string;
    }[] = [];
    const pending: Promise<void>[] = [];
    let hits = 0;
    let ineligible = 0;
    let unknown = 0;

    for (const descriptor of request.messages) {
      if (options.allow && !options.allow(descriptor, targetLocale)) {
        ineligible++;
        continue;
      }
      const registered = options.resolveSource(descriptor);
      if (registered === undefined || registered !== descriptor.sourceText) {
        unknown++;
        continue;
      }
      const identity = messageIdentity(
        descriptor,
        targetLocale,
        `${options.provider.id}:${options.provider.profile}`,
      );
      const clientKey = messageIdentity(descriptor, targetLocale);
      const cached = await options.store.get(identity);
      if (cached) {
        hits++;
        result.set(clientKey, cached);
        continue;
      }
      const shared = inflight.get(identity);
      if (shared) {
        pending.push(
          shared.then((item) => void (item && result.set(clientKey, item))),
        );
        continue;
      }
      missing.push({ identity, descriptor, source: registered });
    }
    if (hits) emit({ type: "cache_hit", count: hits });
    if (ineligible)
      emit({ type: "rejected", count: ineligible, reason: "ineligible" });
    if (unknown)
      emit({ type: "rejected", count: unknown, reason: "unknown_source" });

    if (missing.length > 0) {
      const run = generate(missing, targetLocale);
      for (const item of missing) {
        const settled = run.then(async () => options.store.get(item.identity));
        inflight.set(item.identity, settled);
        void settled.finally(() => inflight.delete(item.identity));
        pending.push(
          settled.then((stored) => {
            if (stored)
              result.set(
                messageIdentity(item.descriptor, targetLocale),
                stored,
              );
          }),
        );
      }
    }
    await Promise.all(pending);
    return result;
  };
}
