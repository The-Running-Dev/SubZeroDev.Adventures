import { describe, expect, it } from "vitest";
import { textIdentity, verifySidecar } from "@subzerodev/translate/core";
import type { PlayState } from "./browser-client";
import { presentState } from "./localize";

const strings = {
  "c.scene": "You said {first_take}.",
  "c.go": "Go",
  "c.locked": "Locked",
  "c.why": "Not yet",
};
const sidecar = verifySidecar(
  {
    formatVersion: 1,
    sourceLocale: "en",
    targetLocale: "bg",
    content: { id: "c", version: "1.0.0" },
    entries: Object.fromEntries(
      Object.entries({
        "c.scene": "Каза {first_take}.",
        "c.go": "Върви",
        "c.locked": "Заключено",
        "c.why": "Още не",
      }).map(([key, text]) => [
        key,
        {
          text,
          origin: "authored",
          source: textIdentity(strings[key as keyof typeof strings]),
        },
      ]),
    ),
  },
  // A composed run: the stamp is build metadata on the same authored version.
  { id: "c", version: "1.0.0+att.abc123", strings },
  "bg",
)!;

function state(statVar: string, bindings?: Record<string, string>): PlayState {
  return {
    sessionId: "s1",
    strings,
    scene: {
      gameId: "g",
      status: "active",
      body: {
        textKey: "c.scene",
        text: "You said powerful.",
        ...(bindings ? { bindings } : {}),
      },
      actions: [],
      view: {},
    },
    view: { kindView: { stats: [{ var: statVar, value: "powerful" }] } },
    actions: [
      { id: "go", label: "Go", labelKey: "c.go", available: true },
      {
        id: "locked",
        label: "Locked",
        labelKey: "c.locked",
        available: false,
        reason: "Not yet",
        reasonKey: "c.why",
      },
    ],
  } as unknown as PlayState;
}

describe("presentState", () => {
  it("accepts a sidecar for the same authored version under a composition stamp", () => {
    expect(sidecar.entries.size).toBe(4);
  });

  it("translates prose, labels and reasons and leaves ids and availability alone", () => {
    const shown = presentState(
      state("first_take", { first_take: "powerful" }),
      sidecar,
    );
    expect(shown.text).toBe("Каза powerful.");
    expect(shown.actions.map((a) => [a.id, a.available])).toEqual([
      ["go", true],
      ["locked", false],
    ]);
    expect(shown.actions.map((a) => a.label)).toEqual(["Върви", "Заключено"]);
    expect(shown.actions[1]!.reason).toBe("Още не");
  });

  it("translates prose that binds an attached side quest's scoped variable from the engine's bindings", () => {
    const shown = presentState(
      state("side_quest::first_take", { first_take: "powerful" }),
      sidecar,
    );
    expect(shown).toMatchObject({ text: "Каза powerful.", origin: "authored" });
    expect(shown.actions[0]!.label).toBe("Върви");
  });

  it("keeps the engine's rendered prose when the engine reports no bindings", () => {
    const shown = presentState(state("side_quest::first_take"), sidecar);
    expect(shown).toMatchObject({
      text: "You said powerful.",
      origin: "source",
    });
    // Labels do not depend on bindings and still translate.
    expect(shown.actions[0]!.label).toBe("Върви");
  });

  it("is the identity without a sidecar", () => {
    const base = state("first_take");
    expect(presentState(base, undefined).actions).toBe(base.actions);
  });
});
