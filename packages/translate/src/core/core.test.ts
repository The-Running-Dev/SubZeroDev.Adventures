import { describe, expect, it } from "vitest";
import {
  TranslationClient,
  checkPlaceholders,
  matchLocale,
  normalizeLocale,
  presentTemplate,
  textIdentity,
  verifySidecar,
  type MessageDescriptor,
  type TranslationEntry,
} from "./index.ts";

const message = (text: string, key = "k"): MessageDescriptor => ({
  namespace: "ns",
  key,
  sourceLocale: "en",
  sourceText: text,
});

describe("locales", () => {
  it("normalizes and matches regional variants deliberately", () => {
    expect(normalizeLocale("bg_bg")).toBe("bg-BG");
    expect(normalizeLocale("not a tag")).toBeUndefined();
    expect(matchLocale("bg-BG", ["en", "bg"])).toBe("bg");
    expect(matchLocale("de", ["en", "bg"])).toBeUndefined();
  });
});

describe("placeholders", () => {
  it("allows reordering, rejects deleted, added and duplicated tokens", () => {
    expect(checkPlaceholders("{a} then {b}", "{b} после {a}").ok).toBe(true);
    expect(checkPlaceholders("{a} then {b}", "{a}").ok).toBe(false);
    expect(checkPlaceholders("{a}", "{a} {b}").ok).toBe(false);
    expect(checkPlaceholders("{a}", "{a} {a}").ok).toBe(false);
    expect(checkPlaceholders("{a} {a}", "{a}").ok).toBe(false);
  });
});

const sourceStrings = {
  "c.scene": "You said this sounds {first_take}.",
  "c.plain": "Hello.",
};
const entry = (
  key: keyof typeof sourceStrings,
  rest: Partial<TranslationEntry> & { text: string },
): TranslationEntry => ({
  origin: "authored",
  source: textIdentity(sourceStrings[key]),
  ...rest,
});
const verified = (entries: Record<string, TranslationEntry>) =>
  verifySidecar(
    {
      formatVersion: 1,
      sourceLocale: "en",
      targetLocale: "bg",
      content: { id: "c", version: "1" },
      entries,
    },
    { id: "c", version: "1", strings: sourceStrings },
    "bg",
  )!;

describe("sidecar verification", () => {
  it("rejects another revision, stale source, unknown keys and bad tokens", () => {
    const file = (
      version: string,
      entries: Record<string, TranslationEntry>,
    ) => ({
      formatVersion: 1,
      sourceLocale: "en",
      targetLocale: "bg",
      content: { id: "c", version },
      entries,
    });
    const source = { id: "c", version: "1", strings: sourceStrings };
    expect(verifySidecar(file("2", {}), source, "bg")).toBeUndefined();
    const v = verified({
      "c.plain": { ...entry("c.plain", { text: "Здравей." }), source: "stale" },
      "c.scene": entry("c.scene", { text: "Звучи {nope}." }),
      "c.gone": entry("c.plain", { text: "x" }),
    });
    expect(v.entries.size).toBe(0);
    expect(v.rejected.map((r) => r.key).sort()).toEqual([
      "c.gone",
      "c.plain",
      "c.scene",
    ]);
  });
});

describe("presentTemplate", () => {
  const template = sourceStrings["c.scene"];
  const sidecar = verified({
    "c.scene": entry("c.scene", {
      text: "Звучи {first_take}.",
      values: { first_take: { powerful: "мощно" } },
      variants: [
        { when: { first_take: "complicated" }, text: "Звучи сложно." },
      ],
    }),
  });

  it("uses values, and an authored full phrase when one matches", () => {
    expect(
      presentTemplate(
        "c.scene",
        template,
        "You said this sounds powerful.",
        { first_take: "powerful" },
        sidecar,
      ).text,
    ).toBe("Звучи мощно.");
    expect(
      presentTemplate(
        "c.scene",
        template,
        "You said this sounds complicated.",
        { first_take: "complicated" },
        sidecar,
      ).text,
    ).toBe("Звучи сложно.");
  });

  it("falls back to the rendered source when a binding cannot be proven", () => {
    // The engine rendered a scoped variable; the presenter has no unscoped binding for it.
    const shown = presentTemplate(
      "c.scene",
      template,
      "You said this sounds powerful.",
      {},
      sidecar,
    );
    expect(shown).toEqual({
      text: "You said this sounds powerful.",
      origin: "source",
    });
    // Bindings that do not reproduce the rendered text are not trusted either.
    expect(
      presentTemplate(
        "c.scene",
        template,
        "You said this sounds powerful.",
        { first_take: "complicated" },
        sidecar,
      ).origin,
    ).toBe("source");
  });

  it("never returns a raw token when the translation needs a missing value", () => {
    const loose = verified({
      "c.scene": entry("c.scene", { text: "Звучи {first_take}." }),
    });
    const shown = presentTemplate(
      "c.scene",
      template,
      "You said this sounds powerful.",
      { first_take: "powerful" },
      loose,
    );
    expect(shown.text).toBe("Звучи powerful.");
    expect(shown.text).not.toMatch(/[{}]/);
  });
});

describe("TranslationClient", () => {
  it("resolves authored first, then generated, then source; batches a burst into one request", async () => {
    let calls = 0;
    const client = new TranslationClient({
      authored: { lookup: (d) => (d.key === "a" ? "авторски" : undefined) },
      transport: async (request) => {
        calls++;
        return new Map(
          request.messages.map((m) => [
            `${m.namespace}\u241f${m.key}\u241f${m.sourceLocale}\u241f${request.targetLocale}\u241f\u241f${textIdentity(m.sourceText)}\u241f\u241f`,
            { text: `bg:${m.sourceText}`, origin: "machine" as const },
          ]),
        );
      },
      batchMs: 1,
    });
    expect(client.resolve(message("A", "a"), "bg").text).toBe("авторски");
    const first = client.resolve(message("B", "b"), "bg");
    client.resolve(message("C", "c"), "bg");
    client.resolve(message("B", "b"), "bg");
    expect(first).toMatchObject({ text: "B", locale: "en", pending: true });
    await new Promise((r) => setTimeout(r, 20));
    expect(calls).toBe(1);
    expect(client.resolve(message("B", "b"), "bg")).toMatchObject({
      text: "bg:B",
      locale: "bg",
      origin: "machine",
      pending: false,
    });
  });

  it("keeps the source when the transport fails and does not retry at once", async () => {
    let calls = 0;
    const client = new TranslationClient({
      transport: async () => {
        calls++;
        throw new Error("down");
      },
      batchMs: 1,
    });
    client.resolve(message("B"), "bg");
    await new Promise((r) => setTimeout(r, 20));
    expect(client.resolve(message("B"), "bg")).toMatchObject({
      text: "B",
      pending: false,
    });
    expect(calls).toBe(1);
  });

  it("never calls a transport when runtime translation is off", () => {
    const client = new TranslationClient({});
    expect(client.resolve(message("B"), "bg")).toMatchObject({
      text: "B",
      pending: false,
    });
    expect(client.requests).toBe(0);
  });

  it("rejects generated text that breaks its tokens", async () => {
    const client = new TranslationClient({
      transport: async (request) =>
        new Map(
          request.messages.map((m) => [
            `${m.namespace}\u241f${m.key}\u241f${m.sourceLocale}\u241f${request.targetLocale}\u241f\u241f${textIdentity(m.sourceText)}\u241f\u241f`,
            { text: "без токен", origin: "machine" as const },
          ]),
        ),
      batchMs: 1,
    });
    const d = { ...message("Hi {name}"), format: "template" as const };
    client.resolve(d, "bg");
    await new Promise((r) => setTimeout(r, 20));
    expect(client.resolve(d, "bg").text).toBe("Hi {name}");
  });
});
