# Project Instructions

**Read `AGENTS.shared.md` completely before this file.** It holds the rules every repository using the kit shares, resolved from the `AGENTKIT_HOME` environment variable if set, else `.agent-kit` in the home directory.

## What This Project Is

**SubZeroDev.Adventures** — the standalone browser play surface for
[SubZeroDev Game Engine](https://github.com/The-Running-Dev/SubZeroDev.GameEngine) campaigns.
This is a **client repository**, not a spec repository: it has no `design/` folder, no
brief/design/contract/slices pipeline, and no canonical engine contract of its own. The
contract lives upstream; this repo consumes it across a repository boundary.

It was extracted from the engine repository's `site/play/` route (see
[`plans/`](../SubZeroDev.GameEngine/plans/spike-notes.md) there for the original W65 work).
The engine repository's `/play/` route may still exist for a transitional period — this repo
is the one going forward.

## Structure

```
engine/                 git submodule, the whole SubZeroDev.GameEngine repo, pinned by commit
  src/engine/            the npm package this site depends on (file:./engine/src/engine)
public/campaigns/       test-fixture campaign JSON, committed — see "Campaign content" below
src/
  main.tsx, index.css, site.css, shared.tsx    app shell
  play/                  the game itself: PlayApp.tsx, composition.ts, browser-client.ts, play.css
  start/                 `/start`: the getting-started page and the campaign-authoring wizard
  test/                  jsdom + real-browser test setup and shared assertion helpers
shared/                 code both compositions import — environment-neutral, no DOM, no Node
server/                 the hosted Node API: its own npm project, its own Dockerfile
frontend/               production static frontend Dockerfile, nginx config and HTTP tests
preview/                the preview static host — see "The Three Compose Files" below
docker-compose.yml      the deployment stack — see "The Three Compose Files" below
```

## The Engine Submodule — What Not to Forget

- **`engine/` is the whole engine repository**, not just its npm package — git cannot
  submodule a subdirectory. The package lives at `engine/src/engine`.
- **`engine/src/engine/dist/` is gitignored, same as upstream.** A fresh clone has no built
  engine, so `npm install` alone does not work. Run `npm run setup` first (or just
  `npm install` — it runs as a `prepare` script and builds the submodule automatically).
- **Bumping the submodule pin is a real dependency upgrade**, not a formality. After moving
  `engine/` to a new commit: rebuild it (`npm run setup`) and run the full `npm run check`
  gate — an engine change can change validation behavior or (per the browser-portability gate
  in `scripts/verify-build.mjs`) reintroduce a Node-only import into a browser bundle. It can
  also change the rendered UI enough to need new visual baselines — see "Visual Baselines"
  below. `npm run sync:campaigns` no longer reads the engine for campaign _content_, but the
  digest recipe it verifies against still comes from there, so a portable-format change is
  still a reason to re-run it and diff `public/campaigns/`.
- **The portable campaign format graduated out of spike status** (engine `0.6.0`):
  `fromPortable`, `digestPortableCampaign`, and the `Portable*` types are now real exports
  from `engine/src/engine/src/index.ts`, not disclaimed ones. `formatVersion` is `2`:
  `campaign.content` is a `kindId`-discriminated union instead of `unknown`, a manifest's
  `campaigns` entries carry `{file, id, version, digest}` instead of a bare filename, and
  `migration` moved from a sibling of `campaign` into the story-graph arm of the union. Both
  `server/src/campaigns/source.ts` and `src/play/composition.ts` verify each fetched
  campaign against its manifest entry's digest (`digestPortableCampaign`) before trusting it.

## Campaign Content

`public/campaigns/*.json` (13 campaigns + `manifest.json`) is **test-fixture content, not a
runtime source.** The deployed server's only campaign source is
[`The-Running-Dev/SubZeroDev.Adventures.Content`](https://github.com/The-Running-Dev/SubZeroDev.Adventures.Content)
(hardcoded in `server/src/deployment.ts`, served over GitHub Pages), and the deployed site always
sets `VITE_API_URL` so the browser never falls back to local files either (`src/play/composition.ts`).
What lives here backs `browser-client.test.ts`, `PlayApp.test.tsx` (both import these files as
fetch-stub fixtures), the visual-regression baselines, and `buildApp`'s disk-backed default
`campaignSource` (`server/src/app.ts`) that the rest of the server test suite runs against.

**What gates published content is in the Content repository, not here.** This repository's CI
used to verify `public/campaigns/` was not stale against the engine's exporter. That check was
removed deliberately when content moved out (issue #23), and nothing here replaces it. Its
replacement is the Content repository's Pages deploy (`.github/workflows/deploy.yml`): every
publish runs `test` (which builds the validated content registry), `export:content`,
`check:clean`, `validate:content` and `build:site`, and fails before deploying if any of them
fails. Its `Main` ruleset requires a pull request, so every content change is a diff before
players see it. The server still validates what it fetches and keeps the previous catalog on
failure, so a bad publish never replaces a good catalog.

It has **one runtime job**, added in 2026-09 (issue #53, decision log below): it is the
snapshot a deployment boots from when the _first_ build off the published source fails, so
unbuildable published content cannot exit the process before it binds a port. That is a
fallback, never a source — the running server serves the published content and nothing else,
and a boot that fell back says so through `ContentStatus.bootstrapFallback`/`lastError`. It
does mean a drifted fixture set is what a broken deployment shows until a refresh succeeds,
which is a reason to regenerate it when it drifts, not a reason to treat it as shipped
content.
Regenerate with:

```bash
npm run sync:campaigns
```

This reads `SubZeroDev.Adventures.Content` — the same published feed the deployed server's
only content source points at (`server/src/deployment.ts`) — verifying each fetched campaign
against its manifest entry's digest before writing it, and preserving the hand-authored
`getting-started.json` (see `scripts/sync-campaigns.mjs`'s header, and the decision log
below for why it no longer runs the engine's exporter). Nothing enforces that the result
stays in lockstep with the feed — it is a fixture snapshot, not shipped content, so it is
free to drift until a test actually needs the refresh. It was last taken on 2026-12-04, when
it matched the feed. Taking a refresh is a content review plus a visual-baseline regeneration,
so it is its own change. Diff the result after running it, update the tests that assert
fixture text, and regenerate the visual baselines (below) if rendered output changed.

## The Three Compose Files

There are three, they are independent, and none is an override layer over another. This
mirrors how `SubZeroDev.com` and `SubZeroDev.Blog/tools/blog-mcp` are laid out.

- **`docker-compose.yml` (root) is the deployment stack.** It pulls
  `ghcr.io/the-running-dev/adventures-api` and `adventures-web` and builds nothing.
  Manual Compose usage requires a `.env` beside it
  (copy `.env.example`) and the external `adventures-edge-upstream` network, which
  SubZeroDev.Platform's `adventures-edge` stack creates. TLS and public routing belong to
  the Cloudflare tunnel (`compose.tunnel.yaml`, `deploy/`), not to this file.
- **`server/docker-compose.yml` is the dev stack.** `build: context: ..` — the context is
  the repo root, because the image needs `engine/`, `shared/`, and `server/`. Its image is
  tagged `subzerodev-adventures-api:dev`, deliberately never the GHCR name.
- **`preview/docker-compose.yml` is the preview stack** — a Caddy static file server for
  the rapid UI loop (`docs/preview.md`), serving whatever `npm run deploy:preview` last
  uploaded to `/srv/adventures-preview`. It has no database and no API of its own: a
  preview build talks to the _deployed_ API, which is why that API needs `PREVIEW_ORIGINS`
  set before any of it works. Kept separate from the deployment stack because it serves
  unreviewed builds that never went through CI, and no arrangement of environment
  variables should be able to make the deployment stack serve one by accident.

```bash
docker compose -f server/docker-compose.yml up -d --build
```

The dev file says `command: serve` and `command: migrate`; the deployment file says only
`command: serve`. Those are `server/docker-entrypoint.sh`'s vocabulary, not paths — the
`dev` target reaches them via `tsx` from source and `runtime` via emitted JS in `dist/`, and
neither compose file knows which. Set `ADVENTURES_DB_PORT` if 5432 is already taken locally.

`MIGRATE_ON_START=true` makes `serve` apply pending migrations itself before it binds a port,
under a waiting Postgres advisory lock so concurrent starts take turns
(`server/src/migrate-on-start.ts`, issue #9 stage 3), and then run the maintenance sweep
(`server/src/maintenance.ts`) once. **The deployment stack sets it and has no `migrate`
service**: the API is the only thing that touches the schema, `/readyz` answers only once the
schema is current, and nothing orders against a sibling container. The dev stack does not set
it: its one-shot `migrate` container still runs migrations and the sweep before `api` starts,
which keeps the entrypoint's `migrate` command and `maintenance-cli.ts` alive. The API's probes are `/livez` (no
dependency, never touches Postgres), `/readyz` (Postgres answers within 2 seconds) and the
original `/healthz` (readiness plus the content status). `/readyz` is the one Platform's
edge probes.

Because `serve` migrates before it binds, and a rollback starts the previous image on the
migrated schema, every migration must leave the previous release working: expand now, contract
in a later release. `server/src/migrations-compat.test.ts` fails a migration that drops,
renames, retypes or tightens without a `-- contract:` line. See `docs/migrations.md`.

### What the Dockerfile's layout is actually protecting

`server/Dockerfile` reproduces the repository's directory structure inside the image rather
than flattening it, for two reasons that are easy to break and hard to diagnose:

- **The engine dependency is a symlink.** npm stores `file:` dependencies as a symlink
  whose target is relative to its own location. Moving either `server/node_modules` or
  `engine/src/engine` breaks it. (`--install-links` avoids symlinks, but the committed
  lockfile is a symlink-mode lockfile and `npm ci` rejects the mismatch.)
- **`shared/` and `server/` are siblings.** Node and tsc both resolve dependencies by
  walking `node_modules` up through a file's _ancestors_, so `server/node_modules` is never
  on `shared/campaign-registry.ts`'s path. The `build` and `dev` targets add
  `ln -s server/node_modules node_modules` for this; `.github/workflows/ci.yml` carries the
  same line for the same reason. The `runtime` target needs no symlink only because it puts
  `dist/` _under_ `server/`, making `server/node_modules` a genuine ancestor.

`public/campaigns/` **is** copied into both image targets, and both set `CAMPAIGNS_DIR` to
where it lands (`/app/public/campaigns`) rather than leaning on `createDiskCampaignSource`'s
relative default, which resolves differently from `src/` than from `dist/`. It is not a
content source there — it is the bootstrap snapshot (see "Campaign Content" and the decision
log). It was deliberately left out of the image before issue #53.

## Visual Baselines — The One Real Gotcha

`src/play/browser/__screenshots__/visual-baseline.browser.test.tsx/` holds 28 PNGs, one per
snapshot, all suffixed `chromium-linux`. Four states of `/play/`, the library home (`/`), and two of `/start`
(`src/start/`, whose fixtures live alongside `PlayApp`'s in `src/play/browser/fixtures.tsx`
rather than in a spec of their own — the screenshot directory is derived from the spec file's
name, and a second one would have to be registered in the config exclusion below _and_ twice
in the workflow further down), at four widths each. **CI runs on `ubuntu-latest` with
Playwright's managed Chromium** and that `-linux` set is the only baseline the repo maintains
— no `chromium-win32` or `chromium-darwin` set is committed. `vitest.browser.config.ts`
excludes `visual-baseline.browser.test.tsx` from the run on **any non-Linux host** (checked at
config load, in Node — the spec file itself also runs inside the real browser tab it tests
in, where there is no equivalent platform check), so running `npm run test:browser` natively
on Windows or macOS silently skips these specs instead of failing on baselines that don't
exist for that platform. Vitest suffixes a reference by _host_ platform and writes a fresh one
when none is found, so without that exclusion a non-Linux run both fails every visual spec and
leaves a full second baseline set in the working tree. That means a Windows or macOS
contributor gets no local visual-regression signal before pushing — the tradeoff for not
having to keep several baseline sets in sync — so treat CI as the first real check for a
visual change made off Linux.

If a UI change legitimately changes rendered output, regenerate the `chromium-linux` set from
Windows or macOS (there is no other set to regenerate) by running it inside a Linux container
so the pixels actually match what CI will compare against:

```bash
npm run baselines:update
```

That wraps the container invocation (`scripts/update-baselines-docker.mjs`) rather than
leaving it to be hand-typed, because two details in it are load-bearing and easy to get
wrong. **It uses a plain `node:24` image with `playwright install --with-deps`, not the
`mcr.microsoft.com/playwright` image** — that image's bundled Chromium renders text a few
pixels taller at every non-320px width than the Chromium `playwright install --with-deps`
downloads on `ubuntu-latest`, which is exactly the mismatch that broke this repo's first CI
run (baselines that passed locally under the Microsoft image failed in CI). And it shadows
both `node_modules` trees with anonymous volumes, so a bind-mounted `npm ci` cannot replace
the host checkout's Windows-native binaries with Linux ones.

Commit both the regenerated PNGs and the source change together — a screenshot diff with no
accompanying code change, or vice versa, is a review red flag.

If CI is the first thing to catch it, the **Update visual baselines** workflow
(`workflow_dispatch`) regenerates and commits the set back to the branch, rather than
handing back an artifact to copy in by hand.

For iterating on UI without pushing at all, see `docs/preview.md` — a tunnelled `npm run
dev` or `npm run deploy:preview` against the deployed API.

## The Identity Seam — A Contract Platform Is Building From

`SubZeroDev.Platform` is designing its own identity package by reading this repo's, not
in the abstract (`SubZeroDev.Platform` `design/90-decisions.md`,
The-Running-Dev/SubZeroDev.Platform#90). That only holds if these five properties keep
holding — they're about staying _readable as a contract_, a different goal from staying
correct, and one that can erode without any test failing. Check a change against these
before assuming server-side identity/session work is done:

- Adding a sign-in provider is a new file implementing `IdentityProvider`
  (`server/src/identity/provider.ts`), not a new design. `server/src/identity/oidc.ts` is
  the one provider today, fully generic — no vendor named in its code.
  `server/src/identity/dev.ts` is a second, deliberately fake one — a no-issuer localhost
  sign-in for `docs/preview.md`, opted into with `DEV_IDENTITY=1` and refused outright when
  `NODE_ENV=production`. It goes through the exact same `registry.ts` → `routes/identity.ts`
  → `upgradeViaIdentity` path a real provider does; nothing downstream of `IdentityProvider`
  can tell the two apart, which is the property worth protecting here.
- There is exactly one place a request becomes a player: `requirePrincipal`/
  `resolvePrincipal` in `server/src/principal.ts`. Nothing else mints or resolves one.
- No provider name (`github`, `supabase`, …) appears outside `server/src/identity/` or
  environment configuration — `server/src/identity/registry.ts` assembles providers from
  env vars, naming Supabase only in a comment. A grep for a vendor name landing in
  `principal.ts` or a route file is a regression, unless it's prose explaining history (as
  in `principal.ts`'s comments on the old GitHub-specific column).
- Nothing durable about a player's permissions or access is stored in the session cookie —
  it carries an opaque token; `auth_sessions` is looked up fresh on every request.
- Accounts are matched on `(provider, subject)` (`migrations/007_identities.sql`'s primary
  key), never on email — there is no email column on `identities`.
- Ownership is enforced at a store decorator (`server/src/store/ownedStore.ts`), not
  per-route — this was the one property that didn't hold as of issue #6; keep it that way
  rather than letting a new guarded route reach back for a per-route preHandler instead.

## User-Submitted Content

A signed-in player can submit their own campaign or extension (`/content`,
`server/src/routes/content.ts`) — playable by them immediately, privately; an admin's approval
(`routes/admin.ts`'s queue) is what makes it public. `content_sources` (migration 011) holds
both admin-curated rows (`owner_player_id null`, always `approved`/`public` — migration 013's
`content_sources_owner_shape` constraint enforces this in the schema) and player submissions.

- **Two tiers, two failure postures.** The trusted tier (builtin + admin rows,
  `campaigns/multi-source.ts`) stays exactly as fail-closed as before this feature existed: one
  bad admin source still aborts the whole refresh. The submission tier
  (`campaigns/submissions.ts`) is fail-open per row — `shared/campaign-registry.ts`'s
  `buildTieredCatalog` quarantines a colliding or broken submission and still publishes
  everything else, using a greedy incremental build (not two independent probes) so a
  collision _between_ two submissions — an unnamespaced string key each defines differently,
  say — is still attributed to a specific row.
- **A submitted extension may only extend a campaign its own author also submitted** — enforced
  in `campaigns/submissions.ts` — because `mergeExtensions` mutates its base campaign in place
  before validation, so there is no way to filter one per-viewer after the fact. Extending core
  content stays admin-only.
- **The engine's own `getStrings` has no per-campaign partition** — it returns the whole merged
  registry string table for any session. `ServerDemo.stringsFor` (`composition.ts`) and
  `ownedStore.getStrings` narrow that to the session's own campaign before it reaches a player,
  closing what would otherwise be every private submission's narrative text leaking to anyone
  with an active session.
- **Platform-wide aggregates read `ServerDemo.core`, never `.all`.** Badges, public profile
  stats, the leaderboard, and rarity/median baselines
  (`badges.ts`/`routes/profile.ts`/`ranking.ts`/`platform-baselines.ts`) are all scoped to core
  content — otherwise a player could shift their own badge eligibility, win "rarest ending" by
  construction, or farm the leaderboard by publishing their own campaign. `routes/stats.ts`'s
  `campaignsPlayed` is the one deliberate exception: a plain growing count, not a denominator or
  a score.
- **Player-submitted `url` sources go through `campaigns/safe-fetch.ts`**, not the plain global
  `fetch` an admin's URL source uses — https-only, refuses a resolved private/loopback/link-local
  address, no redirects, a capped response body. A DNS answer that changes between that check
  and the actual connect (rebinding) is a known, accepted gap — see the file's own header.

### Admin bootstrap

Admin access is `players.role = 'admin'` (migration 012), not an env var. The first admin (any
deployment) is granted once, out of band:

```bash
npm run grant-role --prefix server -- <provider> <subject> admin
```

or, against the deployed image directly: `docker compose run --rm api node
dist/server/src/grant-role-cli.js <provider> <subject>`. The target player must already exist
(have signed in at least once, so an `identities` row links them) — this does not mint one.
Every admin after the first is granted from the admin page itself
(`POST /api/admin/players/role`).

### Moving a member to another identity

When the issuer changes, a member's `identities` row has to move with it, or their next sign-in
links a pair nobody has seen and they land on a fresh guest. The rebind command moves the one
row and ends that player's sessions, in one transaction; the player, role and progress stay:

```bash
npm run rebind-identity --prefix server -- <from-provider> <from-subject> <to-provider> <to-subject> [--apply]
```

or `docker compose run --rm api node dist/server/src/rebind-identity-cli.js ...` against the
deployed image (only `DATABASE_URL` is needed). Without `--apply` it is a dry run that prints
the player id and how many sessions would end. It refuses — changing nothing — when the old
pair has no identity, when the new pair is already linked (it never merges two players), or when
the two pairs are the same. Stop `api` and take a backup first, so no sign-in races it and
there is a way back.

## House Conventions

- Windows host, projects under `D:\Dropbox\Projects\`. PowerShell Core for scripts.
- Metric units and Celsius throughout, including in comments, docs, and test fixtures.
- Raster assets as PNG or JPG. Not WebP.
- UTF-8, LF endings. Rewrite imported files to UTF-8 and check rendered punctuation —
  imported Markdown arrives CP1252 often enough to be worth looking at.
- Scripts run without interactive confirmation prompts. Destructive operations gate on an
  explicit `-Force`-style flag, not a prompt.
- **No AI attribution** — no `Co-Authored-By` naming an assistant, no "Generated with" footer,
  in commits or PR descriptions.
- **Stage explicitly, by named path.** Never `git add -A`, `git add .`, or a bare directory —
  `engine/` alone makes a broad add dangerous, since a stray `git add -A` inside a dirty
  submodule checkout can stage submodule-internal changes this repo does not own.
- **Never force-push or rewrite published history** on `main`.
- A repository with an established commit-message style keeps it. Match the log you are
  committing into rather than importing a convention from elsewhere.

### Why it is installed this way

#### 2026-12-20 — Invite requests alert the owner by email and Discord, and badge the Admin link

Context: a confirmed request waited in the admin queue until the owner happened to open the
admin page.

Chosen, by the owner: all three. The Admin link carries a count of waiting requests
(`GET /api/admin/invite-requests/pending`, polled every minute while signed in as the manager).
`server/src/invites/alerts.ts` sends an email (`INVITE_REQUESTS_NOTIFY_EMAIL`, through the existing
mailer) and a Discord message (`INVITE_REQUESTS_DISCORD_WEBHOOK`) when a request confirms, at most
one notice an hour. The bound is one conditional write on `invite_alert_state` (migration 025), so
a restart or a second process cannot send twice; `invite_requests.alerted_at` marks what a notice
covered, and the maintenance tick sends what the hour held back. If every channel fails the claim
is given back and the next tick retries. Notices carry a count and a link to `/?admin#invite-requests`,
never the requester's address. The webhook URL must match Discord's shape at startup, and the
message pings nobody (`allowed_mentions`).

Rejected: one notice per request (a burst of confirmations floods the owner, and intake's own hourly
cap is far above what one person reviews); a daily digest alone (a day's delay on the only moment a
requester is waiting); a push service of our own.

Known cost: the notice is only as reliable as Resend and Discord. A badge needs the page open, so it
is the fallback, not the alert. Recipients are one address today, like `INVITE_REQUESTS_OWNER`.

Reversibility: cheap. Unset the two variables; migration 025 is additive.

#### 2026-12-20 — The invitation service's secret comes from Platform's state, not a copy

Context: Platform's `identity-provider` root generates `invite_api_secret`, and Adventures needs it as
`PLATFORM_INVITES_SECRET`. Copying it into Portainer by hand, then into `STACK_SECRETS`, was a manual step
the owner refused, and it would also have left two copies to drift on a rotation.

Chosen, by the owner's request for no manual copy: `deploy/main.tf` reads Platform's state with
`data.terraform_remote_state.identity` (same R2 bucket, keys and state passphrase) and merges
`invite_api_secret` into the stack's `secrets`. The state is encrypted, so the `encryption` block gains
`remote_state_data_sources`. The value is sensitive in Platform's output and stays so here: never in
`production.tfvars.json`, never in `STACK_SECRETS` (the bootstrap skips the name). `r2_account_id` is a new
variable (CI: `TF_VAR_r2_account_id` from the `R2_ACCOUNT_ID` secret; `tofu.ps1` sets it from the same User
variable). Checked locally with OpenTofu 1.10.6: an encrypted state is readable through the data source with
the block and refused without it.

Rejected: writing the value into `STACK_SECRETS` from a script (GitHub secrets cannot be read back to merge
with, so the whole object would have to be rebuilt); a copy in the public settings file; a second secret
generated here and sent to Platform (Platform generates it, and one owner of the value is simpler).

Known cost: this root now depends on Platform's state: its plan fails until Platform has applied the
service, and Settings reads another root's encrypted state with the shared passphrase. A rotation on Platform
reaches Adventures at its next Settings run, which must be started by hand.

Reversibility: cheap. Drop the data source and the `merge`, and put the secret back in `STACK_SECRETS`.

#### 2026-12-20 — Settings apply on merge; the approval environment is removed

Context: the 2026-12-19 entry below put a manual approval between plan and apply, through the
`infrastructure-approval` environment with the owner as its reviewer. The owner found it unnecessary.

Chosen, by the owner: `.github/workflows/settings.yml` has no `Approve` job. When the plan has changes,
`Apply` runs the saved plan straight away, so merging to `main` is the approval and the pull request is where
a settings change is reviewed. Settings Bootstrap no longer creates `infrastructure-approval` or names a
reviewer. Environment names stay as they are. GitHub-ActionTemplates' shared `settings.yml` and
`settings-bootstrap.yml` drop the gate the same way (ActionTemplates PR 78).

Known cost: anyone who can push to `main`, or run **Settings** by hand, applies a settings change with
nothing after it. Today that is only the owner. A plan nobody expected, such as a first plan after the
bootstrap that is not empty, is applied rather than held.

Not done here: deleting the live `infrastructure-approval` environment. It goes once this change is on
`main`, since a run of the old workflow still waits on it.

Reversibility: cheap. Restore the `Approve` job and the environment with a reviewer.

#### 2026-12-20 — Invite approval is one click through Platform's invitation service

Context: the #170 queue took four manual steps per request: start review, run `invite` in the
Platform CLI, type its operation ID back, mark the email accepted. The owner found that far too
complicated and did not want a CLI in another repository to approve a request.

Chosen, by the owner: **Approve** and **Decline** icons. Approve is one conditional write,
`pending` to `inviting`, then a server-to-server call to Platform's invitation service
(SubZeroDev.Platform `workloads/identity-provider`), which creates the members-realm account,
derives the username from the address and sends the setup email. The request's key on Platform is
`adventures-invite-<id>`, so a double click, a second tab or Approve again on a stuck request
continues one invitation and never sends a second email; only **Resend** asks for another. The
claim stays even with one reviewer, because it is what makes a double click land on one row state.
Platform's answer is stored for display (`platform_state`, `platform_username`,
`platform_detail`, migration 024); Platform's own record is the truth. A refusal that started
nothing (bad address, Platform's daily cap) puts the request back to `pending`.

Rejected: calling Keycloak's admin API from Adventures (a user-management credential and Keycloak's
failure semantics in a consumer); open self-registration (no review); a separate claim step; a lease
on `inviting` that refuses a second click while the first is in flight (it would also refuse the
retry of a request whose first call died).

Known cost: Adventures holds `PLATFORM_INVITES_SECRET`, which can start up to Platform's daily cap of
member invitations if it leaks, and nothing else.

Reversibility: cheap. Unset the two variables and Approve answers 503; migration 024 is additive.

#### 2026-12-19 — Settings deploys run in CI, behind an approval

Superseded in part on 2026-12-20 (above): apply no longer waits for an approval.

Context: `deploy/` (OpenTofu) owns the stack's settings and secrets, the tunnel and DNS, and the
`production` environment, but only `deploy/tofu.ps1` on the owner's PC could apply it. CI deployed code and
nothing else, so every settings change needed that PC.

Chosen, by the owner: `.github/workflows/settings.yml` plans on a push to `main` that touches `deploy/`, and
applies the saved plan only after the owner approves the `infrastructure-approval` environment. The
credentials are `infrastructure` environment secrets, which admit only `main`; the stack's secrets are one
`STACK_SECRETS` JSON object. The run is GitHub-ActionTemplates' `tofu` action, and its GitHub writes use
one-hour tokens from the Infra dispatch GitHub App (one per owner, passed as ephemeral variables so a
saved plan keeps none), not a personal token. The owner chose that App over a dedicated one. Plain settings move to a committed `deploy/production.tfvars.json`, so a
settings change is a reviewed diff. State stays in R2. `tofu.ps1` stays as the local fallback and reads the
same committed file. The owner wanted no PC step, so `.github/workflows/settings-bootstrap.yml` sets it up
once: it creates the environments, copies the dispatch App's key from `production`, and reads the running
stack into `STACK_SECRETS` and the settings file. Only the eight provider credentials are pasted by hand.

Known cost: this repository now holds the Portainer, Cloudflare and R2 credentials, which `container.yml`'s
D38 note kept in Infra alone. Anyone who can push to `main` and approve the gate can change production's
DNS and stack. Today that is only the owner. The repository is public, so the settings file and the plan
logs are too; secrets stay sensitive in the plan and the `tofu` action masks each stack secret.

The dispatch App gains Administration, Environments, Secrets and Variables write and Contents read, and an
installation here, so every app environment that holds its key can now rewrite this repository's and Infra's
settings, not only start a deploy.

Rejected: a personal token for the GitHub provider (the owner declined it); a dedicated settings App (the
owner chose to extend the dispatch App instead); reusing `subzerodev-releases`; putting a reviewer on `production` (it would gate every code deploy in `container.yml`); planning
on pull requests (a branch would need the credentials); one approval-gated job that plans and applies (the
approval would come before anyone saw the plan).

Reversibility: cheap. Delete the workflow and the two environments; `tofu.ps1` still works.

#### 2026-12-09 — Session checkpoints persist in Postgres; the engine's world-graph-mvp is the D13 slice

Context: engine contract 20 §7.2 says a session record's `checkpoints` are history. Only a
live commit writes one, none is ever recomputed, and "an adapter stores the field and returns
it unchanged". The Postgres adapter dropped the field. So a session reloaded after a restart
captured only the checkpoints of entries committed since. `compareCheckpoints` then could not
show that a replay reaches the same state digests for the earlier entries. D13 needs exactly
that: a world-graph session played across a restart, captured and replayed.

Chosen: migration 022 adds a nullable `sessions.checkpoints jsonb`, and `persistence.ts`
reads and writes it beside `initialization`. NULL means none were recorded. There is no
backfill, because the engine never recomputes a checkpoint. `saves` gets no column, since the
save envelope carries no checkpoints (§10.2). `server/src/world-graph-slice.test.ts` hosts
the engine's own `world-graph-mvp`, published through `toPortable` with no local rules. It
plays the objective across a pool-and-runtime restart, captures the session, and replays it
to `compareCheckpoints` equal and the same player view. Reverting the read leaves only the
post-restart checkpoint, and the test fails.

Rejected: comparing only the replay verdict. It proves the actions replay, not that each
entry reproduces the state it committed live.

Reversibility: cheap. The column is additive, and an older release ignores it.

#### 2026-12-09 — GitHub Pages retired; the VPS is the only frontend host

Context: since the 2026-12-03 cutover, both images have deployed through `container.yml` and the
Infra repository's deploy workflow, and the frontend has been served from the VPS.
`deploy.yml` only built Pages when `FRONTEND_HOST` was not `vps`, so it had been skipped on every
push since. The Pages site still held the `adventures.subzerodev.com` custom domain.

Chosen: delete `deploy.yml`, the Pages site, the `github-pages` environment and the
`FRONTEND_HOST` variable. `container.yml` now always builds the frontend with
`VITE_ENABLE_PWA=true`, which `FRONTEND_HOST=vps` already produced. Roll the frontend back by
pinning an older `adventures-web` image (`docs/frontend-hosting.md`).

Rejected: keeping Pages as a cold rollback target. A Pages build from current `main` serves only
the root path, because the client-side redirect it needed was removed on 2026-12-03, so it was
not a working fallback anyway.

Not changed: the Content repository still publishes the campaign feed on GitHub Pages. That is a
different site and remains the server's content source.

Reversibility: moderate. It means restoring the workflow from history, re-creating the Pages site
with the custom domain, and pointing DNS back.

#### 2026-12-04 — Migrations are expand/contract, checked lexically in the server tests

Context: issue #26's last open box asks for a migration rule, so two API versions can run
against one schema. That situation already exists without blue-green. `MIGRATE_ON_START`
migrates before the new process binds. Migrations have no down step, so a rollback starts the
previous image on the newer schema. Six existing migrations (005, 007, 013, 015, 016, 020)
would have broken the release before them if it had run against them.

Chosen: a release's migrations may only expand. A contracting change ships in a later release,
once no release that uses the old shape can run, including the rollback target.
`server/src/migrations-compat.test.ts` runs in `npm test --prefix server`, so CI's server job
gates it. It strips comments and dollar-quoted bodies and flags drops, renames, retypes,
`set not null`, a `not null` column without a default, and a new constraint, unique index or
trigger on a table the file did not create. A file passes with a `-- contract: <reason>` line.
The six existing migrations are grandfathered in a closed list that refuses anything newer
than 021. `docs/migrations.md` owns the rule.

Rejected:

- Parsing SQL properly, with a parser dependency. It costs a dependency, and every migration
  here is plain DDL that the lexical check reads correctly.
- Running each migration against the previous release's test suite. It needs two checkouts
  and two builds per CI run, for a rule a reviewer can read off the diff.
- Rewriting the six old migrations. They have already run everywhere, and node-pg-migrate
  does not re-run a changed file.

Known gap: data rewrites (`update`, `delete`) and changed defaults are not judged. A reviewer
reads them.

Not done here: blue-green itself. That is the Infra repository's Cloudflare Tunnel and deploy
work, and #26 stays deferred by the owner.

Reversibility: cheap. It is one test file and one document.

#### 2026-11-29 — Player and admin extensions keep the `+ext` path

Context: the 2026-11-26 entry below left re-expressing player-submitted and admin-source
extensions as module plus attachment as a follow-up. They are not equivalent. An engine
attachment (`StoryGraphAttachment`, the engine's story-graph contract, 03 §1.1) appends one choice to one host
choice node, leading into a module whose ids are all prefixed `alias::` and which returns only
through its endings, each mapped to a host node. A `PortableExtension`
(`shared/campaign-extension.ts`) adds unprefixed nodes that `goto` base nodes directly, appends
choices to any number of base nodes, adds achievements to the base campaign, and overrides base
strings. An extension cannot be rewritten as an attachment in general.

Chosen: keep both. Published content (the trusted manifest's `attachments`) composes through the
engine and is stamped `+att`; player and admin extensions keep `mergeExtensions` and
`deriveVersion`, stamped `+ext`, with `extensions_digest` (migration 019). This is no longer a
follow-up.

Rejected: retiring extensions now. It would change the submission format and validation, the
admin paste and submission UI, and drop stored extension rows that have no attachment form, and
it would remove string overrides and base achievements from player content. Adventures has no
real users yet (the reason #26 is deferred), so nobody would benefit from the cut.

Known cost, retained: two composition paths and two version stamps. `mergeExtensions` reads
story-graph content across a boundary the engine does not contract, so an engine bump can
change it without a type error; its tests are the guard.

Revisit when player submissions see real use, or when the engine contracts a composition that
covers string overrides and base achievements.

#### 2026-11-26 — The trusted catalog composes manifest attachments; the hand-authored extension is retired

Context: engine 0.15.0 (S141) contracts published extensions as a module campaign plus a
`PortableManifest.attachments` entry, composed by `buildValidatedContentRegistry` and stamped
`<authored>+att.<12 hex>` on the host. The Content feed now publishes the getting-started side
quest that way, and this repository read only `manifest.extensions`, so the deployed catalog
dropped it.

Chosen: the browser local mode, both server sources and `sync:campaigns` pass the trusted
manifest's `attachments` through `buildCatalog` / `buildTieredCatalog` / `hydrateCatalog` to
the engine unchanged. Epoch keys and catalog entries use the registry's stamped version, since
that is the key the archive holds. `getting-started-extension.json` is replaced by the feed's
`getting-started-side-quest.json` and the manifest's attachment; the two `getting-started`
hosts share node ids, so the feed's attachment reaches the local one. `sync:campaigns` imports
`digestManifestResolution` from the package root, superseding the 2026-08-15 deep import.

Not changed: player-submitted and admin-source extensions still run through `mergeExtensions`
and `deriveVersion` (`+ext`). They stay that way by decision; see the 2026-11-29 entry above.

#### 2026-11-26 — The publisher refreshes the running catalog through a shared-secret route

Context: issue #21. The catalog was built once at boot, and an admin's Sync button
(`POST /api/admin/content/refresh`, #29) was the only way to rebuild it. Nothing told the
running server that the content repository had published, so new campaigns waited for a deploy
or for someone to press the button.

Chosen: `POST /api/content/refresh` (`server/src/routes/content-refresh.ts`), called by the
content repository's publish workflow with `Authorization: Bearer <CONTENT_REFRESH_SECRET>`. It
is service-to-service, not a principal: it never reaches `principal.ts`, mints no guest, and
the identity seam stays about players. The secret is hashed on both sides and compared with
`timingSafeEqual`. Unset is `503 not_configured`, the `routes/discussions.ts` posture; a value
under 32 characters fails the start (`deployment.ts`'s `parseContentRefreshSecret`). The
rebuild is the content cell's own `refresh()`: it publishes only a build that succeeded and
joins a refresh already in flight, so two publishes, or a publish overlapping a Sync, run one
rebuild. A failed rebuild answers `502`, unlike the admin route's `200 { ok: false }`, because a
red publish run is the only place anyone will see it.

Rejected: polling the sources on a timer (the issue rules it out: a timer either lags a
publish or spends rebuilds on nothing); a player account with the admin role
for the workflow (makes a CI job a principal and puts a session credential in a workflow
secret); a webhook signature (HMAC over the body) — there is no body worth signing, and the
caller is ours.

One process today (`docker-compose.yml` runs one `adventures-api`). Under replicas a call
reaches one process; fanning it out is #9's.

Reversibility: cheap — unsetting `CONTENT_REFRESH_SECRET` turns the trigger off, and the route
is one registration in `app.ts`.

#### 2026-11-01 — Session capture: report and fault triggers, opt-in fault consent, 30 days, owner reads the full fixture

Context: engine spec 08 makes a played session a `ReplayFixture` (`SessionLayer.captureSession`)
and leaves four obligations to the host (08 §8): lawful basis and consent, the
capture-to-account mapping, retention, and access control. The engine is pinned at the commit
that ships it. `docs/session-capture.md` is the design; `server/src/captures/store.ts` and
`server/src/routes/captures.ts` are the code.

Chosen, by the owner:

- **Triggers:** a player's report (`POST /api/sessions/:id/capture`), an admin acting on one
  (`POST /api/admin/captures`), and automatic capture on an `error`-severity event, at most once
  per session.
- **Consent:** a report carries it in the request (`consent: true`, else `400
consent_required`); fault capture is an opt-in account setting, off by default, recorded as
  `players.fault_capture_consented_at`.
- **Retention:** 30 days, `CAPTURE_RETENTION_DAYS` (1 to 3650), filtered on every read and swept
  by the maintenance tick.
- **Access:** admins and the capture's owner. **The owner gets the full fixture, seed
  included — a deliberate departure from 08 §2.1**, which notes that the seed lets a player
  predict draws. The owner already holds the history the fixture replays, and a player asking
  for their own data back gets all of it.

The mapping is `session_captures.player_id`, beside the fixture, never inside it. Deletion
reaches captures four ways: on request, the account's cascade, an account merge (repointed, like
every player-owned table), and `content/deletion.ts`'s purge. Promotion to the engine's corpus
stays manual (08 §7).

Rejected: report-only (no evidence for a fault nobody reports); fault capture on by default (a
background capture of every faulting player's history, with nothing they agreed to); a redacted
owner download without the seed (the owner can already see every draw's outcome, so hiding the
seed buys little and costs the player a fixture that does not replay); admins only (a player
could not get their own report back).

Reversibility: cheap for the window and the access rule; the consent column and table are
additive. Withdrawing the owner download is a route change, but a fixture already downloaded
stays downloaded.

#### 2026-10-29 — The external deletion ledger is a second Postgres, `ledger-db`

Context: engine plan 54 (D3 §5.4) requires every permanent content deletion to be copied to a
ledger that a restore of the main database cannot roll back. The reconciler re-applies it at
boot and after a restore, and nothing but core content is served until it has. Without a
ledger, restoring a backup taken before a deletion would quietly bring the content back.
Chosen: a second Postgres service, `ledger-db`, on its own volume (`adventures-ledger`), on
`adventures-internal` only. It is reached through the `pg` client the server already
depends on, so it adds no dependency (`server/src/content/ledger.ts`, `LEDGER_DATABASE_URL`).
It holds one append-only, contentless table, which the API creates on first use. An unset
URL gives a ledger that cannot be reached, so the server serves core content only. The
in-memory ledger exists for tests alone.
Rejected:

- A table in the main database: a restore would roll it back along with the deletion, which
  defeats the point.
- An object store: it adds a dependency, credentials and a provider this stack does not use yet.
- A file on a volume: no idempotent append, and too easily backed up or restored together with
  the database.
  Reversibility: moderate. `ExternalLedger` has three methods, so another store is a new
  implementation plus a one-off copy of the entries. Never restore `adventures-ledger` together
  with `adventures-db`.

#### 2026-10-25 — The session store is bounded by `SESSION_CACHE_LIMIT`, sized from adapter counters

Context: the engine's `createInMemorySessionStore` is unbounded unless the host passes
`sessionCacheLimit`, and this server never did, so every session a process had touched stayed
in memory until restart. Postgres is the source of truth, so an evicted session costs one read.
Chosen: `SESSION_CACHE_LIMIT`, validated at startup by `server/src/deployment.ts`, with a
provisional default of 1000 until production numbers exist. The Postgres adapter counts cache
misses, writes and blob bytes (last, max, total); `buildApp` owns one set per process, shared
across content refreshes, and the admin status response reports it with the limit.
Rejected: staying unbounded behind the container memory limit (the failure is an OOM kill,
not a slower read); publishing the counters on `/healthz` (they track live traffic, which an
anonymous caller has no reason to poll); engine-side gauges such as the cached-session count,
which would change the engine's event-channel contract and are that repository's decision.
Reversibility: cheap — unset the variable for the default; the counters are additive fields.

#### 2026-10-27 — Persist recorded initialization outside the game-state blob

Context: GameEngine #602 makes branching replay the session's recorded initialization,
including the profile data used at creation. Adventures' PostgreSQL adapter must retain
that host-owned input across a restart and through saves, rather than consulting the
player's current profile.

Chosen: pin the merged engine contract and add nullable `initialization jsonb` columns to
`sessions` and `saves`. SQL NULL remains an absent wrapper for legacy records; JSON `{}`
records a known initialization without profile data. Reads, writes and save listings
preserve this distinction. No backfill or empty-object default can recover unknown inputs.
Game-state blobs, save formats and replay goldens stay unchanged.

Rejected: putting initialization into the serialized game state, or treating old records as
known-empty. Both lose the engine's distinction between reproducible input and ambiguous
legacy history. The latter would bypass its fail-closed branch guard for profiled kinds.

Reversibility: the additive columns can remain unused by an older application, but writes
from that application cannot preserve recorded initialization. Deploy migration 018 before
this adapter; do not claim old writers preserve the new replay guarantee.

#### 2026-09-21 — Dropped the local "Agent Working Agreement" restatement; rely on the live kit pointer alone

Context: `/sync` brought the machine-wide kit checkout from commit `5095a55c` to `e4e99557`
(427 commits, tag `v2026.09.20`), including new mechanisms in `AGENTS.shared.md` — Handoff
mode, session-transfer blocks, vendor-alias/command routing, budget discipline — none of
which reached this repo, because that file is never copied here; it is read live through the
pointer at the top of this file. The only thing actually stale was this file's own "Agent
Working Agreement" section: a partial copy of `AGENTS.shared.md` merged in at the 2026-08-13
install, frozen at that commit, and already missing everything the kit gained since.

Chosen: delete the section outright and rely solely on the live pointer to
`AGENTS.shared.md` for Safe start, Model and effort, Hard rules, Third-party text, Single
ownership, Verification, Working with me, Git and delivery, and Tracking work — none of it
had repo-specific content, so nothing here needed a local home. What did belong to this
repo specifically — Decision logging's redirect to this section, since there is no
`design/90-decisions.md` here — moved to sit directly under "House Conventions" instead.

Rejected: re-merging the current shared sections into a refreshed local copy (recreates the
exact problem — a second copy that starts drifting again the moment the kit's next release
ships); leaving the stale copy as-is (guarantees a future reader trusts an 427-commit-old
partial restatement over the live file sitting one link away).

Reversibility: cheap — the pointer at the top of this file is the only dependency, and nothing
downstream referenced the removed section's own subheadings.

#### 2026-09-19 — Offline histories retain runtime bytes and synchronize into a personal archive

Context: the frontend handoff requires real offline gameplay, durable recovery and
server replay without changing deterministic identity or trusting competitive results.
Chosen: reuse portable format 2, resolved content digests and serialized engine action
logs; retain a self-contained engine snapshot in git and IndexedDB; enforce ownership,
server-issued lineage UUIDs and transactional idempotent receipts. The
[offline protocol](docs/offline-play.md) owns the support matrix, compatibility and
eligibility rules. No new package dependency; the existing build tool freezes the module.
Rejected: service-worker API caching, automatic remote-to-local fallback after a timeout,
current-engine replay of historical runs, and counting offline results in competitive
online aggregates. None can establish the required history or timing guarantees.
Reversibility: expensive for stored histories; retain each published runtime and protocol.

#### 2026-09-19 — PWA caches build assets and waits for explicit updates

Context: remote sessions and the campaign catalog are principal-dependent; installing
an application must not imply offline gameplay or interrupt a running session.
Chosen: build-generated static allowlist, bundled EN/BG catalogs, confirmation before
activation, and no activation with multiple tabs. Registration follows the verified VPS
cutover flag. Retain older shell caches until runtime references can be tracked.
Rejected: generic API caching, background mutation replay and automatic skipWaiting.
Reversibility: cheap

#### 2026-09-19 — Frontend container uses the existing API GitOps deployment

Context: the owner selected the existing VPS and Portainer deployment instead of the
proposed Cloudflare Pages migration.

Chosen: `nginx:alpine` serving the Vite output, the same release shape
`SubZeroDev.com/Dockerfile` already uses across the estate — a base image, the built
tree, and one `conf.d/default.conf`. Publish it through the API's existing GHCR workflow
and redeploy the same root Compose stack with the existing webhook. Wait for both image
builds and test the actual frontend container before publication. TLS remains at the
existing proxy-net reverse proxy. The [hosting runbook](docs/frontend-hosting.md) owns
cutover and rollback.

Rejected: Cloudflare Pages (unnecessary second hosting system), a separate frontend
webhook (can redeploy before the other image exists), and a blanket index.html fallback
(hides missing resources). Also rejected: Caddy, which this change replaced. It was
picked because `preview/` already runs it, but `preview/` is a dev-only static host that
serves whatever was last uploaded — it is not the estate's deployment pattern, and
SubZeroDev.com's published site is. Two static servers in one repository is two syntaxes
to keep a hosting contract in, and the Caddy runtime needed `setcap -r /usr/bin/caddy`
purely because its base binary requests a capability `cap_drop: ALL` then refuses to
grant. nginx needs no such removal; it costs two tmpfs mounts instead, for the pid file
and request temp directories. No npm runtime dependency is added either way.

Known and retained: `preview/` still runs Caddy. It is a separate, pre-existing, dev-only
stack with no deployment role, so it was left alone rather than churned inside this
change.
Reversibility: cheap — pin the frontend image independently; GitHub Pages compatibility
remains until the live host has passed verification.

#### 2026-09-19 — `sync:campaigns` reads the published feed, not the engine

Context: the script was broken at the current engine pin — it shells out to
`npm run export:campaigns` in the submodule, and that script no longer exists. Not a rename:
the engine retired its own play surface and then removed the published campaign builders from
the package root, and `engine/src/engine/src/index.ts` now says outright that
"Adventures.Content owns the source and publication of published campaigns." There is nothing
left in the submodule to export from, so the only question was where the fixtures come from
now.

Chosen: fetch them from `SubZeroDev.Adventures.Content` over the same GitHub Pages URL
`createPublishedCampaignSource` (`server/src/deployment.ts`) reads, verifying each campaign
against its manifest entry's `digest` and the manifest against its own `resolution` before
anything is written — all three checks fire before the wholesale `rm`, so a bad feed leaves
the existing snapshot on disk. Everything downstream of the fetch is unchanged: the
hand-authored `getting-started` pair still survives the rebuild, the manifest is still patched
to describe what is actually on disk, and the deep import the 2026-08-15 entry below argues
for still does the recomputation. That keeps the diff to the _source_ of the bytes, which is
the only thing that actually changed.

Rejected: retiring the script and declaring `public/campaigns/` hand-maintained (it is a
fixture set _and_ the deployment's bootstrap snapshot, and "regenerate it when it drifts" is
advice with nothing behind it once the regenerator is gone); vendoring the content repository
as a second submodule (a whole checkout, a pin to bump, and a second thing to keep in step,
to read twelve JSON files this repo only reads at author time); pointing it at the content
repository's raw GitHub URLs instead of the published feed (the feed is what the server
actually consumes, so reading anything else would make the fixtures a snapshot of something
no deployment sees).

Known and retained: fixing the script does not refresh the snapshot, and running it now
produces real drift — 12 published campaigns against this repo's 10, plus content changes to
five shared ones. Taking that refresh means reviewing new campaign content and regenerating
all 24 visual baselines, so it is deliberately left as its own change.

Reversibility: cheap — the script is self-contained and the feed URL is one constant.

#### 2026-09-19 — Query and locale foundations before feature redesign

Context: the approved frontend handoff requires shared ordinary server data and English/
Bulgarian UI ownership before redesigned screens ship.

Chosen: TanStack Query for server reads with account-scoped keys, cancellation and explicit
invalidation; i18next/react-i18next for namespaced, interpolated/pluralized local catalogs.
Both catalogs ship in the bundle. Existing gameplay/session execution remains independent.
Feature copy and the visible shell switcher ship with their specified later feature PRs.

Rejected: more per-component fetch effects (repeat cache/invalidation logic), hand-built
bilingual branches (no reliable plural/fallback/parity mechanism), and remote-only catalog
loading (would make language switching depend on networking).

Reversibility: expensive — shared hooks and localized feature components depend on these APIs.

#### 2026-09-19 — React Router library and a persistent application shell

Context: internal anchors unloaded the document and each page reconstructed its theme,
header and identity. The approved frontend/PWA handoff requires routing first.

Chosen: `react-router` in declarative library mode, with lazy routes beneath one shell;
shared theme and account providers outlive route transitions. GitHub Pages URL repair
remained until the hosting migration was verified, and was removed on 2026-12-03 once it was.

Rejected: hand-written history dispatch (duplicates routing and link semantics), hash URLs
(changes existing links), and a framework/SSR conversion (outside the approved scope).

Reversibility: expensive — pages now consume the shared shell and router context.

#### 2026-09-06 — The image ships `public/campaigns/` as a bootstrap snapshot, and the deployed wiring moved to `deployment.ts`

Context: a string-key collision between two campaigns in `SubZeroDev.Adventures.Content`
failed catalog validation, and the deployed API crash-looped at boot — `content-cell.ts`'s
`ready` throws when it is handed no `fallbackBuild`, `app.ts` only builds one when
`bootstrapSource` is set, and `index.ts` never set it, despite comments in both files saying
it did. Under `restart: unless-stopped` that is the exact crash loop issue #22 was closed to
prevent, with the admin API that could have removed the bad source never coming up. The
protection had been designed, documented, and left unwired.

Chosen: copy `public/campaigns/` into both image targets with `CAMPAIGNS_DIR` pointing at it,
and pass it as `bootstrapSource`. The deployed content sources moved out of `index.ts` into
`server/src/deployment.ts` so `deployment.test.ts` can assert the bootstrap source is passed
_and_ that it loads into a valid catalog — a present-but-unloadable snapshot fails one line
later than no snapshot at all. `index.ts` keeps its issue #12 role as the only reader of
`process.env`; `deployment.ts` takes those values as parameters.

Rejected: booting on an empty catalog (keeps the image content-free and keeps "what you see
is what the sources say" honest, but turns a content outage into a site that looks empty
rather than stale, and an empty catalog is a state no route was written against); keeping the
fail-closed posture and deleting the two comments that promise otherwise (defensible for a
server that genuinely cannot do its job, but the job it cannot do is _serving campaigns_ —
the admin, identity, and health surfaces are fine, and one of them is the recovery path);
leaving the fixture set out and shipping a separate purpose-built snapshot (a second content
set to keep current, with the same drift problem and none of the existing test coverage).

Known and retained: what boots is a fixture snapshot that nothing forces to stay in step with
published content, so a fallback boot can serve stale campaigns. `bootstrapFallback` and
`lastError` on the admin status page are what distinguish it, and `npm run sync:campaigns`
is what refreshes it.

Reversibility: cheap — three `COPY`/`ENV` lines in `server/Dockerfile` and one field in
`deploymentConfig`.

#### 2026-08-15 — `sync:campaigns` deep-imports the engine's unexported `digestManifestResolution`

Context: the script splices the hand-authored `getting-started` campaign back into the
manifest the engine's exporter just wrote, which invalidates that manifest's `resolution` —
a digest over the ordered `{id, version}` list (`portable/format.ts`'s own doc comment), so
adding a campaign changes it by definition. Leaving the exporter's value publishes a
10-campaign manifest under a 9-campaign digest. `digestManifestResolution` is deliberately
absent from `engine/src/engine/src/index.ts`'s public surface, which names it author-time-only.

Chosen: import it by relative path from the built submodule
(`../engine/src/engine/dist/portable/digest.js`), the same way the engine's own
`scripts/export-campaigns.ts` reaches it and for the same reason — this script is author-time
tooling too. It adds no precondition: the public `digestPortableCampaign` import already
resolves into `dist/`, so `npm run setup` was required either way.

Rejected: restating the recipe locally (a second copy of "sha-256 over the canonical ordered
`{id, version}` list", free to drift from the one the manifest's own contract names — and
"reference, never restate" exists for exactly this); leaving `resolution` stale and
documenting that nothing in this repo reads it (true today, but it makes the committed
fixture disagree with the format it claims to be in, and the next reader has to rediscover
that the mismatch is deliberate).

Reversibility: cheap — the fallback is the rejected local restatement, or asking upstream to
export it.

#### 2026-08-13 — `/start` and the authoring wizard validate through `hydrateCatalog`

Context: the wizard has to tell an author whether their draft is a legal campaign, on every
edit. The obvious-looking entry points are not validators: `fromPortable` states in its own
header that it validates nothing, and `digestPortableCampaign` is a sha-256 over canonical
JSON, so it answers "did this change?" and never "is this correct?". The real validator is
`buildValidatedContentRegistry`, and the only non-throwing wrapper around it was
`hydrateCatalog`, private to `shared/campaign-registry.ts`.

Chosen: export `hydrateCatalog` and route the wizard through it, carrying the engine's own
`ValidationError[]`/`ValidationWarning[]` on the result instead of only the flattened string
existing callers read. That makes the wizard fail on exactly what `/api/content` will fail on,
since `buildTieredCatalog` reaches the same function. `digestPortableCampaign` is still used,
for what it is actually for: deciding when the playtest runtime is stale and when a validation
result is still current.

Rejected: a wizard-local validator (a second opinion about what a campaign is, guaranteed to
drift from the server's — and the exact thing routing through the engine avoids); gating each
step on validity (a story graph is invalid for most of its authoring life, and classifying
which errors are "expected at this step" rebuilds that second validator by the back door — so
validation runs continuously and only playtest and submit are gated on it).

Reversibility: cheap for the export; expensive to unpick if a second validator is ever written
against it, which is the outcome this exists to prevent.

#### 2026-08-13 — The wizard's draft is browser-local, and submits down the existing route

Context: an author needs their work to survive a reload, and a finished campaign needs to
reach the review queue.

Chosen: `localStorage` under `subzerodev.play.draft.v1`, read as lazy initial state (not in a
mount effect — see `Wizard.tsx`'s note on the clobber that cost an author their draft), and
submitted as a `{kind: "pasted"}` `POST /api/content` — the same request `MyContent.tsx`'s
paste form already sends. No new server route, so an authored campaign inherits the submission
tier's fail-open quarantine and the admin review queue exactly as a pasted one does.

Rejected: server-side draft persistence (`content_sources` holds submissions, not works in
progress; adding a second thing it holds is a schema decision this feature does not need to
make, and it would put unreviewed half-campaigns in the same table as reviewed ones); an
authoring-specific API route (a second door into the same queue, with its own trust posture to
keep in sync).

Reversibility: cheap.

#### 2026-08-13 — One mocked direction, rendered through the theme system; authoring unlocked

Context: the design bundle offered five getting-started directions, each drawn in one fixed
palette, and locked its "write a campaign" door behind "finish a run first".

Chosen: build direction 2b's chrome (setup dialog, numbered menu, block bar, F-key legend) and
colour it entirely from `themes.css` variables, so the page renders in all four display modes
like every other page. Leave the authoring door open.

Rejected: shipping all five directions (they differ only in landing chrome — the walkthrough
body is shared markup — so four of them are a palette-and-framing choice, not a feature);
pinning the page to the mocked DOS Blue (it would be the only page on the site that ignores
the display mode); keeping the door locked (the mockup wrote that before the wizard existed,
and honouring it means inventing cross-session progress tracking purely to gate against).

Reversibility: cheap.

#### 2026-08-13 — Kit installed without `design/`, `AGENTS.md` merged into `CLAUDE.md`

Context: `/install` from `SubZeroDev.AgentKit`. This repository already states, in its own
words above, that it is a client repository with no spec pipeline of its own — the contract
lives upstream in the engine repo.

Chosen: skip installing `design/` and the sections of the kit's `AGENTS.md` that exist only
to govern it (source-of-truth precedence over `design/*.md`, the design-freeze mechanism,
the full model/effort command-routing table for `/design`/`/contract`/`/slices`/`/freeze`
etc.). Merge the remaining, repository-agnostic sections into this file, since `CLAUDE.md`
already held content and `AGENTS.md` was already its pointer — that direction was kept as
found rather than flipped. Where this file already stated a kit rule in its own words (no AI
attribution, stage by named path, never force-push `main`), the existing wording was kept
and the kit's copy was not added a second time.

Rejected: installing `design/` anyway against a stated non-goal (adds standing structure this
repo has already said it doesn't want); flipping the `AGENTS.md`/`CLAUDE.md` direction to
match the kit's own arrangement (no reason to — the existing direction works and moving
content is the more destructive edit); keeping the kit's `agent.md` seed unpruned (see the
file's own header for what changed there).

Reversibility: cheap — this section and the merged sections above can be edited or removed
without touching code.

#### 2026-08-15 — `/discussions`: one project-owned token, immediate posting, a `discussions/` seam, and a process-local read cache

Context: a first-party forum page over this repository's GitHub Discussions
(`server/src/routes/discussions.ts`), reached at `/discussions`. giscus/`@giscus/react` was
ruled out before design started — it needs a second GitHub sign-in on top of the SubZeroDev
session a player already holds — so every thread is instead created under one project-owned
credential and attributed back to the caller's own session. Four choices here are not
obvious from the diff and are worth a future reader's five minutes rather than a re-read of
the code.

**Moderation is immediate and retrospective, not queued.** `POST /api/discussions` requires
`principal.kind === "member"` and a per-player daily cap (`discussion_posts`, migration 014,
doubles as the rate-limit count — see that file's own header), then posts straight to
GitHub. This is a real departure from `routes/content.ts:147`'s rule that a player cannot set
`visibility: public` directly. Rejected: mirroring `content.ts`'s admin-approval queue —
it would mean a second table holding unpublished threads, a second admin surface, and a
second place a thread can exist, for content that already has its own moderator tools (the
repository's maintainers, on GitHub, after the fact) once it's there. Chosen because a
forum post is not campaign content: it doesn't change what the engine serves, and treating
every reply as pending would make the channel unusable. Reversibility: expensive to add a
queue after the fact without a migration for in-flight threads; cheap to tighten the daily
cap or add an admin "hide" action that maps to GitHub's own moderation, since that reads
through the same `discussion_posts` row this already writes.

**The vendor name lives in `server/src/discussions/`, mirroring `identity/`.**
`forum.ts` declares the `DiscussionForum` interface (list/get/create, plain-text only — see
its own header on why `bodyText` and not `body`/`bodyHTML`); `github.ts` is the one
implementation, reading no env, exactly as `identity/oidc.ts` reads none; `registry.ts` reads
`DISCUSSIONS_REPO`/`DISCUSSIONS_TOKEN`/`DISCUSSIONS_CATEGORY` and returns
`DiscussionForum | undefined`, all-or-nothing, the same predicate `loadIdentityProviders`
uses. `routes/discussions.ts` names no vendor anywhere in its code, keeping the grep
CLAUDE.md's identity-seam section describes a clean signal. Rejected: naming GitHub in the
route directly, which would have been less code but would make that grep stop meaning
anything. Reversibility: cheap — a second forum backend is a new file behind the same
interface, not a new design.

**The write gate is `resolvePrincipal` + a manual `kind` check, not `requirePrincipal`.**
`requirePrincipal` mints a guest for any cookieless request; gating a POST on it would leave
behind a `players` row every time an anonymous caller was refused. `resolveAdmin`
(`routes/admin.ts`) already solves this on the read side for the same reason; `requireMember`
(`routes/discussions.ts`) is its write-side twin. Confirmed by reverting the check in
`routes/discussions.ts` and watching the guest-POST test in `routes/discussions.test.ts`
fail, per CLAUDE.md's "a regression test is verified by reverting the fix."

**Reads go through a process-local TTL cache (`discussions/cache.ts`), which `routes/
stats.ts:7-10` argues against for a different case.** That comment rejects per-request
memoization of this server's own database reads — a resource this server owns outright, and
one that is already live by construction. `/api/discussions` reads a _third party's_ shared,
finite budget instead: GitHub's GraphQL rate limit is per-token, this deployment has exactly
one project-owned token, and that same budget backs `createThread`. An unauthenticated
crawler looping on the public `GET` routes could exhaust the budget posting also depends on
— reading would disable writing, which has no equivalent on `/api/stats`. Rejected: a
Postgres-backed cache, `transfer.ts`'s pattern for its rate limit — that argument is about a
_budget_ where two independent counters can each let through the full limit (a correctness
bound), and it does not transfer to a read cache, where divergence between replicas can only
make an entry cold, never wrong; this deployment also runs exactly one API container
(`docker-compose.yml`), so the replica problem the DB-backed pattern solves does not exist
here to begin with. A DB cache would also make every anonymous read a write, the opposite of
`routes/profile.ts`'s "a stranger's read must never write" posture. Chosen: single-flight,
serve-stale-on-error, a short failure cooldown, no `setInterval` and no background refresh —
freshness is evaluated lazily on read, the same shape every other TTL in this codebase uses
(a stored timestamp compared against `now()`), just held in memory instead of a column, since
the thing being bounded is a network budget rather than a durable invariant. Reversibility:
cheap — the whole cache is one decorator applied in `discussions/registry.ts`; dropping it is
a one-line change, at the cost of every anonymous crawl spending real GraphQL quota again.

## Validation

```bash
npm run setup           # build the engine submodule (only needed after a fresh clone or a submodule bump)
npm run check            # format:check, lint, typecheck, test, test:browser, test:build
npm run sync:campaigns && git diff --exit-code -- public/campaigns   # campaign drift
```

The drift check is informational, not a gate — nothing in CI runs it, and the snapshot is
free to drift (see "Campaign Content"). Restore with
`git checkout -- public/campaigns` unless you are deliberately taking the refresh, which
means reviewing the new content and regenerating every visual baseline.

`server/` is a separate npm project and `npm run check` does not reach into it — CI runs it
as its own job. Validate it directly:

```bash
npm run typecheck --prefix server && npm run build --prefix server && npm test --prefix server
```

`npm test --prefix server` skips its integration suite unless `DATABASE_URL` is set; bring
up `server/docker-compose.yml` first to have something for it to point at.

`npm run test:browser` needs a real Chromium and a listenable local port; if your environment
sandboxes local sockets, run it inside the Playwright Docker image instead (see "Visual
Baselines" above) — that is also how CI runs it.
