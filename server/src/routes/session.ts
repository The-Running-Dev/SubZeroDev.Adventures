/**
 * The `SessionStore` operations over this server's REST paths. Every handler re-dispatches
 * through the contract's operation table (`routes/contract-surface.ts`'s `dispatch`) -- the
 * same binding `POST /v1/<operation>` uses, so the two surfaces cannot call one operation
 * two ways -- and keeps only its own path, parameters, and response shape. Plus
 * `/api/campaigns`, `/api/me`, `/api/auth/logout`, and `/api/saves`, whose shapes the
 * contract has no operation for.
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import {
  canManageInviteRequests,
  type InviteRequestsConfig,
} from "../invite-requests.js";
import {
  SessionStoreError,
  type ActionParams,
} from "@the-running-dev/game-engine";
import type { ContentCell } from "../content-cell.js";
import { ContentRefusal } from "../content/admission.js";
import {
  catalogEntryOf,
  type CatalogEntry,
} from "../../../shared/campaign-registry.js";
import type { EntryRow } from "../content/epoch-store.js";
import type { Campaign } from "@the-running-dev/game-engine";
import { requirePrincipal, resolvePrincipal, logout } from "../principal.js";
import {
  OwnershipError,
  listedEntries,
  ownedStore,
  startableCatalog,
} from "../store/ownedStore.js";
import type { IdentityProvider } from "../identity/provider.js";
import {
  buildContractTable,
  dispatch,
  registerContractSurface,
} from "./contract-surface.js";
import { statusFor } from "./error-status.js";

/**
 * Authorization is the server's job, not the engine's -- `SessionStore.getScene(id)`
 * would succeed for anyone holding the id. Attaches a store decorated for the calling
 * principal (`store/ownedStore.ts`) so every route below reaches session/save data only
 * through a store that already enforces ownership, rather than through a check a route
 * has to remember to attach for itself.
 *
 * Resolves `cell.current().store` *inside* the handler, not once at registration -- a
 * refresh (#21) swaps the whole `ServerDemo`, engine included, and a request in flight
 * against the old engine would otherwise never see the swap.
 */
function attachStore(pool: Pool, cell: ContentCell) {
  return async (request: FastifyRequest): Promise<void> => {
    const demo = cell.current();
    request.store = ownedStore(
      demo.store,
      pool,
      request.principal.playerId,
      demo,
    );
  };
}

/** Another request may have removed the same record first, which is the outcome asked for. */
async function unlessGone(remove: () => Promise<unknown>): Promise<void> {
  try {
    await remove();
  } catch (error) {
    if (
      !(error instanceof SessionStoreError) ||
      (error.code !== "unknown_save" && error.code !== "unknown_session")
    )
      throw error;
  }
}

export function registerSessionRoutes(
  app: FastifyInstance,
  pool: Pool,
  cell: ContentCell,
  identityProviders: ReadonlyMap<string, IdentityProvider>,
  inviteRequests?: InviteRequestsConfig,
): void {
  const auth = requirePrincipal(pool);
  // Read-only: resolves an existing session but never mints a guest row, so a bare GET
  // from a crawler or a logged-out browser doesn't grow the `players` table.
  const resolve = resolvePrincipal(pool);
  const owned = attachStore(pool, cell);
  // Built before the listener binds: a contract this server cannot route fails startup.
  const table = buildContractTable();
  registerContractSurface(app, table, [auth, owned]);

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof OwnershipError) {
      reply.code(403);
      return reply.send({
        error: { operation: error.operation, code: "forbidden" },
      });
    }
    if (error instanceof ContentRefusal) {
      reply.code(error.status);
      return reply.send({
        error: { operation: error.operation, code: error.code },
      });
    }
    if (error instanceof SessionStoreError) {
      reply.code(statusFor(error.code));
      return reply.send({
        error: { operation: error.operation, code: error.code },
      });
    }
    // A framework-level error (malformed JSON, an empty body Fastify's parser rejects,
    // etc.) already carries its own `statusCode` -- respecting it here rather than always
    // answering 500 is what keeps a client error a 4xx instead of masquerading as a
    // server fault.
    const withStatus = error as { statusCode?: unknown };
    const status =
      typeof withStatus.statusCode === "number" ? withStatus.statusCode : 500;
    request.log.error(error);
    reply.code(status);
    return reply.send({
      error: { operation: "unknown", code: "internal_error" },
    });
  });

  // Hidden-unfiltered within what a viewer may access -- a hidden campaign is reachable via
  // a direct `?campaign=` link (composition.ts), and `BrowserDemo.findCampaign` is
  // synchronous, so the full accessible catalog including hidden entries has to be
  // prefetched here rather than resolved per lookup. `summaries` backs
  // `SessionStore.listCampaigns()`, which the contract requires to be synchronous too
  // (04-core.md) -- the browser's `RemoteSessionStore` cannot fetch it lazily, so it rides
  // along in the same response `createRemoteDemo` already awaits.
  //
  // Access-filtered per viewer since a submission tier exists: `resolve` never mints (a bare
  // GET stays anonymous rather than growing the `players` table), and the response now
  // varies by who's asking, so `Vary: Cookie` -- this was a plain public, cacheable GET
  // before and any intermediary caching it needs to know that changed.
  //
  // Built from the current publication after the request gate (engine plan 54, D4 §1): a
  // closed gate withholds everything but core, and an entry on an epoch this server cannot
  // run is listed as unavailable rather than dropped.
  app.get("/api/campaigns", { preHandler: resolve }, async (request, reply) => {
    const demo = cell.current();
    const playerId = request.principalOrNull?.playerId ?? null;
    const { entries, withheld } = await listedEntries(demo, playerId);
    const owned = (entry: EntryRow, campaign: CatalogEntry): CatalogEntry =>
      entry.provenance === null
        ? campaign
        : {
            ...campaign,
            mine: entry.provenance.ownerPlayerId === playerId,
            visibility: entry.provenance.visibility,
          };
    const available = await Promise.all(
      entries.map(async (entry) =>
        owned(entry, {
          ...catalogEntryOf(
            entry.registry.campaigns.get(entry.campaignId)!,
            entry.registry.strings,
            entry.catalog,
          ),
          offline:
            (await demo.bundleForEpoch(
              entry.campaignId,
              entry.campaignVersion,
            )) !== undefined,
        }),
      ),
    );
    const unavailable = withheld.map((entry) => {
      const { campaign, strings } = entry.epoch.stored.form;
      let listing: CatalogEntry;
      try {
        listing = catalogEntryOf(
          campaign as Campaign,
          new Map(Object.entries(strings)),
          entry.catalog,
        );
      } catch {
        // Content this server's kind cannot read: the catalog's own fields are all it has.
        listing = {
          campaignId: entry.campaignId,
          kindId: campaign.kindId,
          version: entry.campaignVersion,
          ...entry.catalog,
          statBounds: {},
          endingCount: 0,
        };
      }
      return owned(entry, {
        ...listing,
        offline: false,
        available: false,
        code: "campaign_version_unsupported",
      });
    });
    // The same narrowing `ownedStore.listCampaigns` (and so `POST /v1/list-campaigns`) applies,
    // here for a viewer who may be anonymous and so has no owned store.
    const catalog = await startableCatalog(demo.store, entries);
    reply.header("Vary", "Cookie");
    reply.header("Cache-Control", "private, no-cache");
    return {
      campaigns: [...available, ...unavailable],
      summaries: catalog.campaigns,
    };
  });

  // `signInProvider` is the name `/api/auth/:provider/start` is actually registered under
  // (identity/registry.ts), read here rather than assumed by the frontend -- issue #16.
  // There is only ever one configured provider today; `null` when none is.
  const signInProvider = identityProviders.keys().next().value ?? null;

  app.get("/api/me", { preHandler: resolve }, async (request) => {
    const principal = request.principalOrNull;
    const managesInvites =
      inviteRequests && principal
        ? await canManageInviteRequests(pool, inviteRequests, principal)
        : false;
    return {
      playerId: principal?.playerId ?? null,
      kind: principal?.kind ?? "anonymous",
      displayName: principal?.displayName ?? null,
      signInProvider,
      ...(inviteRequests?.intakeEnabled && { inviteRequestsEnabled: true }),
      ...(managesInvites && { canManageInviteRequests: true }),
    };
  });

  // Logout still needs `auth` (not `resolve`) -- there is nothing useful to log out of an
  // anonymous request, and requiring a real cookie here keeps the route's contract simple.
  app.post("/api/auth/logout", { preHandler: auth }, async (request, reply) => {
    await logout(pool, request, reply);
    return { ok: true };
  });

  // `resolve`, not `[auth, owned]`: an anonymous viewer has no saves and must not mint a guest
  // row to learn that, so the owned store is built here only once a principal exists.
  app.get("/api/saves", { preHandler: resolve }, async (request) => {
    const principal = request.principalOrNull;
    if (!principal) return { saves: [] };
    const demo = cell.current();
    const store = ownedStore(demo.store, pool, principal.playerId, demo);
    return {
      saves: await dispatch(table, store, "list-saves", {
        profileId: principal.playerId,
      }),
    };
  });

  app.delete(
    "/api/saves/:saveId",
    { preHandler: [auth, owned] },
    async (request, reply) => {
      const { saveId } = request.params as { saveId: string };
      // A DELETE may arrive without a body, and the precondition is not optional: without it
      // the engine cannot refuse a stale delete. Reading it unguarded answered a client
      // mistake with a 500 TypeError.
      const expectedSavedAt = (
        request.body as { expectedSavedAt?: unknown } | null | undefined
      )?.expectedSavedAt;
      if (typeof expectedSavedAt !== "string" || expectedSavedAt === "") {
        reply.code(400);
        return {
          error: { operation: "deleteSave", code: "missing_expected_saved_at" },
        };
      }
      await dispatch(table, request.store, "delete-save", {
        profileId: request.principal.playerId,
        saveId,
        expectedSavedAt,
      });
      return { ok: true };
    },
  );

  // A player erasing one story: every run and every save of it. Both go through the owned
  // store, saves first, so a failure part-way leaves something to delete again. Badges and
  // achievements are their own rows and stay.
  app.delete(
    "/api/campaigns/:campaignId/progress",
    { preHandler: [auth, owned] },
    async (request) => {
      const { campaignId } = request.params as { campaignId: string };
      const { playerId } = request.principal;
      for (const save of await request.store.listSaves(playerId)) {
        if (save.campaignId !== campaignId) continue;
        await unlessGone(() =>
          request.store.deleteSave(playerId, save.saveId, save.savedAt),
        );
      }
      const { rows } = await pool.query<{ session_id: string }>(
        `select session_id from sessions where profile_id = $1 and campaign_id = $2`,
        [playerId, campaignId],
      );
      for (const row of rows)
        await unlessGone(() =>
          request.store.deleteSession(row.session_id, playerId),
        );
      return { ok: true };
    },
  );

  // `[auth, owned]`, not just `auth` -- `owned` is what attaches a store decorated for the
  // access check `ownedStore.createSession` does (store/ownedStore.ts), so this creates
  // through `request.store` rather than reaching past the decorator to `cell.current().store`
  // directly, which would make that check dead code no request path ever reached. `audience`
  // and `profileId` are not read from the body: the table supplies the one, the owned store
  // binds the other.
  app.post("/api/sessions", { preHandler: [auth, owned] }, async (request) => {
    const body = request.body as { campaignId: string; seed?: string };
    return dispatch(table, request.store, "create-session", {
      campaignId: body.campaignId,
      ...(body.seed !== undefined ? { seed: body.seed } : {}),
    });
  });

  const sessionId = (request: FastifyRequest) =>
    (request.params as { id: string }).id;

  app.post(
    "/api/sessions/:id/resume",
    { preHandler: [auth, owned] },
    async (request) => {
      const id = sessionId(request);
      const scene = await dispatch(table, request.store, "resume-session", {
        sessionId: id,
      });
      return { sessionId: id, scene };
    },
  );

  for (const [path, operation] of [
    ["scene", "get-scene"],
    ["view", "get-view"],
    ["strings", "get-strings"],
  ] as const)
    app.get(
      `/api/sessions/:id/${path}`,
      { preHandler: [auth, owned] },
      async (request) =>
        dispatch(table, request.store, operation, {
          sessionId: sessionId(request),
        }),
    );

  for (const [path, operation] of [
    ["actions/preview", "preview-action"],
    ["actions", "submit-action"],
  ] as const)
    app.post(
      `/api/sessions/:id/${path}`,
      { preHandler: [auth, owned] },
      async (request) => {
        const body = request.body as {
          actionId: string;
          params?: ActionParams;
        };
        return dispatch(table, request.store, operation, {
          sessionId: sessionId(request),
          actionId: body.actionId,
          params: body.params,
        });
      },
    );

  // The REST response keeps `savedAtSeq`, which the contract narrows off its own wire only.
  app.post(
    "/api/sessions/:id/save",
    { preHandler: [auth, owned] },
    async (request) =>
      dispatch(table, request.store, "save-game", {
        sessionId: sessionId(request),
      }),
  );

  app.post(
    "/api/saves/:saveId/load",
    { preHandler: [auth, owned] },
    async (request) =>
      dispatch(table, request.store, "load-game", {
        saveId: (request.params as { saveId: string }).saveId,
      }),
  );

  // Wire field stays `atSeq` (not the store's own `atActionCount`) -- no reason to break
  // existing callers over an internal rename.
  app.post(
    "/api/sessions/:id/branch",
    { preHandler: [auth, owned] },
    async (request) => {
      const body = request.body as { atSeq: number };
      return dispatch(table, request.store, "branch-session", {
        sessionId: sessionId(request),
        atActionCount: body.atSeq,
      });
    },
  );
}
