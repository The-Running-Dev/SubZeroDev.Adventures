/**
 * The service contract's thirteen operations as the browser needs them: which `/v1` path
 * serves each `SessionStore` method, and the request members its arguments become, in the
 * order the method declares them. `null` means the method takes one object (create-session's
 * `CreateSessionConfig`) that is the whole body.
 *
 * The browser bundle does not carry `@subzerodev/service-contract` (it is a server
 * dependency), so this is a copy -- and a copy can drift. `server/src/contract.test.ts` pins
 * it to the published contract the server routes from, so a contract bump that renames an
 * operation or reorders a member fails there before the two sides disagree on the wire.
 */
import type { SessionStore } from "@the-running-dev/game-engine";

export interface ContractOperationBinding {
  readonly operation: string;
  readonly storeMethod: keyof SessionStore;
  readonly parameters: readonly string[] | null;
}

export const CONTRACT_OPERATIONS: readonly ContractOperationBinding[] = [
  {
    operation: "list-campaigns",
    storeMethod: "listCampaigns",
    parameters: ["profileId"],
  },
  {
    operation: "get-scene",
    storeMethod: "getScene",
    parameters: ["sessionId"],
  },
  { operation: "get-view", storeMethod: "getView", parameters: ["sessionId"] },
  {
    operation: "get-strings",
    storeMethod: "getStrings",
    parameters: ["sessionId"],
  },
  {
    operation: "list-saves",
    storeMethod: "listSaves",
    parameters: ["profileId"],
  },
  {
    operation: "preview-action",
    storeMethod: "previewAction",
    parameters: ["sessionId", "actionId", "params"],
  },
  {
    operation: "create-session",
    storeMethod: "createSession",
    parameters: null,
  },
  {
    operation: "resume-session",
    storeMethod: "resumeSession",
    parameters: ["sessionId"],
  },
  {
    operation: "submit-action",
    storeMethod: "submitAction",
    parameters: ["sessionId", "actionId", "params"],
  },
  {
    operation: "save-game",
    storeMethod: "saveGame",
    parameters: ["sessionId"],
  },
  { operation: "load-game", storeMethod: "loadGame", parameters: ["saveId"] },
  {
    operation: "delete-save",
    storeMethod: "deleteSave",
    parameters: ["profileId", "saveId", "expectedSavedAt"],
  },
  {
    operation: "branch-session",
    storeMethod: "branchSession",
    parameters: ["sessionId", "atActionCount"],
  },
];
