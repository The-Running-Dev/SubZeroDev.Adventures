# Adventures deployment (OpenTofu)

Manages the production Adventures stack on the VPS through `modules/app` of SubZeroDev.Infra:
the Portainer Git stack (stack 26, project `subzerodev-adventures`), the Cloudflare tunnel route and DNS
record for `adventures-api.subzerodev.com`, and the GitHub `production` environment (`INFRA_DISPATCH_APP_CLIENT_ID` and `INFRA_DISPATCH_APP_KEY`).

Settings changes run in CI: edit `deploy/` and merge to `main`. The merge is the approval: the **Settings**
workflow plans and applies with no further step (see "Settings changes from CI" below). `./deploy/tofu.ps1` stays as the local fallback; it loads
credentials from your User-scope environment and the stack's secrets from a private var-file outside the
repository.

## Settings changes from CI

`.github/workflows/settings.yml` runs GitHub-ActionTemplates' `tofu` action. A push to `main` that touches
`deploy/*.tf`, the lock file or `deploy/production.tfvars.json` (or a manual run) plans. If the plan has
changes, the `apply` job applies that saved plan and nothing else, straight away. There is no approval step:
merging to `main` is the approval, so review a settings change in its pull request, and read what was applied
in the run summary. A plan made stale by another apply is refused; run the workflow again. Pull requests and other branches never plan, because the credentials are
only reachable from `main`.

- A plain setting (anything in the stack's `env`) is a line in `deploy/production.tfvars.json`, changed
  through a pull request. **The repository is public, so that file is too.** Never put a secret there.
- A secret (the stack's `secrets`: `DB_PASSWORD`, `OIDC_CLIENT_SECRET`, `MAIL_SMTP_PASSWORD` ...) lives in
  the `STACK_SECRETS` secret as one JSON object. Change it in Portainer, run **Settings Bootstrap** with
  "write" ticked to copy the stack into `STACK_SECRETS` again, then run **Settings** by hand: a secret change
  has no commit to trigger it.
- A secret listed in `.github/secrets.json` comes from Bitwarden instead, and wins over a copy in
  `STACK_SECRETS`. See "Secrets in Bitwarden" below.
- The run's logs and summary are public. Sensitive values print as `(sensitive value)`, and the action
  masks each value inside `STACK_SECRETS`.

### Secrets in Bitwarden

Secret values are kept in Bitwarden Secrets Manager, in the `SubZeroDev` project every app shares, under the
names `.github/secrets.json` lists with `ADVENTURES_` in front (`ADVENTURES_INVITE_REQUESTS_DISCORD_WEBHOOK`). You enter or change one in Bitwarden, from any device; nothing is pasted into
GitHub. Each **Settings** plan starts with a **Secrets Check** step (`deploy/read-secret-store.ps1`). It
reads this repository's secrets with the machine account token in the `BWS_ACCESS_TOKEN` secret, masks every value, and
writes a table of names to the run summary showing which ones Bitwarden holds. It fails before the plan,
naming each one, when a required secret is missing. The values go to OpenTofu as `store_secrets`, merged
over `STACK_SECRETS`. A secret Bitwarden doesn't hold is left out, so `STACK_SECRETS` still supplies the
older ones until they are moved.

A change in Bitwarden has no commit to start a run, so **Settings** also runs daily at 03:17 UTC. To apply a
change sooner, run **Settings** by hand. The schedule also applies any other drift it finds, such as a value
changed in Portainer by hand.

- **Add a secret:** add an entry to `.github/secrets.json` with its `Name` and `Origin`. Mark it
  `"Required": false` if the stack starts without it. Add the value to the Bitwarden project under the same
  name with `ADVENTURES_` in front, and merge.
- **Move a secret out of `STACK_SECRETS`:** add it to the manifest and to Bitwarden. It wins from the next
  run. Deleting the copy from `STACK_SECRETS` needs a Settings Bootstrap write run, so it can wait.
- **Set up, once:** in Bitwarden create the `SubZeroDev` project (if no other app has yet), a machine account
  with **Can read** on it only, and an access token. Then, from a checkout of this repository, run SubZeroDev.Automation's
  `Sync-RepositorySecrets.ps1` (its `docs/repository-secrets.md`). It checks every listed name against the
  project, stores the token as `BWS_ACCESS_TOKEN`, and starts **Settings**:

  ```powershell
  & ../SubZeroDev.Automation/Sync-RepositorySecrets.ps1 -Repository The-Running-Dev/SubZeroDev.Adventures -SetToken -StartWorkflow
  ```

  Until the token is stored, **Settings** fails at Secrets Check. If the Bitwarden account is on the EU
  server, add `"ServerUrl": "https://vault.bitwarden.eu"` to the manifest's `Store`.

The token can read every secret in the project, so every app's, and nothing else. That fits Secrets Manager's
free plan (3 projects, 3 machine accounts); a paid plan would let each app have its own project and token. If
the token leaks, rotate it in Bitwarden and run the script with `-SetToken` again in every repository that
holds it. `deploy/tofu.ps1` needs the same token as the `BWS_ACCESS_TOKEN` User
variable, and `bws` on PATH.

### GitHub access: the Infra dispatch App

OpenTofu writes this repository's `production` environment, its secrets and variables, and the
`APP_ADVENTURES` variable on `AbsoluteZeroDev/SubZeroDev.Infra`, and `init` reads `modules/app` from that
private repository. In CI each job mints two one-hour tokens from the Infra dispatch GitHub App (the one
`container.yml` already uses), one per owner, and passes them as the ephemeral variables `github_token` and
`infra_github_token`, so a saved plan never holds a token and the apply job brings fresh ones. No personal
token is involved. Its client ID is the repository variable `INFRA_DISPATCH_APP_CLIENT_ID`; its key is the
`infrastructure` secret `DISPATCH_APP_PRIVATE_KEY`, the same `.pem` OpenTofu already stores as
`INFRA_DISPATCH_APP_KEY`. Locally both variables are unset and the providers use `GITHUB_TOKEN`, as before.

The App keeps Actions: read and write, and needs these repository permissions too:

| Permission     | Access         | Used for                                                       |
| -------------- | -------------- | -------------------------------------------------------------- |
| Administration | Read and write | creating and updating the `production` environment             |
| Environments   | Read and write | environment secrets and variables, on both repositories        |
| Secrets        | Read and write | repository secrets                                             |
| Variables      | Read and write | repository variables (`DEPLOY_ENABLED`, the dispatch App's ID) |
| Contents       | Read           | `modules/app` in the Infra repository                          |

It stays installed on `AbsoluteZeroDev/SubZeroDev.Infra` and is also installed on
`The-Running-Dev/SubZeroDev.Adventures`. An App owned by one account installs on the other only when it is
set to "Any account"; nobody can mint a token from it without its private key.

**Known cost, chosen by the owner:** the App's key is in the `production` environment of every app that
deploys through Infra (Adventures, Dashboard, Platform and others). After this change any of those
environments can mint a token that rewrites this repository's environments, secrets and variables, and
the Infra repository's, not only start a deploy. A dedicated App would have kept that to this repository.

### Environments and secrets

| Environment      | Admits    | Reviewer | Holds                                        |
| ---------------- | --------- | -------- | -------------------------------------------- |
| `infrastructure` | `main`    | none     | the secrets below                            |
| `production`     | unchanged | none     | written by OpenTofu; used by `container.yml` |

Neither has a reviewer: a merge to `main` is the approval for code deploys and settings changes alike.

| `infrastructure` secret    | Local source (`tofu.ps1`)                                         |
| -------------------------- | ----------------------------------------------------------------- |
| `CLOUDFLARE_API_TOKEN`     | `CLOUDFLARE_API_TOKEN`                                            |
| `R2_ACCOUNT_ID`            | `R2_ACCOUNT_ID`                                                   |
| `R2_ACCESS_KEY_ID`         | `R2_ACCESS_KEY_ID`                                                |
| `R2_SECRET_ACCESS_KEY`     | `R2_SECRET_ACCESS_KEY`                                            |
| `STATE_PASSPHRASE`         | `TF_VAR_state_passphrase`                                         |
| `PORTAINER_API_KEY`        | `TF_VAR_portainer_api_key`                                        |
| `CF_ACCESS_CLIENT_ID`      | `TF_VAR_cf_access_client_id`                                      |
| `CF_ACCESS_CLIENT_SECRET`  | `TF_VAR_cf_access_client_secret`                                  |
| `DISPATCH_APP_PRIVATE_KEY` | copied from `production` by the bootstrap                         |
| `STACK_SECRETS`            | read from the running stack by the bootstrap                      |
| `BWS_ACCESS_TOKEN`         | `BWS_ACCESS_TOKEN`, set by `Sync-RepositorySecrets.ps1 -SetToken` |

### Moving over (once)

Nothing runs on a PC. `.github/workflows/settings-bootstrap.yml` (**Settings Bootstrap**, run by hand) does
the GitHub side through `deploy/bootstrap-settings.ps1`.

1. On the Infra dispatch App's settings page, add the permissions above, accept them on the existing
   installation, and install the App on `The-Running-Dev/SubZeroDev.Adventures`.
2. In this repository's Settings, Environments, create `infrastructure` and add these eight secrets, the
   same values `tofu.ps1` reads: `CLOUDFLARE_API_TOKEN`, `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`,
   `R2_SECRET_ACCESS_KEY`, `STATE_PASSPHRASE`, `PORTAINER_API_KEY`, `CF_ACCESS_CLIENT_ID`,
   `CF_ACCESS_CLIENT_SECRET`. Nothing in GitHub holds these where a workflow can copy them from.
   `STATE_PASSPHRASE` must be the one the state is encrypted with; the others can be freshly minted tokens.
3. Run **Settings Bootstrap** without "write". It sets `infrastructure` to admit only `main`, copies the
   dispatch App's key from `production`, and lists which stack names would
   be committed as plain settings and which would go to `STACK_SECRETS`. Names only; nothing is stored.
4. If the split is right, run it again with "write". It stores `STACK_SECRETS` and pushes
   `deploy/production.tfvars.json` to the `settings-bootstrap` branch. The repository is public, so the
   file is public from that push on.
5. Open a pull request from `settings-bootstrap` and merge it. That merge runs the first **Settings** plan,
   which should show no changes: the stack's env hash only matches if the copy is exact. With no approval
   step, a plan that does show changes is applied straight away, so read the split in step 3 first.

The OpenTofu version is the action's `tofu-version`. A local run with an older `tofu` may refuse state that
CI wrote, so keep yours at least that version.

## First adoption

1. In the SubZeroDev.Infra repository, write the var-file from the running stack (prints names only):

   ```powershell
   ./scripts/export-stack-env.ps1 -StackId 26 `
     -SecretNames DB_PASSWORD,GITHUB_CLIENT_SECRET,OIDC_CLIENT_SECRET,DISCUSSIONS_TOKEN,CONTENT_REFRESH_SECRET `
     -Extra @{ BACKUP_RETENTION_DAYS = '30' } `
     -Out "$HOME\.subzerodev\adventures.tfvars.json"
   ```

   `DB_PASSWORD` must stay exactly what it is: it lives inside the `adventures-db` volume.

2. `./deploy/tofu.ps1 plan`. Expect the stack and the API DNS record to be imported, the stack updated in
   place (adds `ledger-db` and `cloudflared`), the tunnel created, and the GitHub secrets written. Nothing
   is recreated.
3. `./deploy/tofu.ps1 apply`, then check `https://adventures-api.subzerodev.com/readyz`, and a second
   `plan` shows no changes.
4. Delete the old Nginx Proxy Manager host for `adventures-api.subzerodev.com`.

The `import` blocks in `main.tf` can stay: once the resources are in state they do nothing.

## Deploys

A push to `main` builds both images, then the `deploy` job in `container.yml` starts the Infra deploy
workflow with the API image digest. Infra validates it, redeploys the stack and waits until `/readyz`
reports that commit. The frontend rides `:latest` and is pulled by the same redeploy.

## The frontend

`adventures.subzerodev.com` is the `adventures-web` container (nginx, `frontend/default.conf`), routed
through the tunnel beside the API. Its DNS record was a CNAME to GitHub Pages until the cutover and is
adopted by an `import` in `main.tf`. `public_route` pins the deploy health check to the API host; without
it the module would poll the frontend, the first route key in sort order.

`container.yml` always builds the frontend with the service worker enabled (`VITE_ENABLE_PWA=true`).
Verify the live host with
`EXPECTED_BUILD_REVISION=<full sha> npm run verify:hosting -- https://adventures.subzerodev.com/`.

GitHub Pages was retired on 2026-12-09: its workflow, site and environment are gone, so there is no
Pages rollback. Roll the frontend back by pinning an older `adventures-web` image instead
([docs/frontend-hosting.md](../docs/frontend-hosting.md)).

## Platform's edge

The `adventures-api` route points at `http://adventures-edge-ingress:8080`: Platform's edge in `PassThrough`
mode, its own stack, which forwards every path to `adventures-api:8787` over `adventures-edge-upstream`, a
network that stack creates and the API joins (`docker-compose.yml`). Players keep
`adventures-api.subzerodev.com`, their session cookies and the OIDC `redirect_uri`; the edge forwards
`Cookie`, `Origin` and `Set-Cookie` unchanged and never `Authorization`. Deploys are unchanged: the edge
forwards `/readyz`, so the health check still reads Adventures' own revision.

### Before applying

- The `adventures-edge` stack is applied and healthy: `deploy/adventures-edge` in SubZeroDev.Platform, and
  `GET https://<its health hostname>/health/ready` is `200`. Until then the tunnel would route players to a
  container that does not exist.
- That stack has created `adventures-edge-ingress` (`docker network inspect adventures-edge-ingress`), and
  `10.213.80.10` is free on it. `compose.tunnel.yaml` attaches `cloudflared` there at that fixed address,
  which the edge lists in `GameEdge:TrustedProxies`. The edge then budgets each player by the address
  Cloudflare puts in `X-Forwarded-For`, not by the connector's. Without the network, the stack update fails
  and Adventures keeps running as it was.
- `cloudflared` is on that network at `10.213.80.10`. A push to `main` redeploys the stack from the
  repository, so the attachment arrives with the first deploy after it merges; the route does not move until
  the apply. The attachment lives in `compose.tunnel.yaml`, not in a file of its own, because adding a file to
  `compose_files` makes the Portainer provider replace the whole stack.
- The `adventures-edge` stack has created `adventures-edge-upstream`
  (`docker network inspect adventures-edge-upstream`). `docker-compose.yml` attaches the API there, where the
  edge reaches it as `adventures-api:8787`. The base file needs it, not only `compose.tunnel.yaml`: without it,
  every stack update fails and Adventures keeps running as it was.

### Cutover

1. `./deploy/tofu.ps1 plan`: only the tunnel configuration's `adventures-api` service changes, in place.
   Anything else, above all a replacement of the stack, means stop.
2. `./deploy/tofu.ps1 apply`.
3. At `https://adventures-api.subzerodev.com`: `GET /readyz` is `200`, an API read returns Adventures' own
   answer, and a sign-in sets the session cookie (SubZeroDev.Platform `workloads/game-edge/README.md`,
   "Verifying a deployment").

### Rollback

1. Set the route back to `adventures-api = "http://adventures-api:8787"` in `main.tf`.
2. `./deploy/tofu.ps1 apply`. Only the tunnel route changes; the host, TLS and Adventures do not, so players
   stay signed in.
3. `GET /api/me` at the public host is `200`, and a signed-in player is still signed in. The edge holds no
   state; it can be stopped or left running.

The network attachment can stay through a rollback. Before the `adventures-edge` stack or its network is
removed, take `adventures-edge-ingress` out of `compose.tunnel.yaml` and let that deploy finish. Otherwise the
next Adventures deploy fails on the missing network, and Compose cannot remove the network while
`cloudflared` is attached to it. The same holds for `adventures-edge-upstream`: take the API off it in
`docker-compose.yml`, and give the edge another way to reach the API, before that network is removed.

In an emergency the same change can be made on the tunnel in the Cloudflare dashboard. The next `plan` then
shows the drift; commit the route to match before applying anything else.

## Sign-in

To sign members in through `id.subzerodev.com`'s `members` realm (SubZeroDev.Platform
`workloads/identity-provider`), the var-file's `env` sets:

| Name                 | Value                                                                                                                                |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `OIDC_ISSUER_URL`    | `https://id.subzerodev.com/realms/members`                                                                                           |
| `OIDC_CLIENT_ID`     | `adventures`                                                                                                                         |
| `OIDC_PROVIDER_NAME` | `members`                                                                                                                            |
| `OIDC_SCOPES`        | `openid`: the realm's `adventures` client is allowed no other scope, and asking for `profile email` is answered with `invalid_scope` |

`secrets.OIDC_CLIENT_SECRET` is the `adventures` client's secret, which Keycloak generates. Read it in a
Platform admin session (`deploy/identity-provider/README.md` there) and write it straight into the
var-file; it is never printed. The realm's client must list
`https://adventures-api.subzerodev.com/api/auth/members/callback` as its redirect URI.

Changing the provider name or issuer strands existing members unless their identities move with it: see
"Moving a member to another identity" in `CLAUDE.md`.

### Adventures invite requests

Adventures can collect invitation requests for the existing Platform enrolment flow. Set
`INVITE_REQUESTS_OWNER=members:<subject>` in the deployment var-file's `env` using the stated
reviewer's linked Keycloak subject. The reviewer must also have the Adventures `admin` role.
Leave `INVITE_REQUESTS_ENABLED=false` while verifying **Invite requests** is visible to the reviewer
in the Adventures admin panel. The [invite rollout plan](../docs/invite-rollout.md) defines the
remaining implementation, isolated pilot and production activation. Turning intake off leaves the
queue available to the reviewer for outstanding requests. Intake requires a configured sign-in provider
matching the reviewer's provider. Set `INVITE_REQUESTS_PROXY_CIDR` to the subnet of the private
`adventures-edge-upstream` network from `docker network inspect adventures-edge-upstream`. The app
uses forwarded caller addresses only from this network. Confirm the API route goes through the
Platform edge before enabling intake.

**Approve** in the queue invites the person through Platform's invitation service: Platform creates
the member account and emails the passkey setup link, and the request moves to **Invited** by itself.
It needs `PLATFORM_INVITES_URL` (the service's address on the network the API shares with it) and
`PLATFORM_INVITES_SECRET` (the service's caller secret, a stack secret). Without them the queue still
lists requests and **Decline** still works, but **Approve** answers that it isn't connected. Setting
one without the other fails the API's start.

`api` joins `identity-invites`, an external network Platform's `identity-provider` stack creates, and
`production.tfvars.json` sets `PLATFORM_INVITES_URL=http://identity-invites:8080`. The secret is not
copied by hand: OpenTofu reads `invite_api_secret` from Platform's `identity-provider` state
(`data.terraform_remote_state.identity`, same bucket, R2 keys and state passphrase) and sets it as
`PLATFORM_INVITES_SECRET`, so it is never in the public settings file or `STACK_SECRETS`. A deploy fails
while the network is missing and the plan fails while Platform's state has no such output, so apply
Platform's `identity-provider` stack with its invitation service first (its README, "The invitation
service"); then merge the change that joins the network and sets the URL. Its **Settings** run applies the
secret with the rest. If Platform rotates the secret, run **Settings** by hand.

Intake emails the requester a confirmation link first, and a request reaches the queue only once
that link is opened. Enabled intake therefore needs outbound mail, and the API refuses to start
without it. Put `MAIL_SMTP_HOST`, `MAIL_SMTP_PORT`, `MAIL_SMTP_SECURE`, `MAIL_SMTP_USER` and
`MAIL_FROM` in the var-file's `env`, and `MAIL_SMTP_PASSWORD` in its secrets. Platform's identity
provider already sends through Resend over SMTP from the verified `id-mail.subzerodev.com`
domain (plain `subzerodev.com` is not verified there); give Adventures its own sending key,
restricted to that domain, rather than reusing Keycloak's. A link works for 24 hours, an
unconfirmed request is deleted after that, and one address gets at most one link a day.

The owner hears about waiting requests by email and Discord, and the Admin link carries a count. Set
`INVITE_REQUESTS_NOTIFY_EMAIL` (needs the mail settings above) and `INVITE_REQUESTS_DISCORD_WEBHOOK`
in the stack's **secrets**, not the committed settings file: the first is the owner's address and the
second lets anyone post to the channel. Either may be left out. A notice goes out when a request
confirms, at most one an hour, and the maintenance tick sends what that hour held back; none while the
queue is empty. It links to `/?admin#invite-requests` and never names the requester.

For an approved request, choose **Start review** before issuing the invitation. In a Platform
identity-provider admin session, run the existing `npm run cli -- invite USERNAME --email ADDRESS
--state DIR` from Platform's `workloads/identity-provider`. Record the CLI operation ID in the
queue, including when sending is uncertain. Use Platform's `status`, `resume`, or `resend` on
that same ID as needed. Choose **Mark email accepted** when Platform confirms the mail request was
accepted. **Close request** closes the Adventures record. An issued invitation is managed in Platform.

Once the player enrols, they return to Adventures and sign in in the browser where they played
as a guest to attach that progress. Use the [isolated pilot](../docs/invite-rollout.md#slice-2--prove-invite-to-play-through-both-clients)
to verify both messages, review, enrolment and the original guest save before production activation.

Requests expire after 30 days without a review update. The API allows eight valid submissions
per caller and 600 across all callers per hour. Address counters are removed after the hour.
