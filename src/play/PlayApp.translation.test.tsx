import { render } from "../test/render";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import PlayApp from "./PlayApp";
import { clearSidecarCache } from "./localize";
import { textIdentity } from "@subzerodev/translate/core";
import { LOCALE_STORAGE_KEY } from "../app/locale/locale";
import bureaucracyBg from "../../public/translations/bulgaria-bureaucracy.bg.json";
import gettingStartedBg from "../../public/translations/getting-started.bg.json";

// Every published fixture, as the catalog loader fetches them.
const files = import.meta.glob("../../public/campaigns/*.json", {
  eager: true,
  import: "default",
}) as Record<string, unknown>;
const campaigns: Record<string, unknown> = Object.fromEntries(
  Object.entries(files).map(([path, body]) => [path.split("/").pop()!, body]),
);
const sidecars: Record<string, unknown> = {
  "bulgaria-bureaucracy.bg.json": bureaucracyBg,
  "getting-started.bg.json": gettingStartedBg,
};
const originalFetch = globalThis.fetch;
let sidecarDelay = 0;
let sidecarRequests = 0;
// What the content feed serves, apart from the site's own copies.
let feedSidecars: Record<string, unknown> = {};

beforeAll(() => {
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    const sidecar = url.split("/translations/")[1];
    if (sidecar) {
      if (sidecar.startsWith("bulgaria-bureaucracy")) sidecarRequests++;
      if (sidecarDelay)
        await new Promise((resolve) => setTimeout(resolve, sidecarDelay));
      const served = url.startsWith("https://") ? feedSidecars : sidecars;
      return served[sidecar]
        ? new Response(JSON.stringify(served[sidecar]))
        : new Response("", { status: 404 });
    }
    const body = campaigns[url.split("/campaigns/")[1] ?? ""];
    if (body === undefined) throw new Error(`Unstubbed fetch: ${url}`);
    return new Response(JSON.stringify(body));
  }) as typeof fetch;
});
afterAll(() => {
  globalThis.fetch = originalFetch;
});
beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("subzerodev.play.onboarding-seen.v1", "1");
  localStorage.setItem("subzerodev.play.theme.v1", "dos");
  sidecarDelay = 0;
  sidecarRequests = 0;
  feedSidecars = {};
  clearSidecarCache();
});
afterEach(() => localStorage.removeItem(LOCALE_STORAGE_KEY));

const sceneText = () =>
  document.querySelector(".scene-body")?.textContent ?? "";
const waitForScene = (pattern: RegExp) =>
  waitFor(() => expect(sceneText()).toMatch(pattern));
const language = () =>
  screen.getAllByRole("combobox", { name: /language|език/i })[0]!;

describe("translated scenes in the real play view", () => {
  it("switches The Bureaucracy between languages in one live run without touching the session", async () => {
    const user = userEvent.setup();
    render(<PlayApp initialCampaignId="bulgaria-bureaucracy" />);
    await waitForScene(/handwritten/i);
    const english = screen.getAllByRole("button").map((b) => b.textContent);

    await user.selectOptions(language(), "bg");
    await waitForScene(/Ръкописна бележка/);
    expect(sceneText()).not.toMatch(/handwritten/i);
    // The same actions, now in Bulgarian.
    const choices = document.querySelectorAll(".action-card button");
    expect(choices.length).toBeGreaterThan(0);
    expect(choices[0]!.textContent).not.toMatch(
      /Wait for the municipal registry/,
    );

    // Play on in Bulgarian: the real action id is submitted, the turn advances.
    await user.click(choices[0]!);
    await waitFor(() => expect(sceneText()).not.toMatch(/Ръкописна бележка/));
    expect(sceneText()).toMatch(/[а-я]/i);

    // Stat labels, the last-command line and the travel log follow the language too.
    expect(document.querySelector(".status-console")?.textContent).toMatch(
      /Документи/,
    );
    expect(document.querySelector(".arrival-receipt")?.textContent).toMatch(
      /Изчакайте общинския/,
    );
    expect(document.querySelector(".journey-log")?.textContent).toMatch(
      /Пристигате в общината/,
    );

    await user.selectOptions(language(), "en");
    await waitFor(() => expect(sceneText()).not.toMatch(/[а-я]{4}/i));
    expect(document.querySelector(".journey-log")?.textContent).toMatch(
      /You arrive at the municipality/,
    );
    expect(document.querySelector(".arrival-receipt")?.textContent).toMatch(
      /Wait for the municipal registry|municipal/i,
    );
    expect(english.length).toBeGreaterThan(0);
  });

  it("renders both Getting Started branches with the matching Bulgarian phrase", async () => {
    for (const [choice, phrase] of [
      [/невероятно мощно/, "Каза, че това звучи невероятно мощно."],
      [/излишно сложно/, "Каза, че това звучи излишно сложно."],
    ] as const) {
      localStorage.setItem(LOCALE_STORAGE_KEY, "bg");
      const user = userEvent.setup();
      const { unmount } = render(
        <PlayApp initialCampaignId="getting-started" />,
      );
      await waitForScene(/Добре дошли/);
      await user.click(
        screen.getByRole("button", { name: /Какво, по дяволите/ }),
      );
      await waitFor(() =>
        expect(sceneText()).toMatch(/Adventures is a small platform/),
      );
      await user.click(
        await screen.findByRole("button", { name: /Продължавай/ }),
      );
      await waitForScene(/разклонява/);
      await user.click(screen.getByRole("button", { name: choice }));
      await waitForScene(/Виждаш ли/);
      expect(sceneText()).toContain(phrase);
      expect(sceneText()).not.toMatch(/[{}]/);
      unmount();
      localStorage.clear();
      localStorage.setItem("subzerodev.play.onboarding-seen.v1", "1");
    }
  });

  it("titles the hidden Getting Started page in Bulgarian", async () => {
    localStorage.setItem(LOCALE_STORAGE_KEY, "bg");
    const source = campaigns["getting-started.json"] as {
      campaign: { titleKey: string };
      strings: Record<string, string>;
    };
    feedSidecars["getting-started.bg.json"] = {
      ...gettingStartedBg,
      entries: {
        ...gettingStartedBg.entries,
        "$catalog.title": {
          text: "Първи стъпки",
          origin: "machine",
          source: textIdentity(source.strings[source.campaign.titleKey]!),
        },
      },
    };
    render(<PlayApp initialCampaignId="getting-started" />);
    expect(
      await screen.findByRole("heading", { level: 1, name: "Първи стъпки" }),
    ).toBeTruthy();
  });

  it("keeps the engine's English where the sidecar does not cover a scene", async () => {
    localStorage.setItem(LOCALE_STORAGE_KEY, "bg");
    const user = userEvent.setup();
    render(<PlayApp initialCampaignId="getting-started" />);
    await waitForScene(/Добре дошли/);
    await user.click(
      screen.getByRole("button", { name: /Какво, по дяволите/ }),
    );
    await waitFor(() =>
      expect(sceneText()).toMatch(/Adventures is a small platform/),
    );
  });

  it("plays on in English while a slow sidecar loads, and ignores a late one after switching back", async () => {
    sidecarDelay = 150;
    const user = userEvent.setup();
    render(<PlayApp initialCampaignId="bulgaria-bureaucracy" />);
    await waitForScene(/handwritten/i);
    await user.selectOptions(language(), "bg");
    expect(sceneText()).toMatch(/handwritten/i);
    await user.selectOptions(language(), "en");
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(sceneText()).toMatch(/handwritten/i);
    // Once from the site and once from the feed, never again.
    expect(sidecarRequests).toBe(2);
  });

  it("prefers the feed's entry and keeps the site's for the rest", async () => {
    const key = "bureaucracy.municipality.text";
    feedSidecars["bulgaria-bureaucracy.bg.json"] = {
      ...bureaucracyBg,
      entries: {
        [key]: { ...bureaucracyBg.entries[key], text: "Текст от емисията" },
      },
    };
    localStorage.setItem(LOCALE_STORAGE_KEY, "bg");
    render(<PlayApp initialCampaignId="bulgaria-bureaucracy" />);
    await waitForScene(/Текст от емисията/);
    expect(
      screen.getByRole("button", {
        name: new RegExp(
          bureaucracyBg.entries["bureaucracy.municipality.choice_wait"].text,
        ),
      }),
    ).toBeTruthy();
  });

  it("falls back quietly when the sidecar is missing", async () => {
    delete sidecars["bulgaria-bureaucracy.bg.json"];
    try {
      localStorage.setItem(LOCALE_STORAGE_KEY, "bg");
      render(<PlayApp initialCampaignId="bulgaria-bureaucracy" />);
      await waitForScene(/handwritten/i);
    } finally {
      sidecars["bulgaria-bureaucracy.bg.json"] = bureaucracyBg;
    }
  });

  it("shows library titles and descriptions per field, English where no translation exists", async () => {
    localStorage.setItem(LOCALE_STORAGE_KEY, "bg");
    const user = userEvent.setup();
    render(<PlayApp />);
    const card = await screen.findByRole("button", { name: /Бюрокрацията/ });
    await user.click(card);
    expect(
      screen.getByText(/Общински случай през кадастъра/),
    ).toBeInTheDocument();
    // No Bulgarian duration was authored, so that field keeps its English text.
    expect(card.textContent).toMatch(/10–15 min per route/);
    // A campaign with no sidecar stays English.
    expect(
      screen.getAllByRole("button", { name: /Saki|Lucifer/ }).length,
    ).toBeGreaterThan(0);
  });
});
