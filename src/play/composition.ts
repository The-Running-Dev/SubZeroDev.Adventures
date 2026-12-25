import {
  createEngine,
  createInMemorySessionStore,
  digestManifestResolution,
  digestPortableCampaign,
  type CampaignSummary,
  type PortableCampaign,
  type PortableCampaignAttachment,
  type PortableManifest,
  SESSION_PERSISTENCE_CONFLICT,
  type SessionPersistence,
  type StoredSaveRecord,
  type SessionStore,
} from "@the-running-dev/game-engine";
import {
  buildCatalog,
  KINDS,
  type CatalogEntry,
  type StatBounds,
} from "../../shared/campaign-registry";
import {
  createContractSessionStore,
  createRemoteSessionStore,
  storeSurfaceFrom,
  type StoreSurface,
} from "./remote-store";
import { browserStorageAvailable } from "./onboarding";
// The router reads these before any play code loads, so they live in an engine-free module.
export { hasSeenOnboarding, markOnboardingSeen } from "./onboarding";

export type { StatBounds };
/** Alias retained so nothing downstream of the browser composition needs to change name. */
export type BrowserCampaign = CatalogEntry;

// The `SaveRecordStore` contract keys every operation by `saveId` (types.ts): `get`/`put`/
// `delete` must agree with each other, or a save written under one key is simply never
// found again by `loadGame`. A campaign->saveId index lives alongside it, under the same
// key prefix, so the UI can offer "resume" without the store contract growing a query it
// doesn't otherwise need.
function saveKey(saveId: string): string {
  return `subzerodev.play.save.v1.${saveId}`;
}

function campaignSaveIndexKey(campaignId: string): string {
  return `subzerodev.play.save.v1.index.${campaignId}`;
}

/** Exported for its race regression test (`composition.test.ts`); nothing else imports it. */
export function localPersistence(): SessionPersistence {
  const sessions = new Map();
  return {
    sessions: {
      async get(id) {
        return sessions.get(id);
      },
      async put(record) {
        sessions.set(record.sessionId, record);
      },
      async delete(id, expectedRevision) {
        if (sessions.get(id)?.revision !== expectedRevision) {
          const conflict = new Error(`session ${id} is gone or has moved on`);
          conflict.name = SESSION_PERSISTENCE_CONFLICT;
          throw conflict;
        }
        sessions.delete(id);
      },
    },
    saves: {
      async get(id) {
        const raw = localStorage.getItem(saveKey(id));
        return raw ? (JSON.parse(raw) as StoredSaveRecord) : undefined;
      },
      async put(record) {
        const supersededId = localStorage.getItem(
          campaignSaveIndexKey(record.campaignId),
        );
        localStorage.setItem(saveKey(record.saveId), JSON.stringify(record));
        localStorage.setItem(
          campaignSaveIndexKey(record.campaignId),
          record.saveId,
        );
        // Every autosave mints a fresh saveId (types.ts), so the previous full
        // record would otherwise sit in localStorage unreachable from the index.
        // Removed only after the new record and index are safely written, so a
        // failure here can never erase the only usable checkpoint.
        if (supersededId && supersededId !== record.saveId)
          localStorage.removeItem(saveKey(supersededId));
      },
      // Conditional, per the contract (`SaveRecordStore.delete`, 04-core §7.4): a record whose
      // `savedAt` no longer matches was rewritten since the caller read it, and stays. The read
      // and the removal run with no await between them (#74) -- `await this.get(id)` used to
      // yield first, so a put() for the same saveId could land in the gap and have its fresh
      // record and index entry erased when delete() resumed. localStorage is synchronous, so a
      // body with no await cannot interleave with put(), which has none either.
      async delete(id, expectedSavedAt) {
        const raw = localStorage.getItem(saveKey(id));
        if (!raw) return;
        const { campaignId, savedAt } = JSON.parse(raw) as StoredSaveRecord;
        if (savedAt !== expectedSavedAt) return;
        localStorage.removeItem(saveKey(id));
        if (localStorage.getItem(campaignSaveIndexKey(campaignId)) === id)
          localStorage.removeItem(campaignSaveIndexKey(campaignId));
      },
      // Local mode has no profile concept -- every record here is unprofiled (`put` is
      // always called with whatever `createLocalBrowserDemo`'s anonymous sessions produce,
      // and `createSession` never sets one below) -- so this satisfies `SaveRecordStore`
      // without ever matching anything. `findLocalSave`'s per-campaign index above remains
      // the resume query this composition actually uses locally.
      async listByProfile() {
        return [];
      },
    },
  };
}

/** The saveId of the most recent local save for a campaign, if any -- the resume affordance
 *  the `SaveRecordStore` contract has no query for, since it is keyed by saveId alone. Guarded
 *  the same way `browserStorageAvailable` is: storage can be absent or throw (private
 *  browsing, disabled cookies), and this is called unconditionally from render. */
export function findLocalSave(campaignId: string): string | undefined {
  if (!browserStorageAvailable()) return undefined;
  try {
    return localStorage.getItem(campaignSaveIndexKey(campaignId)) ?? undefined;
  } catch {
    return undefined;
  }
}

/**
 * A hidden campaign (`catalog.hidden`, `shared/campaign-registry.ts`) that doubles as the
 * landing experience: `PlayApp.tsx` auto-starts it in place of the disk shelf on a visitor's
 * first-ever load, the same way a `?campaign=` link auto-starts any other hidden campaign --
 * which is why `app/routes.tsx` keeps that one load on `PlayApp` rather than the library.
 * Its own "Skip" control (and simply playing it through) both mark it seen.
 */
export const GETTING_STARTED_CAMPAIGN_ID = "getting-started";

// SPIKE: campaigns are runtime-loaded JSON under /campaigns/, not compiled into the
// engine package. See plans/spike-notes.md. `base` matches Vite's `BASE_URL` so this
// resolves under a subpath deploy (`/play/`) the same way the rest of the site does.
async function fetchJson<T>(path: string): Promise<T> {
  const base = import.meta.env.BASE_URL;
  const response = await fetch(`${base}campaigns/${path}`);
  if (!response.ok)
    throw new Error(`Failed to load ${path}: ${response.status}`);
  return (await response.json()) as T;
}

/** One manifest read for the campaigns and the attachments it publishes -- the two must come
 *  from the same manifest, since an attachment names a campaign by `{id, version}`. */
async function loadPortableContent(): Promise<{
  readonly portables: readonly PortableCampaign[];
  readonly attachments: readonly PortableCampaignAttachment[];
}> {
  const manifest = await fetchJson<PortableManifest>("manifest.json");
  const portables = await Promise.all(
    manifest.campaigns.map(async (entry) => {
      const portable = await fetchJson<PortableCampaign>(entry.file);
      const digest = digestPortableCampaign(portable);
      if (digest !== entry.digest)
        throw new Error(
          `${entry.file}: fetched content does not match manifest digest (expected ${entry.digest}, got ${digest})`,
        );
      return portable;
    }),
  );
  // Only after every campaign matched its entry digest does the resolution identify anything.
  const resolution = digestManifestResolution(
    manifest.campaigns,
    manifest.attachments,
  );
  if (manifest.resolution !== resolution)
    throw new Error(
      `manifest resolution does not match its verified campaign digests (expected ${manifest.resolution}, got ${resolution})`,
    );
  return { portables, attachments: manifest.attachments ?? [] };
}

export interface BrowserDemo {
  readonly catalog: readonly BrowserCampaign[];
  /** Resolves any registered campaign, listed or hidden — the direct-link path for a hidden one. */
  findCampaign(campaignId: string): BrowserCampaign | undefined;
  /** The saveId of the most recent local save for a campaign, if any. */
  findLocalSave(campaignId: string): string | undefined;
  readonly store: SessionStore;
  /** Set only in remote mode -- gates the account chip and progress panel (PlayApp.tsx),
   *  which have nothing to talk to against `createLocalBrowserDemo`'s in-browser store. */
  readonly apiUrl?: string;
}

async function createLocalBrowserDemo(): Promise<BrowserDemo> {
  const { portables, attachments } = await loadPortableContent();
  const { registry, all } = buildCatalog(portables, [], attachments);

  return {
    catalog: Object.freeze(all.filter((campaign) => !campaign.hidden)),
    findCampaign: (campaignId) =>
      all.find((campaign) => campaign.campaignId === campaignId),
    findLocalSave,
    store: createInMemorySessionStore({
      engine: createEngine({ kinds: KINDS, registry }),
      registry,
      persistence:
        typeof localStorage === "undefined" || !browserStorageAvailable()
          ? undefined
          : localPersistence(),
    }),
  };
}

interface CampaignsResponse {
  campaigns: readonly CatalogEntry[];
  summaries: readonly CampaignSummary[];
}

/**
 * `BrowserDemo.findLocalSave()` is synchronous (`PlayApp.tsx` calls it during render) and
 * cannot become a network call, so the save index is resolved up front here rather than
 * queried lazily through `SessionStore.listSaves()`: `/api/campaigns` carries the catalog
 * projection *and* the raw `CampaignSummary[]` `createRemoteSessionStore` wraps as its own
 * (now-async) `listCampaigns()`, and the store's own `listSaves()` seeds the save index. The
 * index is a `let`, refreshed after every `saveGame` -- the one piece of remote state this
 * composition owns rather than delegating to `remote-store.ts`.
 */
/** `/api/saves` now serves the engine's own `listSaves` -- every save a profile has, sorted
 *  `savedAt` descending -- rather than a server-side query pre-collapsed to one row per
 *  campaign. This composition still only wants the resume affordance's "most recent save
 *  per campaign", so it collapses client-side: the first entry seen per `campaignId` wins,
 *  which is the most recent given the store's own sort order. */
function latestSaveIdByCampaign(
  saves: readonly { campaignId: string; saveId: string }[],
): Map<string, string> {
  const index = new Map<string, string>();
  for (const save of saves) {
    if (!index.has(save.campaignId)) index.set(save.campaignId, save.saveId);
  }
  return index;
}

async function createRemoteBrowserDemo(
  apiUrl: string,
  surface: StoreSurface,
): Promise<BrowserDemo> {
  const response = await fetch(`${apiUrl}/api/campaigns`, {
    credentials: "include",
  });
  if (!response.ok)
    throw new Error(`Failed to load the playable catalog: ${response.status}`);
  const { campaigns: all, summaries } =
    (await response.json()) as CampaignsResponse;

  const remoteStore =
    surface === "contract"
      ? createContractSessionStore(apiUrl)
      : createRemoteSessionStore(apiUrl, summaries);
  // The server binds every profileId to the signed-in player, on either surface, so the
  // one passed here is never read; it is a string only because list-saves requires one.
  const readSaveIndex = async () =>
    latestSaveIdByCampaign(await remoteStore.listSaves(""));

  let saveIndex = await readSaveIndex();
  const store: SessionStore = {
    ...remoteStore,
    saveGame: async (sessionId) => {
      const handle = await remoteStore.saveGame(sessionId);
      saveIndex = await readSaveIndex();
      return handle;
    },
  };

  return {
    catalog: Object.freeze(all.filter((campaign) => !campaign.hidden)),
    findCampaign: (campaignId) =>
      all.find((campaign) => campaign.campaignId === campaignId),
    findLocalSave: (campaignId) => saveIndex.get(campaignId),
    store,
    apiUrl,
  };
}

/** `surface` defaults to the build's `VITE_STORE_SURFACE` (`"contract"` for the `/v1` wire,
 *  REST otherwise); it only matters when `apiUrl` selects remote mode. */
export async function createBrowserDemo(
  apiUrl?: string,
  surface: StoreSurface = storeSurfaceFrom(
    import.meta.env.VITE_STORE_SURFACE as string | undefined,
  ),
): Promise<BrowserDemo> {
  return apiUrl
    ? createRemoteBrowserDemo(apiUrl, surface)
    : createLocalBrowserDemo();
}
