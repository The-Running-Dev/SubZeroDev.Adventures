import { describe, expect, it } from "vitest";
import {
  TranslationClient,
  textIdentity,
  type MessageDescriptor,
} from "../core/index.ts";
import {
  createDeterministicProvider,
  createMemoryStore,
  createTranslationService,
  type ServiceEvent,
} from "./index.ts";

const d = (key: string, text: string): MessageDescriptor => ({
  namespace: "ns",
  key,
  sourceLocale: "en",
  sourceText: text,
});
const registered: Record<string, string> = {
  a: "Alpha",
  b: "Beta {x}",
  priv: "Secret",
};

function setup(
  extra: Partial<Parameters<typeof createTranslationService>[0]> = {},
) {
  const provider = createDeterministicProvider();
  const store = createMemoryStore();
  const events: ServiceEvent[] = [];
  const service = createTranslationService({
    provider,
    store,
    supportedLocales: ["bg"],
    resolveSource: (m) => registered[m.key],
    allow: (m) => m.key !== "priv",
    onEvent: (e) => events.push(e),
    ...extra,
  });
  return { provider, store, events, service };
}

describe("translation service", () => {
  it("makes zero provider calls for ineligible or unregistered text", async () => {
    const { provider, service } = setup();
    const out = await service({
      targetLocale: "bg",
      messages: [d("priv", "Secret"), d("a", "Tampered"), d("zzz", "Nope")],
    });
    expect(out.size).toBe(0);
    expect(provider.calls).toBe(0);
  });

  it("rejects an unsupported locale without work", async () => {
    const { provider, service } = setup();
    expect(
      (await service({ targetLocale: "de", messages: [d("a", "Alpha")] })).size,
    ).toBe(0);
    expect(provider.calls).toBe(0);
  });

  it("shares work between concurrent equivalent requests and caches afterwards", async () => {
    const { provider, service, store } = setup();
    const request = { targetLocale: "bg", messages: [d("a", "Alpha")] };
    const [one, two] = await Promise.all([service(request), service(request)]);
    expect(provider.calls).toBe(1);
    expect([...one.values()][0]!.text).toBe("[bg] Alpha");
    expect(two.size).toBe(1);
    await service(request);
    expect(provider.calls).toBe(1);
    expect(store.size).toBe(1);
  });

  it("drops provider output that loses a token, and keeps within the daily budget", async () => {
    const bad = createDeterministicProvider({ wrap: () => "без токен" });
    const { service } = setup({ provider: bad });
    expect(
      (await service({ targetLocale: "bg", messages: [d("b", "Beta {x}")] }))
        .size,
    ).toBe(0);
    const limited = setup({ dailyCharacters: 3 });
    expect(
      (
        await limited.service({
          targetLocale: "bg",
          messages: [d("a", "Alpha")],
        })
      ).size,
    ).toBe(0);
    expect(limited.provider.calls).toBe(0);
  });

  it("logs counts, never text", async () => {
    const { service, events } = setup();
    await service({ targetLocale: "bg", messages: [d("a", "Alpha")] });
    expect(JSON.stringify(events)).not.toContain("Alpha");
  });

  it("serves a client end to end", async () => {
    const { service } = setup();
    const client = new TranslationClient({ transport: service, batchMs: 1 });
    client.resolve(d("a", "Alpha"), "bg");
    await new Promise((r) => setTimeout(r, 30));
    expect(client.resolve(d("a", "Alpha"), "bg")).toMatchObject({
      text: "[bg] Alpha",
      origin: "machine",
    });
    expect(textIdentity("Alpha")).toBeTruthy();
  });
});
