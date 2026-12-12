# Frontend hosting on the existing VPS

The frontend deploys exactly as the API does: GitHub Actions builds and publishes
both images to GHCR, then the Infra repository's deploy workflow redeploys the
stack on the VPS (`deploy/README.md`, "Deploys"). It is the only host. GitHub Pages
was retired on 2026-12-09; there is no Cloudflare Pages project or Wrangler
dependency either.

## Deployment contract

- `frontend/Dockerfile` builds the engine and Vite application, then copies only
  static output into `nginx:alpine` -- the same release shape SubZeroDev.com uses,
  rather than a second static server. Node and API credentials are absent from the
  runtime.
- `.github/workflows/container.yml` publishes `adventures-api` and
  `adventures-web` through the shared container workflow with immutable commit
  tags and `:latest`. It tests the exact frontend image before publishing and
  waits for both images before starting the Infra deploy, gated by
  `DEPLOY_ENABLED`. The shared workflow's branch-tip gate stops an older run
  from overwriting the moving tags a newer run pushed.
- Root `docker-compose.yml` remains the existing Portainer Git stack. Its new
  `frontend` service pulls `ghcr.io/the-running-dev/adventures-web:latest`, is
  named `adventures-web`, and listens on HTTP port 8080 on `edge`, the stack's own
  network, where the tunnel connector reaches it. It has no
  host port or connection to the database network. The existing API/database
  services, volume and stack name retain their identities.
- The Cloudflare tunnel owns TLS. Its `adventures` route points at
  `http://adventures-web:8080` (`deploy/main.tf`).
- Public build configuration is
  `VITE_API_URL=https://adventures-api.subzerodev.com`. It is a build argument,
  not a Portainer runtime setting. Changing it requires rebuilding the image.
- `VITE_STORE_SURFACE=contract` makes the browser's session store use the
  service contract's `POST /v1/<operation>` routes instead of `/api/...`. It is
  unset by default, which keeps the REST routes. It is also read at build time.
- `GET /__build-id` returns the image's source commit without caching. Both the
  Docker healthcheck and external deployment verification use this endpoint.

The static server rewrites only HTML application navigations. Missing assets,
SW files, manifests and API resources return errors. The site root is served as a
file, so `/` answers every client -- uptime monitors, link-unfurl bots and `*/*`
crawlers included -- without depending on navigation headers; a deeper route still
requires an HTML navigation. A route segment containing a dot is read as a resource
and returns 404, which is why `/u/<slug>` (base64url) and `/discussions/<id>`
(`[A-Za-z0-9_-]`) are safe: a future `/play/<campaign-id>` must stay dot-free too. Existing hashed bundles
cache immutably; HTML, service workers and manifests revalidate. The API is not
proxied through this container. The matchers that decide all of this are in
[frontend/default.conf](../frontend/default.conf).

## Cutover record

The frontend moved from GitHub Pages to the VPS in December 2026. `verify:hosting`
passed 40/40 against the live host at 49d4c6a on 2026-12-03, after which the
`public/404.html` and `index.html` client-side redirect that Pages needed were
removed. Pages itself (its workflow, site and `github-pages` environment) and the
`FRONTEND_HOST` repository variable that switched between the two hosts were
removed on 2026-12-09. Verify any deployed revision with:

```bash
EXPECTED_BUILD_REVISION=<full-source-sha> npm run verify:hosting -- https://adventures.subzerodev.com/
```

It requires HTTPS for a public host and rejects an old build or broken fallback.

## Validation and rollback

CI builds the actual image and starts it with the same read-only filesystem,
tmpfs mounts, non-root user and capability restrictions as Compose. It waits for
its Docker healthcheck, then runs `frontend/hosting.test.mjs` against the live
nginx server.
The release workflow repeats that check before pushing the image.

For a frontend-only rollback, set `ADVENTURES_FRONTEND_IMAGE` to
`ghcr.io/the-running-dev/adventures-web:<known-good-sha>` in the stack's var-file and
apply it with `./deploy/tofu.ps1`. Confirm `/__build-id`, direct routes and identity behavior. The API has its
separate `ADVENTURES_API_IMAGE` pin; a frontend rollback requires no DB change.
Remove the frontend pin to resume following `:latest` after recovery.

Container CI does not prove the live host. Check `/__build-id` against the
deployed SHA after every deploy.

## PWA activation

Every image `container.yml` publishes enables service-worker registration
(`VITE_ENABLE_PWA=true`). The Dockerfile defaults it to `false`, so a manual image
build stays worker-free unless it passes `VITE_ENABLE_PWA=true`; local production
testing can set the same variable.

The generated worker precaches the complete application shell and both UI languages,
using a build-derived cache version. It never intercepts API requests, fixture
campaigns or identity callbacks. Network-required actions are never queued. Downloaded
gameplay is a separate protocol, not a side effect of installing the application.

A waiting update needs an explicit confirmation. Other open Adventures tabs block
activation; save their work and close them first. Choosing Later leaves the current
worker active and exposes an Update available action. Existing shell caches are retained
because another tab or a future pinned local run can still need that runtime. There is
no forced reload or automatic deletion of earlier runtimes.

`npm run test:pwa` builds an enabled production bundle and checks offline cold navigation
in Bulgarian, private-data cache exclusion, and update protection using real Chromium.
The build is test-only; deploy the frontend through the normal GitOps image workflow.

Known and retained: `index.html` links the manifest on every build, not only an enabled
one. A browser can therefore still install a standalone window from the preview host,
where no worker is registered and nothing is cached — that install is entirely
network-dependent. Gating the link would mean generating `index.html` per host, so the
flag stays on registration alone.
