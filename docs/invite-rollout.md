# Adventures Invite Rollout

Adventures [PR #170](https://github.com/The-Running-Dev/SubZeroDev.Adventures/pull/170) shipped
request intake, mailbox confirmation, and an owner review queue. Keycloak sends the enrolment
email after the owner approves. The [deployment run](https://github.com/AbsoluteZeroDev/SubZeroDev.Infra/actions/runs/50503145914)
proved the API revision. The merged Adventures tests exercise confirmation with a test mailer
and guest upgrade with the dev identity provider. The rollout needs one proof that joins those
steps through real Keycloak and shows what arrives in the inbox.

## Owner decisions

- Approved accounts are ordinary members in the existing Keycloak `members` realm. They can
  sign in to Adventures and Game CLI. Platform operator access remains in the `operators` realm.
- The owner's existing Adventures admin account reviews requests. Use its already-linked
  `members:<subject>` for `INVITE_REQUESTS_OWNER`.
- Approval is one step (decided 2026-12-20). **Approve** claims the request and has the Adventures
  server call Platform's invitation service, which creates the member, sends the setup email and
  keeps resend and expiry. The request moves to **Invited** by itself, and the operation ID is
  stored without the owner seeing it. **Decline** closes it. Nothing is run from the Platform CLI.
- The username is derived from the requester's address: its local part, numbered when taken.
- Use a disposable address and a mail catcher in the isolated pilot. The owner will use a
  separate email alias they control for an authorised pilot with real delivery.

- Alerts (decided 2026-12-20): the owner is told when requests wait, by email and Discord, at most one
  notice an hour, and the Admin link shows a count. See `deploy/README.md` for the two settings.

Reuse [Platform G3's shipped identity slices](https://github.com/The-Running-Dev/SubZeroDev.Platform/blob/main/design/g3/30-slices.md#identity-provider-reliability-s15s20)
for invitation durability, resend, expiry and recovery. Platform G5 covers catalogue visibility
and version selection. It has no dependency on this rollout.

## Slice 1 — Put the username and return link in the enrolment email

**Ready for implementation in SubZeroDev.Platform.** [Platform repository](https://github.com/The-Running-Dev/SubZeroDev.Platform)

The Adventures form collects an email address. Keycloak signs in by username, which Platform's
invitation service derives from the address. Its current `execute-actions-email` call passes a lifetime and the required actions. The
recipient needs the assigned username and a way to return to Adventures after setup.
[Member sign-in](https://github.com/The-Running-Dev/SubZeroDev.Platform/blob/main/workloads/identity-provider/README.md#sign-in)
· [Invitation mail call](https://github.com/The-Running-Dev/SubZeroDev.Platform/blob/main/workloads/identity-provider/src/members.ts)
· [Keycloak Admin REST API](https://www.keycloak.org/docs-api/latest/rest-api/index.html)

Use a versioned Keycloak email theme for `members` with narrowly scoped execute-actions
templates. Render the assigned username from Keycloak's account data. Provide an ordinary
Adventures home link from trusted deployment configuration, with instructions to finish
passkey setup and then choose **Sign In** in the browser used for guest play. Use neutral copy
because both `invite` and `reset` send execute-actions mail. The home link begins the normal
Adventures sign-in flow. Keycloak's action link still handles passkey enrolment and recovery
codes. Validate the template on the pinned Keycloak image before selecting it in production.
[Keycloak theme documentation](https://www.keycloak.org/ui-customization/themes#_emails)

Acceptance

1. A fresh `members` invitation reaches the disposable inbox with the exact username, the
   environment's Adventures home link and the Keycloak enrolment link in both HTML and plain
   text. The message explains which link to use first and which browser to return to.
2. Enrolment creates a passkey and recovery codes. Sign-in succeeds with the assigned username.
   The invitation lifetime, journal operation ID, and `status`, `resume`, and `resend` behaviour
   follow the existing contract.
3. Resend keeps the username, and a member reset still re-enrols the same account using
   accurate recovery wording. The `operators` realm keeps its existing email settings. Realm
   `configure` and `check` cover the theme selection for `members`.

## Slice 2 — Prove invite-to-play through both clients

**Ready after Slice 1.** Implement the pilot in SubZeroDev.Adventures.

Use disposable Adventures and Keycloak stacks with their own databases, a mail catcher, and a
real browser passkey flow. Pin the revisions under test. Reuse Platform's
[enrolment and Game CLI test helpers](https://github.com/The-Running-Dev/SubZeroDev.Platform/blob/main/workloads/identity-provider/tests/enrolment.test.ts)
where applicable. Configure the isolated Adventures API and Keycloak to use the mail catcher,
set the test issuer and exact Adventures OAuth callback, and enable intake on the isolated API.
Use distinct reviewer and player browser profiles.

Acceptance

1. A fresh guest plays a campaign and saves. Record the guest player ID and save or checkpoint
   identity. Submit the request using the disposable mailbox.
2. Adventures delivers its confirmation email first. The request becomes visible to the
   configured reviewer only after confirmation. A second Adventures admin is refused queue
   access. The reviewer approves, and the request reaches **Invited** with no further step.
3. Keycloak delivers the separate enrolment email. The recipient completes setup with the
   email alone, signs in to Adventures in the original guest browser, and resumes the same
   save or checkpoint under the same Adventures player ID.
4. Sign in through Game CLI using the same new member and verify the same Keycloak subject.
   Adventures and Game CLI keep their existing separate save stores.
5. Turn off intake and verify guest play still works and the reviewer can still reach the
   queue. Record a repeatable pilot command or runbook, component revisions, the two mail
   outcomes, the operation ID Adventures stored, and the save and sign-in results. Keep credentials, cookies, action links, and recovery codes
   out of shared evidence.

### Running the pilot

```bash
npm ci && npm ci --prefix server
VITE_API_URL=http://localhost:8787 npm run build && npm run build --prefix server
PLATFORM_DIR=../SubZeroDev.Platform npm run pilot:invite
```

It needs Docker, Node 24, `openssl`, a SubZeroDev.Platform checkout, Playwright's Chromium (or
`PILOT_CHROMIUM` naming one), and ports 1025, 5173, 5434, 5435, 8025, 8180, 8443, 8787, 8790,
9180 and 53682 free. It uses its own Compose project, `adventures-invite-pilot`, and removes it
when it ends (`PILOT_KEEP=1` keeps it). `pilot-out/report.json` records the revisions, each step
and the operation ID, with no credential, link or code.

Three things differ from production. Adventures accepts only an https issuer, so Keycloak sits
behind a local TLS proxy with a certificate made for the run. The mail catcher offers STARTTLS
with the same certificate, because Adventures requires it. The passkeys come from Chromium's
virtual authenticator, so the run says nothing about real devices. The Game CLI check signs in
through the `game-cli` Keycloak client; it does not run a Game CLI program.

### Recorded result, 2026-12-25

Passed on Adventures `e70a404`, engine `13ee85e`, Platform `385930e` (Node 22.24.0).

| Check                          | Result                                                                              |
| ------------------------------ | ----------------------------------------------------------------------------------- |
| Confirmation mail              | Delivered; the request reached the queue only after the link was opened             |
| Second admin                   | Refused the queue with 403                                                          |
| Approval                       | One click, **Invited**, operation `r-d0e44fe0a5824f55f170c793`                      |
| Enrolment mail                 | Delivered with the username and the setup link, **without an Adventures home link** |
| Sign-in in the guest's browser | Passkey and recovery codes created; same player ID, same save, same scene           |
| `game-cli` sign-in             | Same Keycloak subject                                                               |
| Intake off                     | A guest still plays; the owner still reads the queue                                |

The missing home link is Slice 1's first acceptance criterion, and the email theme is in
SubZeroDev.Platform. Until it lands, the confirmation page is what tells the requester to return
to the browser they played in.

## Production activation

[Platform #429](https://github.com/The-Running-Dev/SubZeroDev.Platform/issues/429) tracks the
existing recorder and restore rehearsal gate before enrolling another production member. A new
account using the owner's alias is still a new member.

1. With public intake disabled, verify the deployed Adventures revision and readiness, the
   existing owner account's queue access, and the trusted upstream subnet. Configure
   Adventures' own SMTP credentials and verify the selected member email theme through the
   documented deployment paths.
2. Use the isolated result and the evidence for Platform #429 to request owner approval for
   production activation. If real-mail delivery needs an earlier rehearsal, use an isolated
   environment with the authorised test alias and separate sending credentials for the approved
   sender identities. Keep production intake disabled during that rehearsal.
3. At the approved launch, enable intake and run the two-email smoke with the owner's alias.
   If a required step fails, turn intake off. Guest play and owner access to existing queue
   entries remain available through the existing rollback setting.
