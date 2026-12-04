/**
 * Where `createServerDemo` (composition.ts) gets its campaign content from. Disk is the
 * default, not the only option -- the same shape as `identity/provider.ts`: an interface
 * everything outside this file depends on, with exactly one implementation here reading a
 * real filesystem, so composition.ts can be handed a different source (an in-memory one in
 * a test, or one backed by something other than a local disk) without composition.ts
 * itself changing (issue #12). `multi-source.ts` is the other implementation, fanning out
 * to several of these.
 */
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  digestManifestResolution,
  digestPortableCampaign,
  type PortableCampaign,
  type PortableCampaignAttachment,
} from "@the-running-dev/game-engine";
import {
  type PortableExtension,
  type PortableManifestWithExtensions,
} from "../../../shared/campaign-extension.js";

/** `entry.digest` (`sha-256:<hex>` over the canonical JSON, per the engine's graduated
 *  portable format) lets a source catch a manifest/file mismatch instead of silently
 *  serving a campaign that does not match what the manifest promised. */
async function readVerifiedCampaign(
  entry: { readonly file: string; readonly digest: string },
  readJson: <T>(path: string) => Promise<T>,
): Promise<PortableCampaign> {
  const portable = await readJson<PortableCampaign>(entry.file);
  const digest = digestPortableCampaign(portable);
  if (digest !== entry.digest) {
    throw new Error(
      `${entry.file}: fetched content does not match manifest digest (expected ${entry.digest}, got ${digest})`,
    );
  }
  return portable;
}

/** A manifest's `resolution` becomes a usable content identity only once every campaign it
 *  names has matched its own entry digest -- so this runs after `readVerifiedCampaign`, never
 *  in place of it. A missing resolution is refused like a wrong one: the recipe covers the
 *  ordered `{id, version, digest}` entries and the attachments, and a manifest without it
 *  claims no identity to verify. */
function verifyManifestResolution(
  manifest: PortableManifestWithExtensions,
): void {
  const resolution = digestManifestResolution(
    manifest.campaigns,
    manifest.attachments,
  );
  if (manifest.resolution !== resolution) {
    throw new Error(
      `manifest resolution does not match its verified campaign digests (expected ${manifest.resolution}, got ${resolution})`,
    );
  }
}

export interface LoadedContent {
  readonly campaigns: readonly PortableCampaign[];
  readonly extensions: readonly PortableExtension[];
  /** The manifest's published attachments (engine S141), passed to the registry build
   *  unchanged. Absent means none: a pasted payload carries no manifest to publish them. */
  readonly attachments?: readonly PortableCampaignAttachment[];
}

export interface CampaignSource {
  /** One combined fetch for campaigns and extensions -- not two separate methods, so a
   *  source fanning out to several origins (`multi-source.ts`) never fetches the same
   *  manifest twice for one refresh. */
  load(): Promise<LoadedContent>;
}

const here = dirname(fileURLToPath(import.meta.url));

/**
 * The same generated, committed JSON the browser fetches at runtime (CLAUDE.md, "Campaign
 * Content"), read off disk here instead of over HTTP.
 *
 * `dir`'s default is module-relative -- server/src/campaigns/source.ts -> ../../../public/campaigns
 * -- which holds for `npm run start`, for vitest, and for the Dockerfile's `dev` target,
 * since all three run this file from its source location. It does not hold once tsc emits
 * the module somewhere else, so the runtime image sets CAMPAIGNS_DIR to an absolute path
 * rather than arranging its layout to satisfy a relative one that is invisible from the
 * Dockerfile. See server/Dockerfile.
 */
export function createDiskCampaignSource(dir?: string): CampaignSource {
  const campaignsDir =
    dir ??
    process.env.CAMPAIGNS_DIR ??
    join(here, "..", "..", "..", "public", "campaigns");

  async function readJson<T>(fileName: string): Promise<T> {
    const raw = await readFile(join(campaignsDir, fileName), "utf8");
    return JSON.parse(raw) as T;
  }

  return {
    async load() {
      const manifest =
        await readJson<PortableManifestWithExtensions>("manifest.json");
      const campaigns = await Promise.all(
        manifest.campaigns.map((entry) =>
          readVerifiedCampaign(entry, readJson),
        ),
      );
      verifyManifestResolution(manifest);
      const extensions = await Promise.all(
        (manifest.extensions ?? []).map((fileName) =>
          readJson<PortableExtension>(fileName),
        ),
      );
      return {
        campaigns,
        extensions,
        attachments: manifest.attachments ?? [],
      };
    },
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Content published without a redeploy, fetched over HTTP -- the delivery half of issue
 * #27. Same interface as `createDiskCampaignSource`, so `composition.ts` and every route
 * downstream of it never learn which one they got.
 *
 * A **partial fetch throws.** One file 404ing (or timing out past its retries) must never
 * silently produce a smaller, perfectly-valid catalog -- that's #22's third failure mode,
 * the one validation cannot catch on its own, because a shorter catalog is not invalid, it
 * is merely wrong. `Promise.all` over every file's fetch gives that for free: any one
 * rejection fails the whole `load()`, and `ContentCell.refresh()` (content-cell.ts) is what
 * turns that into "the previous catalog keeps serving" rather than a partial swap.
 */
export function createHttpCampaignSource(
  baseUrl: string,
  options: {
    readonly timeoutMs?: number;
    readonly retries?: number;
    /** Defaults to the global `fetch` -- `campaigns/submissions.ts` passes
     *  `safe-fetch.ts`'s `safeFetch` here instead for a player-submitted URL, which is not
     *  a trusted operator's input the way every other caller of this function is. */
    readonly fetchImpl?: (
      url: string | URL,
      init: { readonly signal: AbortSignal },
    ) => Promise<Response>;
  } = {},
): CampaignSource {
  const base = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const retries = options.retries ?? 2;
  const doFetch = options.fetchImpl ?? fetch;

  async function fetchOnce(path: string): Promise<Response> {
    const response = await doFetch(new URL(path, base), {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok)
      throw new Error(`fetching ${path} returned ${response.status}`);
    return response;
  }

  async function fetchWithRetry(path: string): Promise<Response> {
    let lastError: unknown;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        return await fetchOnce(path);
      } catch (error) {
        lastError = error;
        if (attempt < retries) await sleep(200 * 2 ** attempt);
      }
    }
    throw new Error(
      `failed to fetch ${path} after ${retries + 1} attempt(s): ${String(lastError)}`,
    );
  }

  async function readJson<T>(path: string): Promise<T> {
    const response = await fetchWithRetry(path);
    return (await response.json()) as T;
  }

  return {
    async load() {
      const manifest =
        await readJson<PortableManifestWithExtensions>("manifest.json");
      const campaigns = await Promise.all(
        manifest.campaigns.map((entry) =>
          readVerifiedCampaign(entry, readJson),
        ),
      );
      verifyManifestResolution(manifest);
      const extensions = await Promise.all(
        (manifest.extensions ?? []).map((fileName) =>
          readJson<PortableExtension>(fileName),
        ),
      );
      return {
        campaigns,
        extensions,
        attachments: manifest.attachments ?? [],
      };
    },
  };
}
