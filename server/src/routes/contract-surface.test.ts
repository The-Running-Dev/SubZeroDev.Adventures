/**
 * The contract wire (#9, Stage 1). The unit half needs no database: the table is built from
 * the published contract, and `dispatch` is exercised against a recording store. The
 * integration half (`DATABASE_URL`, as in `api.test.ts`) drives `POST /v1/<operation>`
 * through the real app, ownership decorator included.
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";
import { Pool } from "pg";
import type { FastifyInstance } from "fastify";
import {
  loadPublishedContract,
  type ContractPackage,
} from "@subzerodev/service-contract";
import {
  SessionStoreError,
  type SessionStore,
} from "@the-running-dev/game-engine";
import { buildApp } from "../app.js";
import { resetContentEpochs } from "../content/reset.js";
import { ContentRefusal } from "../content/admission.js";
import { OwnershipError } from "../store/ownedStore.js";
import {
  ContractTableError,
  buildContractTable,
  dispatch,
  wireErrorFor,
} from "./contract-surface.js";

const contract = loadPublishedContract();

/** A deep copy the test may break without touching the shared contract object. */
function editable(): ContractPackage {
  return structuredClone(contract) as ContractPackage;
}

/** A store whose every method records its arguments and returns `result`. */
function recordingStore(result: unknown = "ok") {
  const calls: { method: string; args: unknown[] }[] = [];
  const store = new Proxy(
    {},
    {
      get:
        (_target, method) =>
        (...args: unknown[]) => {
          calls.push({ method: String(method), args });
          return Promise.resolve(result);
        },
    },
  ) as SessionStore;
  return { store, calls };
}

describe("contract table", () => {
  it("routes every published operation once", () => {
    const table = buildContractTable();
    expect([...table.rows.keys()].sort()).toEqual(
      contract.operations.map((row) => row.operation).sort(),
    );
  });

  it("refuses two operations on one path", () => {
    const broken = editable();
    (broken.operations[1] as { httpPath: string }).httpPath =
      broken.operations[0]!.httpPath;
    expect(() => buildContractTable(broken)).toThrow(ContractTableError);
  });

  it("refuses a row whose schema the contract does not carry", () => {
    const broken = editable();
    (broken.operations[0] as { requestShape: string }).requestShape =
      "urn:missing";
    expect(() => buildContractTable(broken)).toThrow(/does not carry/);
  });

  it("refuses a request narrowing it has no value for", () => {
    const broken = editable();
    (
      broken.operations[0] as unknown as {
        narrowings: { side: string; field: string }[];
      }
    ).narrowings = [{ side: "request", field: "nobodySuppliesThis" }];
    expect(() => buildContractTable(broken)).toThrow(/supplies no value/);
  });
});

describe("dispatch", () => {
  const table = buildContractTable();

  it("binds members positionally in the store method's order", async () => {
    const { store, calls } = recordingStore();
    await dispatch(table, store, "submit-action", {
      params: { amount: 2 },
      actionId: "a",
      sessionId: "s",
    });
    expect(calls).toEqual([
      { method: "submitAction", args: ["s", "a", { amount: 2 }] },
    ]);
  });

  it("keeps an omitted optional member in its slot", async () => {
    const { store, calls } = recordingStore();
    await dispatch(table, store, "preview-action", {
      sessionId: "s",
      actionId: "a",
    });
    expect(calls[0]!.args).toEqual(["s", "a", undefined]);
  });

  it("passes a single object parameter whole, with narrowed members supplied", async () => {
    const { store, calls } = recordingStore();
    await dispatch(table, store, "create-session", {
      campaignId: "c",
      audience: "ai",
    });
    expect(calls).toEqual([
      {
        method: "createSession",
        args: [{ campaignId: "c", audience: "player" }],
      },
    ]);
  });

  it("returns the store's result unprojected", async () => {
    const { store } = recordingStore({ saveId: "x", savedAtSeq: 3 });
    await expect(
      dispatch(table, store, "save-game", { sessionId: "s" }),
    ).resolves.toEqual({ saveId: "x", savedAtSeq: 3 });
  });
});

describe("wireErrorFor", () => {
  it("uses the contract's status for a code it maps", () => {
    expect(
      wireErrorFor(
        contract,
        new SessionStoreError("getScene", "unknown_session"),
      ),
    ).toEqual({ status: 404, code: "unknown_session" });
  });

  it("keeps this server's status for its own refusals", () => {
    expect(wireErrorFor(contract, new OwnershipError("getScene"))).toEqual({
      status: 403,
      code: "forbidden",
    });
    expect(
      wireErrorFor(
        contract,
        new ContentRefusal("createSession", "campaign_deleted"),
      ),
    ).toEqual({ status: 410, code: "campaign_deleted" });
  });

  it("answers a framework 4xx as malformed_payload and anything else as internal_failure", () => {
    expect(
      wireErrorFor(contract, Object.assign(new Error(), { statusCode: 415 })),
    ).toEqual({ status: 400, code: "malformed_payload" });
    expect(wireErrorFor(contract, new TypeError("boom"))).toEqual({
      status: 500,
      code: "internal_failure",
    });
  });
});

const databaseUrl = process.env.DATABASE_URL;
const describeIfDb = databaseUrl ? describe : describe.skip;

function cookieFrom(response: { headers: Record<string, unknown> }): string {
  const raw = response.headers["set-cookie"];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== "string")
    throw new Error("no Set-Cookie header in response");
  return value.split(";")[0]!;
}

describeIfDb("contract wire", () => {
  let pool: Pool;
  let app: FastifyInstance;

  beforeAll(async () => {
    pool = new Pool({ connectionString: databaseUrl });
  });

  afterAll(async () => {
    await pool.end();
  });

  afterEach(async () => {
    await app?.close();
  });

  beforeEach(async () => {
    await pool.query(
      "truncate content_sources, badges, achievements, auth_sessions, saves, sessions, players restart identity cascade",
    );
    await resetContentEpochs(pool);
    app = await buildApp(pool, {
      siteUrl: "http://localhost:5173",
      apiUrl: "http://localhost:8787",
    });
  });

  async function call(operation: string, payload: unknown, cookie?: string) {
    return app.inject({
      method: "POST",
      url: `/v1/${operation}`,
      payload: payload as Record<string, unknown>,
      ...(cookie ? { headers: { cookie } } : {}),
    });
  }

  async function newSession() {
    const response = await call("create-session", {
      campaignId: "what-would-lucifer-do",
    });
    expect(response.statusCode, response.body).toBe(200);
    return {
      cookie: cookieFrom(response),
      sessionId: (response.json() as { sessionId: string }).sessionId,
    };
  }

  it("creates a session and serves its scene to its owner only", async () => {
    const owner = await newSession();
    const scene = await call(
      "get-scene",
      { sessionId: owner.sessionId },
      owner.cookie,
    );
    expect(scene.statusCode, scene.body).toBe(200);

    const stranger = await newSession();
    const refused = await call(
      "get-scene",
      { sessionId: owner.sessionId },
      stranger.cookie,
    );
    expect(refused.statusCode).toBeGreaterThanOrEqual(400);
    const body = refused.json() as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(["code", "correlation"]);
    expect(refused.headers["x-correlation-id"]).toBe(body["correlation"]);
  });

  it("refuses a body the request schema does not admit", async () => {
    const { cookie, sessionId } = await newSession();
    const response = await call(
      "get-scene",
      { sessionId, extra: true },
      cookie,
    );
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ code: "malformed_payload" });
  });

  it("narrows the save response and deletes to null, bound to the caller's own profile", async () => {
    const { cookie, sessionId } = await newSession();
    const saved = await call("save-game", { sessionId }, cookie);
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json()).not.toHaveProperty("savedAtSeq");

    const other = await newSession();
    const foreign = await call(
      "list-saves",
      { profileId: "someone-else" },
      other.cookie,
    );
    expect(foreign.statusCode, foreign.body).toBe(200);
    expect(foreign.json()).toEqual([]);

    const listed = await call("list-saves", { profileId: "ignored" }, cookie);
    const saves = listed.json() as { saveId: string; savedAt: string }[];
    expect(saves).toHaveLength(1);

    const deleted = await call(
      "delete-save",
      {
        profileId: "ignored",
        saveId: saves[0]!.saveId,
        expectedSavedAt: saves[0]!.savedAt,
      },
      cookie,
    );
    expect(deleted.statusCode, deleted.body).toBe(200);
    expect(deleted.body).toBe("null");
  });

  it("routes POST only", async () => {
    const { cookie } = await newSession();
    const response = await app.inject({
      method: "GET",
      url: "/v1/list-campaigns",
      headers: { cookie },
    });
    expect(response.statusCode).toBe(404);
  });
});
