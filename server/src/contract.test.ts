/**
 * Asserts this server still matches the published service contract
 * (`@subzerodev/service-contract`, vendored in `vendor/` -- see issue #12/#13 for why:
 * nothing else would notice an operation renamed, dropped, or added on either side).
 *
 * `SERVED_STORE_METHODS` is exhaustive by construction: it types as a `Record` of every
 * `SessionStore` method but `deleteSession` (engine 0.20.0), which no route serves and the
 * vendored contract predates, so adding, removing, or renaming a `SessionStore`
 * method is a compile error here unless this object is updated to match -- that is the
 * static half of "the operations the server serves." `routes/session.ts`'s
 * `registerSessionRoutes` forwards every one of these directly to `request.store.<name>()`
 * (`store: SessionStore = demo.store`), so the keys of this object are exactly the store
 * methods reachable from that route registration, not a second, hand-maintained guess at
 * it. The dynamic half, below, is comparing that set against the contract package's own
 * `operations` -- so a contract bump that renames or drops an operation fails this test
 * even though nothing here changed.
 */
import { describe, expect, it } from "vitest";
import { loadPublishedContract } from "@subzerodev/service-contract";
import type { SessionStore } from "@the-running-dev/game-engine";
import { CONTRACT_OPERATIONS } from "../../shared/contract-operations.js";
import { buildContractTable } from "./routes/contract-surface.js";

const SERVED_STORE_METHODS: Record<
  Exclude<keyof SessionStore, "deleteSession">,
  true
> = {
  listCampaigns: true,
  getScene: true,
  getView: true,
  getStrings: true,
  listSaves: true,
  previewAction: true,
  createSession: true,
  resumeSession: true,
  submitAction: true,
  saveGame: true,
  loadGame: true,
  deleteSave: true,
  branchSession: true,
};

describe("service contract conformance", () => {
  it("serves exactly the operations the published contract declares", () => {
    const contract = loadPublishedContract();
    const contractMethods = contract.operations
      .map((operation) => operation.storeMethod)
      .sort();
    const servedMethods = Object.keys(SERVED_STORE_METHODS).sort();

    expect(servedMethods).toEqual(contractMethods);
  });

  // The browser's copy of the operation table (#9, Stage 2): it cannot load the contract
  // package itself, so this is where a drift between its copy and the server's table shows.
  it("matches the browser's operation bindings to the table the server routes from", () => {
    const table = buildContractTable();
    const served = [...table.rows.values()].map((bound) => ({
      operation: bound.row.operation,
      storeMethod: bound.row.storeMethod,
      parameters: bound.parameters,
    }));
    const byOperation = (a: { operation: string }, b: { operation: string }) =>
      a.operation.localeCompare(b.operation);
    expect([...CONTRACT_OPERATIONS].sort(byOperation)).toEqual(
      served.sort(byOperation),
    );
  });
});
