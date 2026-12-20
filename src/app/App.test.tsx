import { StrictMode } from "react";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";

const apiUrl = "https://api.example";
const member = {
  playerId: "player-1",
  kind: "member",
  displayName: "Operator",
  signInProvider: "oidc",
};
const fixtures = import.meta.glob("../../public/campaigns/*.json", {
  eager: true,
  import: "default",
});
let requests: string[];
let account:
  | typeof member
  | {
      playerId: null;
      kind: "anonymous";
      displayName: null;
      signInProvider: string;
      inviteRequestsEnabled: boolean;
    };

beforeEach(() => {
  requests = [];
  account = member;
  window.history.replaceState({}, "", "/");
  localStorage.setItem("subzerodev.play.onboarding-seen.v1", "1");
  localStorage.setItem("subzerodev.play.theme.v1", "dos");
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      requests.push(url);
      if (url.endsWith("/api/invite-requests")) {
        return Response.json({ ok: true }, { status: 202 });
      }
      if (url.endsWith("/api/invite-requests/confirm")) {
        return Response.json({ ok: true });
      }
      const fixture = url.split("/campaigns/")[1];
      if (fixture)
        return new Response(
          JSON.stringify(fixtures[`../../public/campaigns/${fixture}`]),
        );
      const body = url.endsWith("/api/saves")
        ? { saves: [] }
        : url.endsWith("/api/me")
          ? account
          : url.endsWith("/api/ranking")
            ? { entries: [], totalRanked: 0 }
            : url.endsWith("/api/progress")
              ? { progress: [] }
              : url.endsWith("/api/campaigns")
                ? {
                    campaigns: [
                      {
                        campaignId: "bulgaria-bureaucracy",
                        kindId: "story-graph",
                        version: "2.0.0",
                        title: "The Bureaucracy",
                        description: "Fixture",
                        duration: "~5 min",
                        contentNotice: "",
                        featured: false,
                        statBounds: {},
                        endingCount: 1,
                      },
                    ],
                    summaries: [],
                  }
                : url.endsWith("/api/badges")
                  ? { badges: [], records: null }
                  : url.endsWith("/api/profile/settings")
                    ? { public: false, slug: null }
                    : url.endsWith("/api/discussions/thread_1")
                      ? { configured: false }
                      : { isAdmin: false };
      return Response.json(body);
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  window.history.replaceState({}, "", "/");
});

describe("persistent application routing", () => {
  // Regression for #70: this walk drives four real userEvent interactions across a
  // StrictMode double-render, so its own duration is legitimately close to vitest's
  // 5000ms default -- fine on an idle machine, but a `Test timed out in 5000ms` away
  // from one under CPU contention (observed 16/16 pass at 1 concurrent `npm test`,
  // 3/3 fail at 3 concurrent). `userEvent`'s own `delay` option stands in for that
  // contention deterministically -- it only paces the interactions themselves, so it
  // can't also trip any of this test's `findByRole` wait timeouts the way stalling
  // fetch responses would -- keeping this a fixed regression rather than a flake that
  // only reproduces on a loaded machine. Revert the raised test timeout below to see
  // it fail with the same bare "Test timed out in 5000ms" the issue reports.
  it("keeps one document, shell, theme and identity through Library → Standings → Profile → Back/Forward", async () => {
    const user = userEvent.setup({ delay: 1000 });
    render(
      <StrictMode>
        <App apiUrl={apiUrl} />
      </StrictMode>,
    );
    await screen.findByRole(
      "button",
      { name: /The Bureaucracy/i },
      { timeout: 5000 },
    );
    await screen.findByRole("button", { name: /Signed in as Operator/i });
    const originalDocument = document;
    const main = screen.getByRole("main");
    const header = document.querySelector("header");
    const selector = screen.getByRole("combobox", { name: "DISPLAY MODE" });
    await user.selectOptions(selector, "amber");
    await user.click(screen.getByRole("link", { name: "Standings" }));
    await screen.findByRole("heading", { name: "Operator standings" });
    await user.click(
      screen.getByRole("button", { name: /Signed in as Operator/i }),
    );
    await user.click(screen.getByRole("link", { name: "Profile" }));
    await screen.findByRole("heading", { name: "Profile" });
    expect(window.location.pathname).toBe("/profile");
    await act(async () => window.history.back());
    await screen.findByRole("heading", { name: "Operator standings" });
    await act(async () => window.history.forward());
    await screen.findByRole("heading", { name: "Profile" });
    expect(document).toBe(originalDocument);
    expect(screen.getByRole("main")).toBe(main);
    expect(document.querySelector("header")).toBe(header);
    expect(screen.getByRole("combobox", { name: "DISPLAY MODE" })).toBe(
      selector,
    );
    expect(selector).toHaveValue("amber");
    expect(requests.filter((url) => url.endsWith("/api/me"))).toHaveLength(1);
  }, 15000);

  it.each([
    ["/ranking", "Operator standings"],
    ["/profile", "Profile"],
    ["/content", "My content"],
    ["/start", "What are you here to do?"],
    ["/u/another-player", "Public profile"],
    ["/discussions", "Operator channel"],
    ["/discussions/thread_1", "Thread"],
    ["/oauth/consent?authorization_id=example", "Page not found"],
    ["/discussions/invalid!", "Page not found"],
    ["/missing", "Page not found"],
  ])("opens %s directly under the shared shell", async (path, heading) => {
    window.history.replaceState({}, "", path);
    render(<App />);
    await screen.findByRole("heading", { name: heading });
    expect(screen.getAllByRole("main")).toHaveLength(1);
    expect(screen.getByRole("navigation", { name: "Primary" })).toBeVisible();
    expect(document.querySelector(".site-footer")).toHaveTextContent(
      "Powered by GodComplex",
    );
    expect(screen.getByRole("link", { name: "GodComplex" })).toHaveAttribute(
      "href",
      "https://game-engine.subzerodev.com/",
    );
  });

  it("retains legacy campaign query links when entered from another route", async () => {
    window.history.replaceState({}, "", "/start");
    const user = userEvent.setup();
    render(<App />);
    await user.click(
      await screen.findByRole("link", { name: /Play the guided intro/i }),
    );
    await waitFor(() =>
      expect(document.querySelector(".onboarding-active")).not.toBeNull(),
    );
    expect(window.location.pathname).toBe("/play/getting-started");
    expect(window.location.search).toBe("");
    expect(
      screen.queryByRole("navigation", { name: "Primary" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("link", { name: "GodComplex" }),
    ).not.toBeInTheDocument();
  });

  it("keeps a first-ever visit on the getting-started wizard instead of the library", async () => {
    // The library home is what a returning visitor sees; the wizard still owns the very first
    // load, and `PlayApp` is the only thing that can auto-start it.
    localStorage.removeItem("subzerodev.play.onboarding-seen.v1");
    render(<App />);
    await waitFor(() =>
      expect(document.querySelector(".onboarding-active")).not.toBeNull(),
    );
    expect(localStorage.getItem("subzerodev.play.onboarding-seen.v1")).toBe(
      "1",
    );
    expect(
      screen.queryByRole("heading", { name: "Adventure library" }),
    ).not.toBeInTheDocument();
  });

  it("lets a guest request an invite from the library and return to play", async () => {
    account = {
      playerId: null,
      kind: "anonymous",
      displayName: null,
      signInProvider: "members",
      inviteRequestsEnabled: true,
    };
    const fetchMock = vi.mocked(fetch);
    const user = userEvent.setup();
    render(<App apiUrl={apiUrl} />);

    await user.click(
      await screen.findByRole("link", { name: "Request an invite" }),
    );
    const email = await screen.findByRole("textbox", { name: "Email address" });
    await user.type(email, "guest@example.test");
    await user.click(screen.getByRole("button", { name: "Send request" }));
    expect(await screen.findByText(/Check your email/)).toBeVisible();
    expect(fetchMock).toHaveBeenCalledWith(
      `${apiUrl}/api/invite-requests`,
      expect.objectContaining({
        credentials: "omit",
        method: "POST",
        body: JSON.stringify({ email: "guest@example.test", locale: "en" }),
      }),
    );

    await user.click(
      within(
        screen.getByRole("region", { name: "Request an invite" }),
      ).getByRole("link", { name: "Disk library" }),
    );
    expect(
      await screen.findByRole("link", { name: /Load selected adventure/ }),
    ).toBeVisible();
  });

  it("confirms an invite request from the emailed link and clears the token", async () => {
    const token = "A".repeat(43);
    window.history.replaceState({}, "", `/request-invite/confirm#${token}`);
    render(<App apiUrl={apiUrl} />);
    expect(await screen.findByText(/Request confirmed/)).toBeVisible();
    expect(vi.mocked(fetch)).toHaveBeenCalledWith(
      `${apiUrl}/api/invite-requests/confirm`,
      expect.objectContaining({
        credentials: "omit",
        method: "POST",
        body: JSON.stringify({ token }),
      }),
    );
    expect(window.location.hash).toBe("");
  });

  it("explains an expired confirmation link", async () => {
    vi.mocked(fetch).mockImplementation(async () =>
      Response.json(
        { error: { operation: "invite_requests", code: "invalid_token" } },
        { status: 400 },
      ),
    );
    window.history.replaceState(
      {},
      "",
      `/request-invite/confirm#${"B".repeat(43)}`,
    );
    render(<App apiUrl={apiUrl} />);
    expect(await screen.findByText(/expired or isn't valid/)).toBeVisible();
  });

  it("shows the offline state without waiting for account data on the invite page", async () => {
    window.history.replaceState({}, "", "/request-invite");
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    vi.mocked(fetch).mockImplementation(() => new Promise(() => {}));
    try {
      render(<App apiUrl={apiUrl} />);
      await screen.findByRole("heading", { name: "Request an invite" });
      expect(
        screen.getByText("You are offline. Reconnect to use this action."),
      ).toBeVisible();
      expect(
        within(
          screen.getByRole("region", { name: "Request an invite" }),
        ).getByRole("link", { name: "Disk library" }),
      ).toBeVisible();
    } finally {
      online.mockRestore();
    }
  });

  it("keeps navigation available when the catalog fails", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("unavailable")));
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("alert");
    await user.click(screen.getByRole("link", { name: "Standings" }));
    await screen.findByRole("heading", { name: "Operator standings" });
  });
});

describe("invite request badge", () => {
  function stubManager(pending: number) {
    const base = fetch as unknown as (
      input: RequestInfo | URL,
    ) => Promise<Response>;
    account = { ...member, canManageInviteRequests: true } as typeof member;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        requests.push(url);
        if (url.endsWith("/api/admin/content/status"))
          return Response.json({ isAdmin: true });
        if (url.endsWith("/api/admin/invite-requests/pending"))
          return Response.json({ pending });
        return base(input);
      }),
    );
  }

  it("shows how many requests wait on the Admin link, and says so to a screen reader", async () => {
    stubManager(2);
    render(<App apiUrl={apiUrl} />);

    const link = await screen.findByRole("link", {
      name: "Admin, 2 invite requests waiting",
    });
    expect(link).toHaveTextContent("2");
  });

  it("keeps the Admin link plain with nothing waiting", async () => {
    stubManager(0);
    render(<App apiUrl={apiUrl} />);

    expect(
      await screen.findByRole("link", { name: "Admin" }),
    ).toHaveTextContent(/^Admin$/);
  });
});
