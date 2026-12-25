import {
  render,
  screen,
  within,
  fireEvent,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../../app/App";
import { textIdentity } from "@subzerodev/translate/core";
import { clearSidecarCache } from "../../play/localize";
import type { BrowserCampaign } from "../../play/composition";

const campaign = (id: string, extra = {}): BrowserCampaign => ({
  campaignId: id,
  kindId: "story-graph",
  version: "1",
  title: id,
  description: `Story ${id}`,
  duration: "10 min",
  contentNotice: "",
  featured: false,
  statBounds: {},
  endingCount: 2,
  ...extra,
});
const firstBg = {
  formatVersion: 1,
  sourceLocale: "en",
  targetLocale: "bg",
  content: { id: "First", version: "1" },
  entries: {
    "$catalog.title": {
      text: "Първа",
      origin: "machine",
      source: textIdentity("First"),
    },
    "$catalog.description": {
      text: "История първа",
      origin: "machine",
      source: textIdentity("Story First"),
    },
  },
};
let bgPublished = false;
let member: boolean;
let failStats: boolean;
let failCatalog: boolean;
let published: BrowserCampaign[];
beforeEach(() => {
  member = false;
  bgPublished = false;
  published = [];
  failStats = false;
  failCatalog = false;
  window.history.replaceState({}, "", "/");
  // The library home is the returning visitor's landing; a first-ever load belongs to the
  // getting-started wizard (`App.test.tsx`), which would otherwise take `/` from under these.
  localStorage.setItem("subzerodev.play.onboarding-seen.v1", "1");
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(String(input), "http://localhost").pathname;
      if (bgPublished && path.endsWith("/translations/First.bg.json"))
        return Response.json(firstBg);
      const payload: Record<string, unknown> = {
        "/api/me": {
          playerId: member ? "player-1" : null,
          kind: member ? "member" : "anonymous",
          displayName: member ? "Ada" : null,
          signInProvider: null,
        },
        "/api/campaigns": {
          campaigns: [
            campaign("First", { featured: true }),
            campaign("Latest"),
            campaign("Secret intro", { hidden: true }),
            ...published,
          ],
        },
        "/api/progress": {
          progress: [
            {
              campaignId: "First",
              status: "ended",
              stepCount: 23,
              achievements: ["a"],
              // Reached `a` and `c` on v1; the current version dropped `c`, so the
              // server counts one of its two endings as found (issue #150).
              endings: { discovered: ["a", "c"], found: 1, total: 2 },
              sessionCount: 1,
              firstPlayedAt: "2026-09-01",
              lastPlayedAt: "2026-09-02",
            },
          ],
        },
        "/api/saves": {
          saves: [
            {
              campaignId: "First",
              saveId: "old",
              savedAt: "2026-09-01",
              savedAtSeq: 2,
            },
            {
              campaignId: "Latest",
              saveId: "new",
              savedAt: "2026-09-02",
              savedAtSeq: 4,
            },
          ],
        },
        "/api/badges": {
          // The crown is an appointment, not an earned badge -- it must not inflate the
          // readout against the fixed ceiling (`playEarnedBadgeCount`, play/badges.ts).
          badges: [
            { badgeId: "first-steps", unlockedAt: "2026-09-01T00:00:00Z" },
            {
              badgeId: "interim-head-of-absurdity",
              unlockedAt: "2026-09-02T00:00:00Z",
            },
          ],
          records: null,
        },
        "/api/stats": {
          players: 42,
          sessions: 91,
          sessionsFinished: 31,
          campaignsPlayed: 7,
          stepsTaken: 1234,
          achievementsUnlocked: 27,
          badgesUnlocked: 16,
        },
      };
      if (
        (path === "/api/stats" && failStats) ||
        (path === "/api/campaigns" && failCatalog)
      )
        return Response.json(
          { error: { code: "request_failed" } },
          { status: 503 },
        );
      return Response.json(payload[path] ?? { isAdmin: false });
    }),
  );
});
// A disk on the shelf is a toggle button named by its whole label ("DISK 01 // FEATURED
// First 10 min ..."); only the selected disk's briefing carries the link that loads it.
const disk = (title: string) => new RegExp(String.raw`\b${title}\b`);
afterEach(() => {
  clearSidecarCache();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  localStorage.clear();
  window.history.replaceState({}, "", "/");
});

describe("library home", () => {
  it("shows catalog titles and descriptions in Bulgarian where a translation is published", async () => {
    bgPublished = true;
    localStorage.setItem("subzerodev.play.locale.v1", "bg");
    render(<App apiUrl="https://api.test" />);
    await waitFor(() =>
      expect(screen.getAllByText(/Първа/).length).toBeGreaterThan(0),
    );
    // A campaign with no sidecar stays English.
    expect(screen.getAllByText(/Latest/).length).toBeGreaterThan(0);
  });
  it("shows public stats from the API, filters actual featured metadata and excludes hidden campaigns", async () => {
    const user = userEvent.setup();
    render(<App apiUrl="https://api.test" />);
    const first = await screen.findByRole("button", { name: disk("First") });
    expect(first).toHaveAttribute("aria-pressed", "true");
    expect(
      screen.getByRole("link", { name: "Load selected adventure: First" }),
    ).toHaveAttribute("href", "/play/First");
    expect(screen.queryByText("Secret intro")).not.toBeInTheDocument();
    expect(screen.getByText("42")).toBeVisible();
    expect(
      screen.queryByRole("heading", { name: "Continue playing" }),
    ).not.toBeInTheDocument();
    await user.selectOptions(
      screen.getByRole("combobox", { name: "Show" }),
      "featured",
    );
    expect(screen.getByRole("button", { name: disk("First") })).toBeVisible();
    expect(
      screen.queryByRole("button", { name: disk("Latest") }),
    ).not.toBeInTheDocument();
  });
  it("deletes a story's runs only after the second press", async () => {
    member = true;
    const user = userEvent.setup();
    render(<App apiUrl="https://api.test" />);
    const deletes = () =>
      vi
        .mocked(fetch)
        .mock.calls.filter(([, init]) => init?.method === "DELETE")
        .map(([url]) => String(url));
    const open = { name: "Delete my runs" };
    await user.click(await screen.findByRole("button", open));
    await user.click(screen.getByRole("button", { name: "Keep them" }));
    expect(deletes()).toEqual([]);
    await user.click(screen.getByRole("button", open));
    await user.click(screen.getByRole("button", { name: "Delete for good" }));
    await waitFor(() =>
      expect(deletes()).toEqual([
        "https://api.test/api/campaigns/First/progress",
      ]),
    );
    expect(await screen.findByRole("button", open)).toBeVisible();
  });
  it("opens the briefing of the disk the visitor selects, and only that one", async () => {
    const user = userEvent.setup();
    render(<App apiUrl="https://api.test" />);
    await user.click(
      await screen.findByRole("button", { name: disk("Latest") }),
    );
    expect(
      screen.getByRole("button", { name: disk("Latest") }),
    ).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: disk("First") })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    expect(
      screen.getByRole("link", { name: "Load selected adventure: Latest" }),
    ).toHaveAttribute("href", "/play/Latest");
    expect(
      screen.queryByRole("link", { name: "Load selected adventure: First" }),
    ).not.toBeInTheDocument();
    expect(screen.getByText("Story Latest")).toBeVisible();
    expect(screen.queryByText("Story First")).not.toBeInTheDocument();
  });
  it("shows a campaign published while the visitor was elsewhere on their next return, with no page reload (issue #27)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const user = userEvent.setup();
    render(<App apiUrl="https://api.test" />);
    await screen.findByRole("button", { name: disk("First") });
    expect(
      screen.queryByRole("button", { name: disk("Fresh") }),
    ).not.toBeInTheDocument();

    // Published server-side after the catalog was first read, and more than the
    // catalog's staleTime (QueryProvider) ago by the time the visitor comes back.
    published = [campaign("Fresh")];
    vi.setSystemTime(Date.now() + 31_000);
    const nav = screen.getByRole("navigation", { name: "Primary" });
    await user.click(within(nav).getByRole("link", { name: "Standings" }));
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: disk("First") }),
      ).not.toBeInTheDocument(),
    );
    await user.click(within(nav).getByRole("link", { name: "Disk library" }));

    expect(
      await screen.findByRole("button", { name: disk("Fresh") }),
    ).toBeVisible();
  });
  it("uses the latest real save and keeps personal achievements separate from public aggregates", async () => {
    member = true;
    render(<App apiUrl="https://api.test" />);
    const section = (
      await screen.findByRole("heading", { name: "Continue playing" })
    ).closest("section")!;
    await within(section).findByRole("link", { name: "Continue: Latest" });
    expect(within(section).queryByText("First")).not.toBeInTheDocument();
    // A disk with a save of its own offers to resume it rather than start over.
    expect(
      screen.getByRole("link", { name: "Resume saved run: First" }),
    ).toHaveAttribute("href", "/play/First");
    const record = (
      await screen.findByRole("heading", { name: "Your record · Ada" })
    ).closest("section")!;
    await within(record).findByText("23");
    expect(
      within(record).getByText("1 badge unlocked · View badges"),
    ).toBeVisible();
    const network = screen
      .getByRole("heading", { name: "Across the network" })
      .closest("section")!;
    expect(within(network).getByText("27")).toBeVisible();
  });
  it("counts found endings against the current version, never past its total (issue #150)", async () => {
    member = true;
    render(<App apiUrl="https://api.test" />);
    const first = await screen.findByRole("button", { name: disk("First") });
    await within(first).findByText(/endings discovered/);
    expect(first).toHaveTextContent("1 / 2 endings discovered");
  });
  it("localizes controls without translating authored stories or resetting search", async () => {
    const user = userEvent.setup();
    render(<App apiUrl="https://api.test" />);
    await screen.findByRole("button", { name: disk("First") });
    fireEvent.change(screen.getByRole("searchbox"), {
      target: { value: "First" },
    });
    await user.selectOptions(
      screen.getByRole("combobox", { name: "Language" }),
      "bg",
    );
    expect(
      screen.getByRole("searchbox", { name: "Намери приключение" }),
    ).toHaveValue("First");
    expect(
      screen.getByRole("link", { name: "Зареди избраното приключение: First" }),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: /^ДИСК 01 \/\/ .*First/ }),
    ).toBeVisible();
    expect(screen.getByText("Story First")).toBeVisible();
  });
  it("drops a signed-in-only filter when the session ends rather than showing an empty shelf", async () => {
    member = true;
    const user = userEvent.setup();
    render(<App apiUrl="https://api.test" />);
    await screen.findByRole("button", { name: /Signed in as Ada/i });
    await user.selectOptions(
      screen.getByRole("combobox", { name: "Show" }),
      "started",
    );
    expect(
      screen.queryByRole("button", { name: disk("Latest") }),
    ).not.toBeInTheDocument();
    member = false;
    await user.click(screen.getByRole("button", { name: /Signed in as Ada/i }));
    await user.click(screen.getByRole("button", { name: "Sign out" }));
    expect(
      await screen.findByRole("button", { name: disk("Latest") }),
    ).toBeVisible();
    expect(screen.getByRole("combobox", { name: "Show" })).toHaveValue("all");
  });
  it("shows catalog and aggregate failures explicitly without substituting invented zeros", async () => {
    failStats = true;
    failCatalog = true;
    render(<App apiUrl="https://api.test" />);
    await screen.findAllByRole("alert");
    expect(screen.queryByText("0")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: disk("First") }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("navigation", { name: "Primary" })).toBeVisible();
  });
});
