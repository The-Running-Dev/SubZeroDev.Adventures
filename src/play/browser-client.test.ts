import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  buildValidatedContentRegistry,
  createCountingIds,
  createEngine,
  createInMemorySessionStore,
  fromPortable,
  storyGraphKind,
  TextClient,
  type ActionParams,
  type ContentRegistry,
  type CreateSessionConfig,
  type Engine,
  type KindRegistry,
  type PortableCampaign,
} from "@the-running-dev/game-engine";
import type { BrowserDemo } from "./composition";
import { BrowserClient } from "./browser-client";
import { createBrowserDemo } from "./composition";
import manifestJson from "../../public/campaigns/manifest.json";
import whatWouldLuciferDoJson from "../../public/campaigns/what-would-lucifer-do.json";
import whatWouldLuciferDoEngineersCutJson from "../../public/campaigns/what-would-lucifer-do-engineers-cut.json";
import luciferChroniclesJson from "../../public/campaigns/lucifer-chronicles.json";
import bulgariaBureaucracyJson from "../../public/campaigns/bulgaria-bureaucracy.json";
import bulgariaReturnJson from "../../public/campaigns/bulgaria-return.json";
import bulgariaDrivingJson from "../../public/campaigns/bulgaria-driving.json";
import bulgariaInheritanceJson from "../../public/campaigns/bulgaria-inheritance.json";
import bulgariaEnterpriseJson from "../../public/campaigns/bulgaria-enterprise.json";
import bulgarianAdventuresJson from "../../public/campaigns/bulgarian-adventures.json";
import bulgarianAdventuresMaximumAbsurdityJson from "../../public/campaigns/bulgarian-adventures-maximum-absurdity.json";
import sakiQuestJson from "../../public/campaigns/saki-quest-for-redemption.json";
import gettingStartedJson from "../../public/campaigns/getting-started.json";
import gettingStartedSideQuestJson from "../../public/campaigns/getting-started-side-quest.json";

const SEED = "bureaucracy-seed-3";

// SPIKE: `createBrowserDemo` now fetches runtime campaign JSON instead of importing a
// compiled-in build. jsdom has no server to fetch from, so `fetch` is stubbed here to
// return the exact files `npm run spike:export` wrote (statically imported, not a
// hand-built fixture) — proving the exported files validate through the real registry
// gate, not just that the pipeline runs. See plans/spike-notes.md.
const exportedCampaigns: Readonly<Record<string, unknown>> = {
  "manifest.json": manifestJson,
  "what-would-lucifer-do.json": whatWouldLuciferDoJson,
  "what-would-lucifer-do-engineers-cut.json":
    whatWouldLuciferDoEngineersCutJson,
  "lucifer-chronicles.json": luciferChroniclesJson,
  "bulgaria-bureaucracy.json": bulgariaBureaucracyJson,
  "bulgaria-return.json": bulgariaReturnJson,
  "bulgaria-driving.json": bulgariaDrivingJson,
  "bulgaria-inheritance.json": bulgariaInheritanceJson,
  "bulgaria-enterprise.json": bulgariaEnterpriseJson,
  "bulgarian-adventures.json": bulgarianAdventuresJson,
  "bulgarian-adventures-maximum-absurdity.json":
    bulgarianAdventuresMaximumAbsurdityJson,
  "saki-quest-for-redemption.json": sakiQuestJson,
  "getting-started.json": gettingStartedJson,
  "getting-started-side-quest.json": gettingStartedSideQuestJson,
};
const originalFetch = globalThis.fetch;

beforeAll(() => {
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input.toString();
    const fileName = url.split("/campaigns/")[1];
    const body = fileName ? exportedCampaigns[fileName] : undefined;
    if (body === undefined) throw new Error(`Unstubbed fetch: ${url}`);
    return new Response(JSON.stringify(body), { status: 200 });
  }) as typeof fetch;
});

afterAll(() => {
  globalThis.fetch = originalFetch;
});

async function makeBrowserClient(): Promise<BrowserClient> {
  return new BrowserClient((await createBrowserDemo()).store);
}

function recordStoreCalls(store: BrowserDemo["store"]): {
  store: BrowserDemo["store"];
  created: CreateSessionConfig[];
  submitted: ActionParams[];
  previewed: ActionParams[];
} {
  const created: CreateSessionConfig[] = [];
  const submitted: ActionParams[] = [];
  const previewed: ActionParams[] = [];
  return {
    store: {
      listCampaigns: () => store.listCampaigns(),
      listSaves: (profileId) => store.listSaves(profileId),
      getScene: (sessionId) => store.getScene(sessionId),
      getView: (sessionId) => store.getView(sessionId),
      getStrings: (sessionId) => store.getStrings(sessionId),
      deleteSave: (profileId, saveId, expectedSavedAt) =>
        store.deleteSave(profileId, saveId, expectedSavedAt),
      deleteSession: (sessionId, profileId) =>
        store.deleteSession(sessionId, profileId),
      branchSession: (sessionId, atActionCount) =>
        store.branchSession(sessionId, atActionCount),
      createSession: (config) => {
        created.push(config);
        return store.createSession(config);
      },
      resumeSession: (sessionId) => store.resumeSession(sessionId),
      submitAction: (sessionId, actionId, params) => {
        if (params !== undefined) submitted.push(params);
        return store.submitAction(sessionId, actionId, params);
      },
      previewAction: (sessionId, actionId, params) => {
        if (params !== undefined) previewed.push(params);
        return store.previewAction(sessionId, actionId, params);
      },
      saveGame: (sessionId) => store.saveGame(sessionId),
      loadGame: (saveId) => store.loadGame(saveId),
    },
    created,
    submitted,
    previewed,
  };
}

// Patches the engine in place rather than wrapping it: the session store refuses an
// `Engine` that `createEngine` or `withEmitter` did not return, because only those carry
// the response-alias link (engine 06 §4). The store derives a per-command engine through
// `withEmitter`, so each derived engine is patched the same way.
function observeSerializations(engine: Engine): {
  engine: Engine;
  lastSerialized(): string | undefined;
} {
  const observer: { value?: string } = {};
  function observe(current: Engine): Engine {
    const { serialize, withEmitter } = current;
    const patch: Pick<Engine, "serialize" | "withEmitter"> = {
      serialize: (state) => {
        observer.value = serialize(state);
        return observer.value;
      },
      withEmitter: (emitter) => observe(withEmitter(emitter)),
    };
    return Object.assign(current, patch);
  }
  return { engine: observe(engine), lastSerialized: () => observer.value };
}

// The removed campaign *builders* (`buildBulgariaBureaucracyCampaign` et al.) moved to
// `SubZeroDev.Adventures.Content`'s own authoring pipeline (engine `90-decisions.md`,
// "Published narrative content moves to Adventures.Content through an authoring seam") --
// this fixture hydrates the same eight campaigns from the portable JSON already imported
// above (the exact files `createBrowserDemo` fetches at runtime) via `fromPortable`,
// matching `shared/campaign-registry.ts`'s own hydration path.
const STORY_PORTABLES = [
  bulgariaBureaucracyJson,
  bulgariaDrivingJson,
  bulgariaEnterpriseJson,
  bulgariaInheritanceJson,
  bulgariaReturnJson,
  bulgarianAdventuresJson,
  bulgarianAdventuresMaximumAbsurdityJson,
  luciferChroniclesJson,
] as unknown as PortableCampaign[];

function makeParityFixture(): {
  client: TextClient;
  engine: Engine;
  registry: ContentRegistry;
  lastSerialized(): string | undefined;
} {
  const kinds = { "story-graph": storyGraphKind } as unknown as KindRegistry;
  const registryResult = buildValidatedContentRegistry(
    STORY_PORTABLES.map((portable) => fromPortable(portable).built),
    kinds,
  );
  if (!registryResult.ok || registryResult.value === undefined) {
    throw new Error("expected the Bureaucracy campaign to validate");
  }
  const registry: ContentRegistry = registryResult.value;
  const observed = observeSerializations(
    createEngine({ kinds, registry, ids: createCountingIds() }),
  );
  return {
    client: new TextClient(
      createInMemorySessionStore({ engine: observed.engine, registry }),
    ),
    engine: observed.engine,
    registry,
    lastSerialized: observed.lastSerialized,
  };
}

const STORY_CAMPAIGN_IDS = [
  "bulgaria-bureaucracy",
  "bulgaria-driving",
  "bulgaria-enterprise",
  "bulgaria-inheritance",
  "bulgaria-return",
  "bulgarian-adventures",
  "bulgarian-adventures-maximum-absurdity",
  "lucifer-chronicles",
] as const;

describe("BrowserClient — the API coverage checklist (09-clients.md §4, W61.8)", () => {
  it("1. listCampaigns — returns the configured Bureaucracy campaign", async () => {
    const catalog = await (await makeBrowserClient()).listCampaigns();
    expect(catalog.campaigns).toContainEqual(
      expect.objectContaining({ campaignId: "bulgaria-bureaucracy" }),
    );
  });

  it("2. createSession — starts the Bureaucracy arc through the adapter", async () => {
    const started = await (
      await makeBrowserClient()
    ).createSession({
      campaignId: "bulgaria-bureaucracy",
      seed: SEED,
    });
    expect(started.scene.body.text).toContain("handwritten");
  });

  it("createSession — fixes the demo audience to player", async () => {
    const calls = recordStoreCalls((await createBrowserDemo()).store);
    const client = new BrowserClient(calls.store);
    await client.createSession({
      campaignId: "bulgaria-bureaucracy",
      seed: SEED,
      // Simulates an untyped JavaScript caller; BrowserSessionConfig rejects this in TypeScript.
      ...({ audience: "ai" } as object),
    });
    expect(calls.created).toEqual([
      { campaignId: "bulgaria-bureaucracy", seed: SEED, audience: "player" },
    ]);
  });

  it("3. resumeSession — returns the current scene without changing it", async () => {
    const client = await makeBrowserClient();
    const started = await client.createSession({
      campaignId: "bulgaria-bureaucracy",
      seed: SEED,
    });
    expect((await client.resumeSession(started.sessionId)).scene).toEqual(
      started.scene,
    );
  });

  it("4. getScene — returns the scene created for the same session", async () => {
    const client = await makeBrowserClient();
    const started = await client.createSession({
      campaignId: "bulgaria-bureaucracy",
      seed: SEED,
    });
    expect(await client.getScene(started.sessionId)).toEqual(started.scene);
  });

  it("5. getView — returns the real StoryGraph player projection", async () => {
    const client = await makeBrowserClient();
    const started = await client.createSession({
      campaignId: "bulgaria-bureaucracy",
      seed: SEED,
    });
    expect(await client.getView(started.sessionId)).toEqual(started.view);
  });

  it("6. getStrings — resolves the Bureaucracy action label", async () => {
    const client = await makeBrowserClient();
    const started = await client.createSession({
      campaignId: "bulgaria-bureaucracy",
      seed: SEED,
    });
    await expect(client.getStrings(started.sessionId)).resolves.toMatchObject({
      "bureaucracy.municipality.choice_wait": "Wait for the municipal registry",
    });
  });

  it("7. submitAction — enters a materially separate route through the adapter", async () => {
    const client = await makeBrowserClient();
    let state = await client.createSession({
      campaignId: "bulgaria-bureaucracy",
      seed: SEED,
    });
    state = (await client.submit(state, "wait")).state;
    expect(state.actions).toContainEqual(
      expect.objectContaining({ id: "registry_route_listen", available: true }),
    );
  });

  it("submit — a turn reads only the view, not the scene or strings again", async () => {
    const store = (await createBrowserDemo()).store;
    const getScene = vi.spyOn(store, "getScene");
    const getStrings = vi.spyOn(store, "getStrings");
    const getView = vi.spyOn(store, "getView");
    const client = new BrowserClient(store);
    const started = await client.createSession({
      campaignId: "bulgaria-bureaucracy",
      seed: SEED,
    });
    getStrings.mockClear();
    getView.mockClear();
    const next = (await client.submit(started, "wait")).state;
    expect(getScene).not.toHaveBeenCalled();
    expect(getStrings).not.toHaveBeenCalled();
    expect(getView).toHaveBeenCalledTimes(1);
    expect(next.scene).toEqual(await store.getScene(started.sessionId));
    expect(next.strings).toEqual(await store.getStrings(started.sessionId));
  });

  it("8. previewAction — returns a prospective scene without changing the session", async () => {
    const client = await makeBrowserClient();
    const started = await client.createSession({
      campaignId: "bulgaria-bureaucracy",
      seed: SEED,
    });
    const preview = await client.previewAction(started.sessionId, "wait");
    expect(preview.scene?.body.text).toContain("circles, in red");
    expect(await client.getScene(started.sessionId)).toEqual(started.scene);
  });

  it("action helpers — forward declared parameters unchanged", async () => {
    const calls = recordStoreCalls((await createBrowserDemo()).store);
    const client = new BrowserClient(calls.store);
    const started = await client.createSession({
      campaignId: "bulgaria-bureaucracy",
      seed: SEED,
    });
    const params = { declared: "value" };
    await client.previewAction(started.sessionId, "wait", params);
    await client.submitAction(started.sessionId, "wait", params);
    expect(calls.previewed).toEqual([params]);
    expect(calls.submitted).toEqual([params]);
  });

  it("9. saveGame — creates a same-page checkpoint", async () => {
    const client = await makeBrowserClient();
    const started = await client.createSession({
      campaignId: "bulgaria-bureaucracy",
      seed: SEED,
    });
    await expect(client.saveGame(started.sessionId)).resolves.toMatchObject({
      savedAtSeq: 0,
    });
  });

  it("10. loadGame — restores a fresh session at the checkpoint scene", async () => {
    const client = await makeBrowserClient();
    const started = await client.createSession({
      campaignId: "bulgaria-bureaucracy",
      seed: SEED,
    });
    const checkpoint = await client.saveGame(started.sessionId);
    const restored = await client.loadGame(checkpoint.saveId);
    expect(restored.sessionId).not.toBe(started.sessionId);
    expect(restored.scene).toEqual(started.scene);
  });
});

describe("BrowserClient — story-campaign client parity (09-clients.md §1, W64.8)", () => {
  it.each(STORY_CAMPAIGN_IDS)(
    "%s: the browser adapter and text client produce identical route scenes, views, and final serializations",
    async (campaignId) => {
      const browserFixture = makeParityFixture();
      const browser = new BrowserClient(
        createInMemorySessionStore({
          engine: browserFixture.engine,
          registry: browserFixture.registry,
        }),
      );
      const textFixture = makeParityFixture();
      const text = textFixture.client;

      const browserStarted = await browser.createSession({
        campaignId,
        seed: SEED,
      });
      const textStarted = await text.createSession({
        campaignId,
        seed: SEED,
      });
      let browserState = browserStarted;
      const textSessionId = textStarted.value.sessionId;
      expect(browserState.scene).toEqual(textStarted.value.scene);
      expect(browserState.view).toEqual(
        await text.getView(textSessionId).then((value) => value.value),
      );

      while (browserState.scene.status !== "ended") {
        const actionId = browserState.actions.find(
          (action) => action.available,
        )?.id;
        if (!actionId) throw new Error("expected an available route action");
        browserState = (await browser.submit(browserState, actionId)).state;
        const textResult = await text.submitAction(textSessionId, actionId);
        expect(browserState.scene).toEqual(textResult.value.scene);
        expect(browserState.view).toEqual(
          (await text.getView(textSessionId)).value,
        );
      }

      expect(browserState.scene.status).toBe("ended");
      expect(browserFixture.lastSerialized()).toBeDefined();
      expect(browserFixture.lastSerialized()).toBe(
        textFixture.lastSerialized(),
      );
    },
  );
});
