/**
 * Core of the translation package: environment-neutral (browser, backend, CLI), no DOM,
 * no Node, no framework. Everything here is pure or takes its I/O as a parameter.
 */

export type Origin = "authored" | "machine" | "source";

/** What an app asks to have translated. Identity of the text, not of its rendering. */
export interface MessageDescriptor {
  readonly namespace: string;
  readonly key: string;
  readonly sourceLocale: string;
  readonly sourceText: string;
  /** Exact content revision the source text belongs to, when the app has one. */
  readonly sourceRevision?: string;
  /** Where the text appears ("choice label", "dialogue"); same text, different meaning. */
  readonly context?: string;
  readonly format?: "plain" | "template";
}

export interface TranslationResolution {
  readonly text: string;
  /** The locale `text` is actually in -- the source locale while falling back. */
  readonly locale: string;
  readonly origin: Origin;
  /** A generation is in flight for this message and the requested locale. */
  readonly pending: boolean;
}

export interface TranslationEntry {
  readonly text: string;
  readonly origin: Exclude<Origin, "source">;
  /** `textIdentity` of the source text this entry was made from. */
  readonly source: string;
  /**
   * Authored full-phrase alternatives, for text whose visible values inflect the sentence.
   * The first variant whose `when` equals the bindings wins; its text carries no tokens for
   * the variables it fixes.
   */
  readonly variants?: readonly {
    readonly when: Readonly<Record<string, string>>;
    readonly text: string;
  }[];
  /** Local display values for visible variables, e.g. an enum's stored value to a word. */
  readonly values?: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

/** A versioned presentation file next to canonical content; never part of its identity. */
export interface TranslationSidecar {
  readonly formatVersion: 1;
  readonly sourceLocale: string;
  readonly targetLocale: string;
  /** Exact content identity this was made for. */
  readonly content: { readonly id: string; readonly version: string };
  readonly entries: Readonly<Record<string, TranslationEntry>>;
}

// ---------------------------------------------------------------------------
// Locales
// ---------------------------------------------------------------------------

/** `bg_BG`, `BG-bg` -> `bg-BG`. Returns undefined for anything that is not a language tag. */
export function normalizeLocale(tag: string): string | undefined {
  const parts = tag.trim().replace(/_/g, "-").split("-");
  const language = parts[0]?.toLowerCase();
  if (!language || !/^[a-z]{2,3}$/.test(language)) return undefined;
  const rest = parts.slice(1);
  if (rest.some((part) => !/^[A-Za-z0-9]{2,8}$/.test(part))) return undefined;
  return [
    language,
    ...rest.map((part) =>
      part.length === 2
        ? part.toUpperCase()
        : part.length === 4
          ? part[0]!.toUpperCase() + part.slice(1).toLowerCase()
          : part,
    ),
  ].join("-");
}

/** Deliberate regional matching: exact tag, else the bare language, else nothing. */
export function matchLocale(
  requested: string,
  supported: readonly string[],
): string | undefined {
  const wanted = normalizeLocale(requested);
  if (!wanted) return undefined;
  const set = supported
    .map((tag) => normalizeLocale(tag))
    .filter((tag): tag is string => tag !== undefined);
  if (set.includes(wanted)) return wanted;
  const language = wanted.split("-")[0]!;
  return set.includes(language) ? language : undefined;
}

// ---------------------------------------------------------------------------
// Identity
// ---------------------------------------------------------------------------

/** A stable, non-cryptographic fingerprint (cyrb53). Detects staleness, resists nothing. */
export function textIdentity(text: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 =
    Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^
    Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 =
    Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^
    Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0))
    .toString(16)
    .padStart(14, "0");
}

/**
 * The cache identity of one translation: same text in a different role, edition, language
 * pair or translation profile is a different unit.
 */
export function messageIdentity(
  descriptor: MessageDescriptor,
  targetLocale: string,
  profile = "",
): string {
  return [
    descriptor.namespace,
    descriptor.key,
    descriptor.sourceLocale,
    targetLocale,
    descriptor.sourceRevision ?? "",
    textIdentity(descriptor.sourceText),
    descriptor.context ?? "",
    profile,
  ].join("\u241f");
}

// ---------------------------------------------------------------------------
// Placeholders
// ---------------------------------------------------------------------------

const PLACEHOLDER = /\{([a-zA-Z_][a-zA-Z0-9_]*)\}/g;

/** `{name}` tokens in order of appearance, repeats included. */
export function placeholders(text: string): string[] {
  return Array.from(text.matchAll(PLACEHOLDER), (match) => match[1]!);
}

function multiset(names: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
  return counts;
}

export type TokenCheck = { ok: true } | { ok: false; reason: string };

/**
 * A translation may reorder tokens but must keep each exactly as often as the source does.
 * `fixed` names tokens the translation has already resolved into words (a full-phrase
 * variant), which must then be absent.
 */
export function checkPlaceholders(
  source: string,
  translated: string,
  fixed: readonly string[] = [],
): TokenCheck {
  const want = multiset(
    placeholders(source).filter((name) => !fixed.includes(name)),
  );
  const have = multiset(placeholders(translated));
  for (const [name, count] of want) {
    const got = have.get(name) ?? 0;
    if (got === 0) return { ok: false, reason: `missing {${name}}` };
    if (got < count)
      return {
        ok: false,
        reason: `{${name}} appears ${got} times, expected ${count}`,
      };
    if (got > count)
      return {
        ok: false,
        reason: `{${name}} appears ${got} times, expected ${count}`,
      };
  }
  for (const name of have.keys()) {
    if (!want.has(name)) return { ok: false, reason: `unexpected {${name}}` };
  }
  return { ok: true };
}

/** Substitutes `{name}`; returns undefined when any token has no binding (never a raw token). */
export function fillTemplate(
  template: string,
  bindings: Readonly<Record<string, string>>,
): string | undefined {
  let complete = true;
  const text = template.replace(PLACEHOLDER, (_match, name: string) => {
    if (!Object.hasOwn(bindings, name)) {
      complete = false;
      return "";
    }
    return bindings[name]!;
  });
  return complete ? text : undefined;
}

// ---------------------------------------------------------------------------
// Sidecars
// ---------------------------------------------------------------------------

export interface SidecarSource {
  readonly id: string;
  readonly version: string;
  /** The campaign's own source text per key, from the same content the player runs. */
  readonly strings: Readonly<Record<string, string>>;
}

export interface VerifiedSidecar {
  readonly sourceLocale: string;
  readonly targetLocale: string;
  readonly entries: ReadonlyMap<string, TranslationEntry>;
  readonly rejected: readonly { key: string; reason: string }[];
}

/**
 * The running version is the sidecar's own, or that plus build metadata (`+att.<hash>`,
 * `+ext.<hash>`: a composition stamp). A composition adds content but never rewrites a
 * key, and every entry is still checked against its exact source text below.
 */
function sameRevision(sidecarVersion: string, running: string): boolean {
  return (
    running === sidecarVersion ||
    (!sidecarVersion.includes("+") && running.startsWith(`${sidecarVersion}+`))
  );
}

/**
 * Keeps only the entries provably made from the running source: right content id and exact
 * version, same source text identity, tokens intact. Anything else is dropped with a reason
 * and the caller falls back to the source text.
 */
export function verifySidecar(
  sidecar: unknown,
  source: SidecarSource,
  targetLocale: string,
): VerifiedSidecar | undefined {
  if (typeof sidecar !== "object" || sidecar === null) return undefined;
  const file = sidecar as Partial<TranslationSidecar>;
  if (file.formatVersion !== 1) return undefined;
  if (
    file.content?.id !== source.id ||
    !sameRevision(file.content.version, source.version)
  )
    return undefined;
  if (
    normalizeLocale(file.targetLocale ?? "") !== normalizeLocale(targetLocale)
  )
    return undefined;
  if (typeof file.entries !== "object" || file.entries === null)
    return undefined;

  const entries = new Map<string, TranslationEntry>();
  const rejected: { key: string; reason: string }[] = [];
  for (const [key, entry] of Object.entries(file.entries)) {
    const sourceText = Object.hasOwn(source.strings, key)
      ? source.strings[key]
      : undefined;
    const reject = (reason: string) => rejected.push({ key, reason });
    if (sourceText === undefined) {
      reject("no such source key");
      continue;
    }
    if (typeof entry?.text !== "string" || entry.text === "") {
      reject("empty text");
      continue;
    }
    if (entry.source !== textIdentity(sourceText)) {
      reject("source text changed");
      continue;
    }
    const check = checkPlaceholders(sourceText, entry.text);
    if (!check.ok) {
      reject(check.reason);
      continue;
    }
    let variantFailure: string | undefined;
    for (const variant of entry.variants ?? []) {
      const variantCheck = checkPlaceholders(
        sourceText,
        variant.text,
        Object.keys(variant.when),
      );
      if (!variantCheck.ok) variantFailure = variantCheck.reason;
    }
    if (variantFailure) {
      reject(`variant: ${variantFailure}`);
      continue;
    }
    entries.set(key, entry);
  }
  return {
    sourceLocale: file.sourceLocale ?? "en",
    targetLocale: normalizeLocale(targetLocale)!,
    entries,
    rejected,
  };
}

// ---------------------------------------------------------------------------
// Presentation
// ---------------------------------------------------------------------------

export interface PresentedText {
  readonly text: string;
  readonly origin: Origin;
}

/**
 * Renders a template for display in the sidecar's language.
 *
 * `rendered` is the text the source of truth already shows. The presenter proves it can
 * reproduce that exactly from the source template and `bindings` before it trusts the
 * bindings for the translation; otherwise the original rendered text is returned. It never
 * guesses a binding from English output, and never returns a raw token.
 */
export function presentTemplate(
  key: string,
  sourceTemplate: string,
  rendered: string,
  bindings: Readonly<Record<string, string>>,
  sidecar: VerifiedSidecar | undefined,
): PresentedText {
  const fallback: PresentedText = { text: rendered, origin: "source" };
  const entry = sidecar?.entries.get(key);
  if (!entry) return fallback;
  if (fillTemplate(sourceTemplate, bindings) !== rendered) return fallback;

  const variant = entry.variants?.find((candidate) =>
    Object.entries(candidate.when).every(
      ([name, value]) => bindings[name] === value,
    ),
  );
  let text: string | undefined;
  if (variant) {
    text = fillTemplate(variant.text, bindings);
  } else {
    const shown: Record<string, string> = { ...bindings };
    for (const [name, map] of Object.entries(entry.values ?? {})) {
      const stored = bindings[name];
      if (stored !== undefined && Object.hasOwn(map, stored))
        shown[name] = map[stored]!;
    }
    text = fillTemplate(entry.text, shown);
  }
  return text === undefined ? fallback : { text, origin: entry.origin };
}

// ---------------------------------------------------------------------------
// Runtime client
// ---------------------------------------------------------------------------

export interface TranslateRequest {
  readonly targetLocale: string;
  readonly messages: readonly MessageDescriptor[];
}

export interface TranslateResponseItem {
  readonly text: string;
  readonly origin: "authored" | "machine";
}

/** How an app reaches its translations: an in-process service, an HTTP call, anything. */
export type TranslateTransport = (
  request: TranslateRequest,
) => Promise<ReadonlyMap<string, TranslateResponseItem>>;

export interface AuthoredSource {
  /** Reviewed or authored target text, if the app already has it. */
  lookup(
    descriptor: MessageDescriptor,
    targetLocale: string,
  ): string | undefined;
}

export interface TranslationClientOptions {
  readonly authored?: AuthoredSource;
  /** Omit to leave runtime translation off: only authored text is ever used. */
  readonly transport?: TranslateTransport;
  /** Messages within this window are sent as one request. Default 25 ms. */
  readonly batchMs?: number;
  readonly maxBatch?: number;
  /** Applies only to messages the app marks eligible; return false to keep a message local. */
  readonly eligible?: (descriptor: MessageDescriptor) => boolean;
  readonly validate?: (
    descriptor: MessageDescriptor,
    text: string,
  ) => TokenCheck;
}

type Listener = () => void;

/**
 * Resolution order: authored, then a validated generated value for the same source and
 * context, then the source text. A miss schedules generation when the app enabled it, and
 * failure never blanks the UI: the source text stays and the failure is remembered briefly.
 */
export class TranslationClient {
  private readonly generated = new Map<string, TranslateResponseItem>();
  private readonly inflight = new Set<string>();
  private readonly failedAt = new Map<string, number>();
  private queue = new Map<
    string,
    { descriptor: MessageDescriptor; targetLocale: string }
  >();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly listeners = new Set<Listener>();
  private version = 0;
  /** Requests sent; exposed so callers and tests can see that a burst shared work. */
  requests = 0;

  private readonly options: TranslationClientOptions;

  constructor(options: TranslationClientOptions = {}) {
    this.options = options;
  }

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** Changes whenever any resolution may have changed; a `useSyncExternalStore` snapshot. */
  getVersion = (): number => this.version;

  resolve(
    descriptor: MessageDescriptor,
    targetLocale: string,
    profile = "",
  ): TranslationResolution {
    const target = normalizeLocale(targetLocale) ?? targetLocale;
    const source: TranslationResolution = {
      text: descriptor.sourceText,
      locale: descriptor.sourceLocale,
      origin: "source",
      pending: false,
    };
    if (target === normalizeLocale(descriptor.sourceLocale)) return source;

    const authored = this.options.authored?.lookup(descriptor, target);
    if (authored !== undefined)
      return {
        text: authored,
        locale: target,
        origin: "authored",
        pending: false,
      };

    const id = messageIdentity(descriptor, target, profile);
    const hit = this.generated.get(id);
    if (hit)
      return {
        text: hit.text,
        locale: target,
        origin: hit.origin,
        pending: false,
      };

    if (
      !this.options.transport ||
      this.options.eligible?.(descriptor) === false
    )
      return source;
    const failed = this.failedAt.get(id);
    if (failed !== undefined && Date.now() - failed < 30_000) return source;
    if (!this.inflight.has(id) && !this.queue.has(id))
      this.enqueue(id, descriptor, target);
    return { ...source, pending: true };
  }

  private enqueue(
    id: string,
    descriptor: MessageDescriptor,
    targetLocale: string,
  ): void {
    this.queue.set(id, { descriptor, targetLocale });
    this.timer ??= setTimeout(
      () => void this.flush(),
      this.options.batchMs ?? 25,
    );
  }

  private async flush(): Promise<void> {
    this.timer = undefined;
    const queued = this.queue;
    this.queue = new Map();
    const byLocale = new Map<string, [string, MessageDescriptor][]>();
    for (const [id, item] of queued) {
      this.inflight.add(id);
      const list = byLocale.get(item.targetLocale) ?? [];
      list.push([id, item.descriptor]);
      byLocale.set(item.targetLocale, list);
    }
    const max = this.options.maxBatch ?? 100;
    await Promise.all(
      [...byLocale].flatMap(([targetLocale, items]) => {
        const chunks: [string, MessageDescriptor][][] = [];
        for (let i = 0; i < items.length; i += max)
          chunks.push(items.slice(i, i + max));
        return chunks.map((chunk) => this.send(targetLocale, chunk));
      }),
    );
  }

  private async send(
    targetLocale: string,
    items: [string, MessageDescriptor][],
  ): Promise<void> {
    this.requests++;
    try {
      const response = await this.options.transport!({
        targetLocale,
        messages: items.map(([, d]) => d),
      });
      for (const [id, descriptor] of items) {
        const item =
          response.get(messageIdentity(descriptor, targetLocale)) ??
          response.get(id);
        const verdict = item
          ? (this.options.validate?.(descriptor, item.text) ??
            (descriptor.format === "template"
              ? checkPlaceholders(descriptor.sourceText, item.text)
              : { ok: true as const }))
          : ({ ok: false, reason: "not returned" } as const);
        if (item && verdict.ok) this.generated.set(id, item);
        else this.failedAt.set(id, Date.now());
      }
    } catch {
      for (const [id] of items) this.failedAt.set(id, Date.now());
    } finally {
      for (const [id] of items) this.inflight.delete(id);
      this.version++;
      for (const listener of this.listeners) listener();
    }
  }
}
