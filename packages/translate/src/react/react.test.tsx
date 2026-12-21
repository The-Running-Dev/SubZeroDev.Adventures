import { act, render, screen } from "@testing-library/react";
import { createInstance } from "i18next";
import { describe, expect, it } from "vitest";
import { TranslationClient } from "../core/index.ts";
import {
  createDeterministicProvider,
  createMemoryStore,
  createTranslationService,
} from "../server/index.ts";
import { TranslationProvider, i18nextAuthored, useMessage } from "./index.tsx";

/**
 * A second consumer: a tiny app that knows nothing of Adventures or its engine, opting a
 * UI key that has no authored translation into the same flow.
 */
function Greeting({ locale }: { locale: string }) {
  const hello = useMessage({
    namespace: "ui",
    key: "hello",
    sourceLocale: "en",
    sourceText: "Hello",
  });
  const bye = useMessage({
    namespace: "ui",
    key: "bye",
    sourceLocale: "en",
    sourceText: "Goodbye",
  });
  return (
    <p data-testid="out" lang={locale}>
      {hello.text}|{bye.text}|{bye.pending ? "pending" : "settled"}
    </p>
  );
}

describe("react adapter with a fixture app", () => {
  it("uses authored i18next text, generates the missing key on demand, and switches back", async () => {
    const i18n = createInstance();
    await i18n.init({
      lng: "en",
      resources: {
        en: { ui: { hello: "Hello" } },
        bg: { ui: { hello: "Здравей" } },
      },
      ns: ["ui"],
    });
    const registered: Record<string, string> = { bye: "Goodbye" };
    const provider = createDeterministicProvider();
    const client = new TranslationClient({
      authored: i18nextAuthored(i18n),
      transport: createTranslationService({
        provider,
        store: createMemoryStore(),
        supportedLocales: ["bg"],
        resolveSource: (m) => registered[m.key],
      }),
      batchMs: 1,
    });
    const view = (locale: string) => (
      <TranslationProvider client={client} locale={locale}>
        <Greeting locale={locale} />
      </TranslationProvider>
    );
    const { rerender } = render(view("en"));
    expect(screen.getByTestId("out").textContent).toBe("Hello|Goodbye|settled");

    rerender(view("bg"));
    expect(screen.getByTestId("out").textContent).toBe(
      "Здравей|Goodbye|pending",
    );
    await act(() => new Promise((r) => setTimeout(r, 40)));
    expect(screen.getByTestId("out").textContent).toBe(
      "Здравей|[bg] Goodbye|settled",
    );
    expect(provider.calls).toBe(1);

    rerender(view("en"));
    expect(screen.getByTestId("out").textContent).toBe("Hello|Goodbye|settled");
  });

  it("stays on local resources when runtime translation is left off", () => {
    const client = new TranslationClient({});
    render(
      <TranslationProvider client={client} locale="bg">
        <Greeting locale="bg" />
      </TranslationProvider>,
    );
    expect(screen.getByTestId("out").textContent).toBe("Hello|Goodbye|settled");
    expect(client.requests).toBe(0);
  });
});
