import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { BrowserClient, type PlayState } from "./browser-client";
import { createBrowserDemo } from "./composition";
import { presentState } from "./localize";
import { verifySidecar } from "@subzerodev/translate/core";
import bureaucracyBg from "../../public/translations/bulgaria-bureaucracy.bg.json";

const files = import.meta.glob("../../public/campaigns/*.json", {
  eager: true,
  import: "default",
}) as Record<string, unknown>;
const campaigns = Object.fromEntries(
  Object.entries(files).map(([path, body]) => [path.split("/").pop()!, body]),
);
const originalFetch = globalThis.fetch;
beforeAll(() => {
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const body = campaigns[String(input).split("/campaigns/")[1] ?? ""];
    if (body === undefined) throw new Error(`Unstubbed fetch: ${input}`);
    return new Response(JSON.stringify(body));
  }) as typeof fetch;
});
afterAll(() => {
  globalThis.fetch = originalFetch;
});

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

/** Plays a fixed path with a fixed seed; returns what the engine produced at every step. */
async function play(translate: boolean): Promise<string[]> {
  const demo = await createBrowserDemo();
  const client = new BrowserClient(demo.store);
  const version = demo.findCampaign("bulgaria-bureaucracy")!.version;
  let state: PlayState = await client.createSession({
    campaignId: "bulgaria-bureaucracy",
    seed: "replay-seed",
  });
  const trace: string[] = [];
  const record = async (current: PlayState) => {
    const save = await client.saveGame(current.sessionId);
    const loaded = await demo.store.loadGame(save.saveId);
    // The session's own random id is the one thing two runs legitimately differ in.
    const withoutSessionId = (text: string) =>
      text.replace(/"gameId":"[^"]+"/g, '"gameId":"-"');
    trace.push(
      withoutSessionId(
        JSON.stringify({
          scene: current.scene,
          view: current.view,
          ids: current.actions.map((a) => [a.id, a.available]),
          loaded: loaded.scene,
        }),
      ),
    );
  };
  for (let step = 0; step < 6; step++) {
    if (translate) {
      const sidecar = verifySidecar(
        bureaucracyBg,
        {
          id: "bulgaria-bureaucracy",
          version,
          strings: state.strings,
        },
        "bg",
      );
      // The presenter gets a frozen state: it can read it and nothing else.
      const shown = presentState(deepFreeze(structuredClone(state)), sidecar);
      expect(shown.text).toMatch(/[а-я]/i);
    }
    await record(state);
    const next = state.actions.find((a) => a.available);
    if (!next || state.scene.status === "ended") break;
    state = (await client.submit(state, next.id)).state;
  }
  return trace;
}

describe("translation does not change the game", () => {
  it("produces the same scenes, views, ids and saves with presentation on or off", async () => {
    const plain = await play(false);
    const translated = await play(true);
    expect(plain.length).toBeGreaterThan(2);
    expect(translated).toEqual(plain);
  });
});
