/**
 * The contract-wire store (#9, Stage 2) against a stubbed `fetch`: what it sends, how it
 * reads answers and refusals, and that the build-config switch picks it.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionStoreError } from "@the-running-dev/game-engine";
import { createBrowserDemo } from "./composition";
import {
  createContractSessionStore,
  fetchWithinBudget,
  storeSurfaceFrom,
} from "./remote-store";

interface Sent {
  url: string;
  init: RequestInit | undefined;
  body: unknown;
}

/** Stubs `fetch` with `answer(url)`; every call is recorded with its parsed JSON body. */
function stubFetch(
  answer: (url: string) => { status?: number; body: unknown },
): Sent[] {
  const sent: Sent[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      sent.push({
        url,
        init,
        body:
          typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      });
      const { status = 200, body } = answer(url);
      return new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });
    }),
  );
  return sent;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("storeSurfaceFrom", () => {
  it("selects the contract wire only when asked for by name", () => {
    expect(storeSurfaceFrom("contract")).toBe("contract");
    expect(storeSurfaceFrom(undefined)).toBe("rest");
    expect(storeSurfaceFrom("")).toBe("rest");
    expect(storeSurfaceFrom("v1")).toBe("rest");
  });
});

describe("createContractSessionStore", () => {
  it("posts each call to its operation with the arguments as named members", async () => {
    const sent = stubFetch(() => ({ body: { ok: true } }));
    const store = createContractSessionStore("https://api.test");

    await store.submitAction("s1", "move", { to: "north" });
    await store.previewAction("s1", "look");
    await store.branchSession("s1", 4);

    expect(sent.map(({ url, body }) => ({ url, body }))).toEqual([
      {
        url: "https://api.test/v1/submit-action",
        body: { sessionId: "s1", actionId: "move", params: { to: "north" } },
      },
      // An omitted optional argument is left out of the body, not sent as null.
      {
        url: "https://api.test/v1/preview-action",
        body: { sessionId: "s1", actionId: "look" },
      },
      {
        url: "https://api.test/v1/branch-session",
        body: { sessionId: "s1", atActionCount: 4 },
      },
    ]);
    expect(sent[0]!.init).toMatchObject({
      method: "POST",
      credentials: "include",
    });
  });

  it("sends create-session's config whole, without the audience the server supplies", async () => {
    const sent = stubFetch(() => ({ body: { sessionId: "s1", scene: {} } }));
    const store = createContractSessionStore("https://api.test");

    await store.createSession({
      campaignId: "c1",
      seed: "x",
      audience: "ai",
    } as Parameters<typeof store.createSession>[0]);

    expect(sent[0]!.url).toBe("https://api.test/v1/create-session");
    expect(sent[0]!.body).toEqual({ campaignId: "c1", seed: "x" });
  });

  it("resolves delete-save's null as undefined", async () => {
    stubFetch(() => ({ body: null }));
    const store = createContractSessionStore("https://api.test");

    await expect(
      store.deleteSave("p", "save-1", "2026-01-01T00:00:00.000Z"),
    ).resolves.toBeUndefined();
  });

  it("rethrows the envelope's code as a SessionStoreError keyed by the store method", async () => {
    stubFetch(() => ({
      status: 404,
      body: { code: "unknown_session", correlation: "c-1" },
    }));
    const store = createContractSessionStore("https://api.test");

    const error = await store.getScene("gone").catch((caught) => caught);
    expect(error).toBeInstanceOf(SessionStoreError);
    expect(error).toMatchObject({
      operation: "getScene",
      code: "unknown_session",
    });
  });

  it("answers a refusal without a code as storage_failure", async () => {
    stubFetch(() => ({ status: 502, body: "bad gateway" }));
    const store = createContractSessionStore("https://api.test");

    await expect(store.getView("s1")).rejects.toMatchObject({
      operation: "getView",
      code: "storage_failure",
    });
  });
});

describe("createBrowserDemo on the contract surface", () => {
  it("reads the save index and plays through /v1", async () => {
    const sent = stubFetch((url) => {
      if (url.endsWith("/api/campaigns"))
        return { body: { campaigns: [], summaries: [] } };
      if (url.endsWith("/v1/list-saves"))
        return {
          body: [{ campaignId: "c1", saveId: "save-1", savedAt: "t" }],
        };
      return { body: { sessionId: "s1", scene: {} } };
    });

    const demo = await createBrowserDemo("https://api.test", "contract");
    expect(demo.findLocalSave("c1")).toBe("save-1");

    await demo.store.loadGame("save-1");
    expect(sent.map(({ url }) => url)).toEqual([
      "https://api.test/api/campaigns",
      "https://api.test/v1/list-saves",
      "https://api.test/v1/load-game",
    ]);
    expect(sent[2]!.body).toEqual({ saveId: "save-1" });
  });

  it("keeps the REST routes when the surface is rest", async () => {
    const sent = stubFetch((url) => {
      if (url.endsWith("/api/campaigns"))
        return { body: { campaigns: [], summaries: [] } };
      return { body: { saves: [] } };
    });

    await createBrowserDemo("https://api.test", "rest");
    expect(sent.map(({ url }) => url)).toEqual([
      "https://api.test/api/campaigns",
      "https://api.test/api/saves",
    ]);
  });
});

describe("fetchWithinBudget", () => {
  function stubSequence(
    answers: { status: number; retryAfter?: string }[],
  ): string[] {
    const sent: string[] = [];
    let index = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        sent.push(url);
        const { status, retryAfter } =
          answers[Math.min(index++, answers.length - 1)]!;
        return new Response(JSON.stringify({ code: "RateLimited" }), {
          status,
          headers:
            retryAfter === undefined ? {} : { "retry-after": retryAfter },
        });
      }),
    );
    return sent;
  }

  it("waits out the edge's Retry-After and sends the same request again", async () => {
    const sent = stubSequence([
      { status: 429, retryAfter: "7" },
      { status: 200 },
    ]);
    const waits: number[] = [];
    const response = await fetchWithinBudget(
      "https://api.test/api/sessions/s1/actions",
      { method: "POST" },
      async (ms) => {
        waits.push(ms);
      },
    );
    expect(response.status).toBe(200);
    expect(waits).toEqual([7000]);
    expect(sent).toHaveLength(2);
  });

  it("gives the 429 back once the retries are spent", async () => {
    const sent = stubSequence([{ status: 429, retryAfter: "1" }]);
    const response = await fetchWithinBudget(
      "https://api.test/x",
      {},
      async () => {},
    );
    expect(response.status).toBe(429);
    expect(sent).toHaveLength(3);
  });

  it("does not wait on a 429 without a usable Retry-After", async () => {
    for (const retryAfter of [undefined, "soon", "600"]) {
      const sent = stubSequence([{ status: 429, retryAfter }]);
      const wait = vi.fn(async () => {});
      expect(
        (await fetchWithinBudget("https://api.test/x", {}, wait)).status,
      ).toBe(429);
      expect(wait).not.toHaveBeenCalled();
      expect(sent).toHaveLength(1);
    }
  });
});
