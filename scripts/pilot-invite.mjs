/**
 * Invite-to-play pilot (docs/invite-rollout.md, Slice 2). A disposable Adventures and Keycloak
 * stack on this machine, a mail catcher, and a real browser with a virtual passkey authenticator:
 * guest play, invite request, approval, enrolment, sign-in to the same save, game-cli sign-in.
 *
 *   PLATFORM_DIR=../SubZeroDev.Platform node scripts/pilot-invite.mjs
 *
 * Needs Docker, Node 24, openssl, a built site and server (docs/invite-rollout.md), a Platform
 * checkout, and ports 1025, 5173, 5434, 5435, 8025, 8180, 8443, 8787, 8790, 9180 and 53682 free.
 * Adventures accepts only an https issuer, so Keycloak's public origin is a local TLS proxy with a
 * certificate made for the run. Every credential is generated per
 * run and the stack is removed afterwards. The report holds no credential, link or code.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes, X509Certificate } from "node:crypto";
import { createServer, request as forward } from "node:http";
import { createServer as createTlsServer } from "node:https";
import { createRequire } from "node:module";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { chromium } from "playwright";

const root = resolve(import.meta.dirname, "..");
assert(
  process.env.PLATFORM_DIR,
  "Set PLATFORM_DIR to a SubZeroDev.Platform checkout",
);
const platform = resolve(process.env.PLATFORM_DIR);
const idp = join(platform, "workloads/identity-provider");
const out = resolve(process.env.PILOT_OUT ?? join(root, "pilot-out"));
mkdirSync(out, { recursive: true });
// Screenshots of an earlier run would read as this run's.
for (const name of [
  "failed-0.png",
  "failed-1.png",
  "failed-2.png",
  "stuck.png",
  "queue-invited.png",
  "enrolment-email.txt",
])
  rmSync(join(out, name), { force: true });
const work = mkdtempSync(join(tmpdir(), "invite-pilot-"));
const { Pool } = createRequire(join(root, "server/package.json"))("pg");

const SITE = "http://localhost:5173";
const API = "http://localhost:8787";
const KC_DIRECT = "http://localhost:8180";
/** Keycloak's public origin: what issuers, emailed links and the browser use. */
const KC = "https://localhost:8443";
const ISSUER = `${KC}/realms/members`;
const MAIL = "http://localhost:8025";
const DB = "postgres://adventures:adventures@localhost:5435/adventures";
const CAMPAIGN = "getting-started";
const SETUP = "Set Up Your SubZeroDev Adventures Sign-In";

const secret = () => randomBytes(24).toString("base64url");
const adminPassword = secret();
const inviteSecret = secret() + secret();
const idpEnv = {
  ...process.env,
  KC_BASE_URL: KC_DIRECT,
  KC_HOSTNAME: KC,
  PILOT_TLS_DIR: join(work, "tls"),
  KC_BOOTSTRAP_ADMIN_PASSWORD: adminPassword,
  IDP_ADVENTURES_REDIRECT: `${API}/api/auth/members/callback`,
  IDP_EMAIL_BRAND: "SubZeroDev Adventures",
};
const compose = [
  "compose",
  "--project-name",
  "adventures-invite-pilot",
  "-f",
  join(idp, "docker-compose.yml"),
  "-f",
  join(root, "scripts/pilot/compose.override.yml"),
];

const report = {
  startedAt: new Date().toISOString(),
  revisions: {},
  steps: [],
  findings: [],
  passed: false,
};
const step = (name, detail = {}) => {
  report.steps.push({ name, ...detail });
  console.log(
    `ok  ${name}${Object.keys(detail).length ? ` ${JSON.stringify(detail)}` : ""}`,
  );
};
const finding = (text) => {
  report.findings.push(text);
  console.log(`!!  ${text}`);
};

function run(command, args, options = {}) {
  const r = spawnSync(command, args, {
    encoding: "utf8",
    cwd: root,
    env: idpEnv,
    ...options,
  });
  if (r.status !== 0)
    throw new Error(
      `${command} ${args.slice(0, 4).join(" ")} failed:\n${r.stderr || r.stdout}`,
    );
  return r.stdout.trim();
}

const children = [];
// A crash outside the try block must not leave a service holding its port for the next run.
process.on("exit", () => children.forEach((child) => child.kill()));
function start(name, args, env, cwd = root) {
  const child = spawn(process.execPath, args, {
    cwd,
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const lines = [];
  for (const stream of [child.stdout, child.stderr])
    stream.on("data", (d) => lines.push(d));
  child.log = () => lines.join("").slice(-4000);
  child.name = name;
  children.push(child);
  return child;
}
async function stop(child) {
  if (child.exitCode !== null) return;
  const gone = new Promise((done) => child.once("exit", done));
  child.kill();
  await gone;
}
async function until(what, probe, timeout = 60_000) {
  const end = Date.now() + timeout;
  for (;;) {
    const value = await probe().catch(() => undefined);
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 300));
  }
}

async function keycloakAdmin(path) {
  const token = await fetch(
    `${KC_DIRECT}/realms/master/protocol/openid-connect/token`,
    {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "password",
        client_id: "admin-cli",
        username: "bootstrap-admin",
        password: adminPassword,
      }),
    },
  ).then((r) => r.json());
  const r = await fetch(`${KC_DIRECT}/admin/realms/members${path}`, {
    headers: { authorization: `Bearer ${token.access_token}` },
  });
  assert.equal(r.status, 200, `Keycloak admin ${path}`);
  return r.json();
}
async function clientSecret(clientId) {
  const [client] = await keycloakAdmin(`/clients?clientId=${clientId}`);
  return (await keycloakAdmin(`/clients/${client.id}/client-secret`)).value;
}

async function mail(address, subject) {
  const found = await until(`mail to ${address}: ${subject}`, async () => {
    const r = await fetch(
      `${MAIL}/api/v1/search?query=${encodeURIComponent(`to:"${address}"`)}`,
    ).then((x) => x.json());
    return r.messages.find((m) => m.Subject.includes(subject));
  });
  return fetch(`${MAIL}/api/v1/message/${found.ID}`).then((r) => r.json());
}
const linkIn = (message, prefix) => {
  const link = message.Text.split(/\s+/).find((w) => w.startsWith(prefix));
  assert(link, `no ${prefix} link in "${message.Subject}"`);
  return link;
};
const mailCount = async () =>
  (await fetch(`${MAIL}/api/v1/messages`).then((r) => r.json())).total;

/** A browser profile with its own cookies and its own passkeys. */
async function profile(browser) {
  const context = await browser.newContext({ locale: "en-US" });
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  page.on("dialog", (d) => d.accept("pilot passkey"));
  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  return page;
}

/** Walks Keycloak's pages (enrolment or sign-in) until `done()` holds. */
async function keycloak(page, username, done) {
  const trail = [];
  for (let i = 0; i < 20; i++) {
    await page.waitForLoadState("networkidle");
    if (await done()) return trail;
    const has = async (selector) =>
      (await page.locator(selector).first().isVisible()) && selector;
    const before = `${page.url()}|${await page.locator("body").innerText()}`;
    if (await has("#registerWebAuthn")) {
      trail.push("register passkey");
      await page.click("#registerWebAuthn");
    } else if (await has("#kcRecoveryCodesConfirmationCheck")) {
      trail.push("save recovery codes");
      await page.check("#kcRecoveryCodesConfirmationCheck");
      await page.click("#saveRecoveryAuthnCodesBtn");
    } else if (await has("#username")) {
      trail.push("username");
      await page.fill("#username", username);
      await page.press("#username", "Enter");
    } else if (await has("#authenticateWebAuthnButton")) {
      trail.push("passkey");
      await page.click("#authenticateWebAuthnButton");
    } else if (await has("#recoveryCodeInput")) {
      trail.push("try another way");
      await page.click("#try-another-way");
    } else if (
      await page
        .getByText(/passkey/i)
        .and(
          page.locator(
            ".pf-v5-c-data-list__item-content *, .select-auth-box-headline",
          ),
        )
        .first()
        .isVisible()
    ) {
      trail.push("choose passkey");
      await page
        .getByText(/passkey/i)
        .first()
        .click();
    } else if (
      await page
        .getByRole("link", { name: /click here to proceed/i })
        .isVisible()
    ) {
      trail.push("proceed");
      await page.getByRole("link", { name: /click here to proceed/i }).click();
    } else break;
    await until(
      "the next Keycloak page",
      async () =>
        `${page.url()}|${await page.locator("body").innerText()}` !== before,
      20_000,
    );
  }
  if (await done()) return trail;
  await page.screenshot({ path: join(out, "stuck.png") });
  throw new Error(
    `Keycloak walk stopped at ${page.url().split("?")[0]} after [${trail.join(", ")}]: ${(await page.locator("body").innerText()).slice(0, 300)}`,
  );
}

const enrol = (page, username, link) =>
  page
    .goto(link)
    .then(() =>
      keycloak(
        page,
        username,
        async () =>
          (await page.getByText("Your account has been updated").count()) > 0,
      ),
    );

/** The page's own view of the API, with its cookie. */
const api = (page, path) =>
  page.evaluate(async (url) => {
    const r = await fetch(url, { credentials: "include" });
    return { status: r.status, body: await r.json().catch(() => null) };
  }, `${API}${path}`);

async function signIn(page, username) {
  // A browser's first visit opens the Getting Started run, which has no account menu.
  await page.goto(SITE);
  await page.waitForLoadState("networkidle");
  await page.goto(SITE);
  await page.getByRole("button", { name: /account menu/ }).click();
  await page.getByRole("link", { name: "Sign In" }).click();
  await keycloak(page, username, async () => page.url().startsWith(SITE));
  const me = await until("a member session", async () => {
    const r = await api(page, "/api/me");
    return r.body.kind === "member" && r.body;
  });
  return me;
}

const scene = (page) =>
  page
    .locator(".action-deck")
    .waitFor()
    .then(() => api(page, "/api/saves"));

const staticServer = createServer(async (req, res) => {
  const path = new URL(req.url, SITE).pathname;
  const file = extname(path) && !path.includes("..") ? path : "/index.html";
  try {
    const body = await readFile(join(root, "dist", file));
    const types = {
      ".html": "text/html",
      ".js": "text/javascript",
      ".css": "text/css",
      ".json": "application/json",
      ".svg": "image/svg+xml",
      ".png": "image/png",
    };
    res
      .writeHead(200, {
        "content-type": types[extname(file)] ?? "application/octet-stream",
      })
      .end(body);
  } catch {
    res.writeHead(404).end();
  }
});
let gameCliCode;
const loopback = createServer((req, res) => {
  // The browser also asks for a favicon, which carries no code.
  gameCliCode ??= new URL(req.url, "http://127.0.0.1").searchParams.get("code");
  res.end("Signed in. You can close this window.");
});

const key = join(work, "tls/tls.key");
const cert = join(work, "tls/tls.crt");
let tlsProxy;
let browser, pool;
try {
  const revision = (dir) => run("git", ["-C", dir, "rev-parse", "HEAD"]);
  report.revisions = {
    adventures: revision(root),
    adventuresDirty: run("git", ["-C", root, "status", "--porcelain"]) !== "",
    engine: revision(join(root, "engine")),
    platform: revision(platform),
    node: process.version,
  };

  mkdirSync(join(work, "tls"));
  run("openssl", [
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-days",
    "1",
    "-keyout",
    key,
    "-out",
    cert,
    "-subj",
    "/CN=localhost",
    "-addext",
    "subjectAltName=DNS:localhost,IP:127.0.0.1",
  ]);
  const certificate = await readFile(cert);
  tlsProxy = createTlsServer(
    { key: await readFile(key), cert: certificate },
    (req, res) => {
      const upstream = forward(
        `${KC_DIRECT}${req.url}`,
        { method: req.method, headers: req.headers },
        (answer) => {
          res.writeHead(answer.statusCode, answer.headers);
          answer.pipe(res);
        },
      );
      upstream.on("error", () => res.writeHead(502).end());
      req.pipe(upstream);
    },
  );
  await new Promise((r) => tlsProxy.listen(8443, r));

  run("docker", [...compose, "down", "--volumes", "--remove-orphans"]);
  run(
    "docker",
    [
      ...compose,
      "up",
      "--detach",
      "--build",
      "--wait",
      "db",
      "mail",
      "keycloak",
      "adventures-db",
    ],
    { timeout: 600_000 },
  );
  run(process.execPath, ["src/cli.ts", "configure", "--realm", "members"], {
    cwd: idp,
  });
  const oidcSecret = await clientSecret("adventures");
  step("Keycloak members realm configured, mail catcher up");

  start(
    "invites",
    ["src/invites.ts"],
    {
      ...idpEnv,
      INVITE_CLIENT_SECRET: await clientSecret("invite-service"),
      INVITE_API_SECRET: inviteSecret,
      IDP_STATE_DIR: join(work, "invites"),
      PORT: "8790",
    },
    idp,
  );
  await until(
    "the invitation service",
    async () => (await fetch("http://localhost:8790/livez")).ok,
  );
  // An answer from a leftover process would carry another run's secret.
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(children.at(-1).exitCode, null, children.at(-1).log());

  // The reviewer and a second admin are invited the owner's way, with Platform's CLI.
  const member = async (username) => {
    const address = `${username}@pilot.test`;
    run(
      process.execPath,
      [
        "src/cli.ts",
        "invite",
        username,
        "--email",
        address,
        "--state",
        join(work, "cli"),
      ],
      { cwd: idp },
    );
    const [user] = await keycloakAdmin(
      `/users?username=${username}&exact=true`,
    );
    return {
      username,
      address,
      subject: user.id,
      link: linkIn(await mail(address, SETUP), KC),
    };
  };
  const reviewer = await member("reviewer");
  const other = await member("other-admin");

  await new Promise((r) => staticServer.listen(5173, r));
  await new Promise((r) => loopback.listen(53682, "127.0.0.1", r));
  const apiEnv = (intake) => ({
    NODE_ENV: "test",
    NODE_EXTRA_CA_CERTS: cert,
    PORT: "8787",
    DATABASE_URL: DB,
    SITE_URL: SITE,
    API_URL: API,
    CAMPAIGNS_DIR: join(root, "public/campaigns"),
    MIGRATE_ON_START: "true",
    BACKUP_RETENTION_DAYS: "30",
    OIDC_PROVIDER_NAME: "members",
    OIDC_ISSUER_URL: ISSUER,
    OIDC_CLIENT_ID: "adventures",
    OIDC_CLIENT_SECRET: oidcSecret,
    OIDC_SCOPES: "openid",
    MAIL_SMTP_HOST: "localhost",
    MAIL_SMTP_PORT: "1025",
    MAIL_FROM: "adventures@pilot.test",
    INVITE_REQUESTS_OWNER: `members:${reviewer.subject}`,
    INVITE_REQUESTS_ENABLED: intake ? "true" : "",
    PLATFORM_INVITES_URL: "http://localhost:8790",
    PLATFORM_INVITES_SECRET: inviteSecret,
  });
  const serve = async (intake) => {
    const child = start(
      "api",
      ["dist/server/src/index.js"],
      apiEnv(intake),
      join(root, "server"),
    );
    await until("the Adventures API", async () => {
      assert.equal(child.exitCode, null, child.log());
      return (await fetch(`${API}/readyz`)).ok;
    });
    return child;
  };
  let apiProcess = await serve(true);
  pool = new Pool({ connectionString: DB });

  // Trust this run's certificate only: WebAuthn refuses a page with a certificate error.
  const spki = new X509Certificate(certificate).publicKey.export({
    type: "spki",
    format: "der",
  });
  browser = await chromium.launch({
    executablePath: process.env.PILOT_CHROMIUM,
    args: [
      `--ignore-certificate-errors-spki-list=${createHash("sha256").update(spki).digest("base64")}`,
    ],
  });
  const reviewerPage = await profile(browser);
  const otherPage = await profile(browser);
  for (const [page, who] of [
    [reviewerPage, reviewer],
    [otherPage, other],
  ]) {
    await enrol(page, who.username, who.link);
    await signIn(page, who.username);
    run(
      process.execPath,
      [
        "server/dist/server/src/grant-role-cli.js",
        "members",
        who.subject,
        "admin",
      ],
      { env: { ...process.env, DATABASE_URL: DB } },
    );
  }
  step("Reviewer and second admin enrolled, signed in and granted admin");

  // 1. A guest plays and saves.
  const player = await profile(browser);
  await player.goto(SITE);
  const first = player.locator(".action-deck button:enabled").first();
  await first.click();
  await player.locator(".action-deck[aria-busy=false]").waitFor();
  const guestSave = await until("the guest save", async () => {
    const { body } = await scene(player);
    return body.saves.find((s) => s.campaignId === CAMPAIGN);
  });
  const guest = (await api(player, "/api/me")).body;
  assert.equal(guest.kind, "guest");
  const guestScene = await player.locator(".action-deck").innerText();
  step("Guest played and saved", {
    playerId: guest.playerId,
    saveId: guestSave.saveId,
    savedAtSeq: guestSave.savedAtSeq,
  });

  const address = "new-player@pilot.test";
  await player.goto(`${SITE}/request-invite`);
  await player.getByLabel("Email address").fill(address);
  await player.getByRole("button", { name: "Send request" }).click();
  await player.getByText("Check your email").waitFor();

  // 2. Confirmation first; the queue shows it only afterwards.
  const confirmation = await mail(
    address,
    "Confirm your SubZeroDev Adventures invite request",
  );
  const queue = async (page) => api(page, "/api/admin/invite-requests");
  assert.equal((await queue(reviewerPage)).body.requests.length, 0);
  await player.goto(linkIn(confirmation, SITE));
  await player.getByText("Request confirmed").waitFor();
  assert.equal((await queue(reviewerPage)).body.requests.length, 1);
  assert.equal((await queue(otherPage)).status, 403);
  step(
    "Confirmation mail delivered; queue shows the request only after confirming; second admin gets 403",
  );

  await reviewerPage.goto(`${SITE}/?admin#invite-requests`);
  await reviewerPage
    .locator("#invite-requests")
    .getByRole("button", { name: "Approve" })
    .click();
  await reviewerPage
    .locator("#invite-requests")
    .getByRole("cell", { name: /^Invited/ })
    .waitFor();
  await reviewerPage.locator("#invite-requests");
  const {
    rows: [request],
  } = await pool.query(
    "select status, platform_operation_id, platform_state, platform_username from invite_requests where email = $1",
    [address],
  );
  assert.equal(request.status, "invited");
  step("Approved in one click", {
    operationId: request.platform_operation_id,
    username: request.platform_username,
  });

  // 3. Enrolment from the email, then sign-in in the guest's browser.
  const invitation = await mail(address, SETUP);
  const username = request.platform_username;
  for (const [kind, body] of [
    ["HTML", invitation.HTML],
    ["text", invitation.Text],
  ]) {
    assert(body.includes(username), `${kind} body has no username`);
    assert(body.includes(KC), `${kind} body has no enrolment link`);
    if (!body.includes(SITE))
      finding(
        `Enrolment email (${kind}) has no Adventures home link (Slice 1, acceptance 1)`,
      );
  }
  writeFileSync(
    join(out, "enrolment-email.txt"),
    invitation.Text.replaceAll(/https?:\/\/\S+/g, "<link>"),
  );
  step("Enrolment mail delivered with the username and a setup link");
  const enrolment = await enrol(player, username, linkIn(invitation, KC));
  assert(
    enrolment.includes("register passkey") &&
      enrolment.includes("save recovery codes"),
    enrolment.join(", "),
  );
  const signedIn = await signIn(player, username);
  assert.equal(
    signedIn.playerId,
    guest.playerId,
    "the member is a different player from the guest",
  );
  await player.goto(`${SITE}/?campaign=${CAMPAIGN}`);
  const { body: resumedSaves } = await scene(player);
  assert(
    resumedSaves.saves.some(
      (s) =>
        s.saveId === guestSave.saveId && s.savedAtSeq === guestSave.savedAtSeq,
    ),
    "the guest save is gone or changed",
  );
  assert.equal(
    await player.locator(".action-deck").innerText(),
    guestScene,
    "resumed on a different scene",
  );
  step(
    "Passkey and recovery codes created; signed in as the same player on the same save",
    { playerId: signedIn.playerId },
  );

  // 4. The same member through the game-cli client.
  const verifier = randomBytes(32).toString("base64url");
  const redirect = "http://127.0.0.1:53682/callback";
  await player.goto(
    `${ISSUER}/protocol/openid-connect/auth?${new URLSearchParams({
      client_id: "game-cli",
      response_type: "code",
      scope: "openid",
      redirect_uri: redirect,
      prompt: "login",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
    })}`,
  );
  await keycloak(player, username, async () => Boolean(gameCliCode));
  const tokens = await fetch(
    `${KC_DIRECT}/realms/members/protocol/openid-connect/token`,
    {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: "game-cli",
        code: gameCliCode,
        redirect_uri: redirect,
        code_verifier: verifier,
      }),
    },
  ).then((r) => r.json());
  const cliSubject = JSON.parse(
    Buffer.from(tokens.access_token.split(".")[1], "base64url"),
  ).sub;
  const {
    rows: [identity],
  } = await pool.query(
    "select subject from identities where provider = 'members' and player_id = $1",
    [guest.playerId],
  );
  assert.equal(cliSubject, identity.subject);
  step("game-cli sign-in carries the same Keycloak subject");

  // 5. Intake off: guests still play, the owner still sees the queue.
  await stop(apiProcess);
  apiProcess = await serve(false);
  const late = await profile(browser);
  await late.goto(SITE);
  await late.locator(".action-deck button:enabled").first().click();
  await late.locator(".action-deck[aria-busy=false]").waitFor();
  assert.equal(
    (await api(late, "/api/me")).body.inviteRequestsEnabled,
    undefined,
  );
  const closed = await queue(reviewerPage);
  assert.equal(closed.status, 200);
  assert.equal(closed.body.requests.length, 1);
  step("Intake off: a guest still plays and the owner still reads the queue");

  report.mailsDelivered = await mailCount();
  report.passed = true;
} catch (error) {
  report.error = String(error.stack ?? error);
  for (const [i, context] of (browser?.contexts() ?? []).entries())
    await context
      .pages()[0]
      ?.screenshot({ path: join(out, `failed-${i}.png`) })
      .catch(() => {});
  for (const child of children)
    if (child.log()) console.error(`--- ${child.name}\n${child.log()}`);
  console.error(report.error);
  process.exitCode = 1;
} finally {
  writeFileSync(
    join(out, "report.json"),
    `${JSON.stringify(report, null, 2)}\n`,
  );
  await browser?.close();
  await pool?.end();
  for (const child of children) await stop(child);
  staticServer.close();
  staticServer.closeAllConnections();
  loopback.close();
  tlsProxy?.close();
  tlsProxy?.closeAllConnections();
  if (!process.env.PILOT_KEEP)
    spawnSync("docker", [...compose, "down", "--volumes"], { env: idpEnv });
  rmSync(work, { recursive: true, force: true });
  console.log(
    `${report.passed ? "PASSED" : "FAILED"}: ${join(out, "report.json")}`,
  );
}
