/**
 * Translates the strings a campaign has no authored translation for, on this machine, and
 * writes them for review and publishing. Authored text always wins and is never sent.
 *
 *   node scripts/translate-missing.mjs --campaign <published campaign .json> [options]
 *
 * Options
 *   --locale bg                  target language (default bg)
 *   --authored <file>            authored translations to keep, translations/src shape
 *                                (default translations/src/<id>.<locale>.json if present)
 *   --out <file>                 default translations/generated/<id>.<locale>.json
 *   --backend codex|openai       codex: the Codex CLI and its existing sign-in (default)
 *                                openai: the API, with OPENAI_API_KEY
 *   --model gpt-6-sol            default gpt-6-sol (chosen 2026-12-21)
 *   --batch 20                   strings per request
 *   --keep <a,b>                 texts allowed to stay in English, besides the defaults
 *   --dry-run                    list what would be translated, send nothing
 *
 * It is incremental: an entry already in --out whose English source has not changed is
 * kept and not sent again. Each result must keep every {placeholder} exactly, must not
 * come back empty, and must not come back as unchanged English (a failed translation,
 * as with "The Bureaucracy" in the first comparison) unless the text is a name on the
 * keep list. A failed string is retried once on its own; if it still fails it is listed
 * and left out, so the game shows English for it.
 *
 * Output shape matches translations/src: { origin: "machine", model, entries: { key:
 * { text, source } } }, where `source` is the identity of the English it was made from.
 */

import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  checkPlaceholders,
  textIdentity,
} from "../packages/translate/src/core/index.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const at = argv.indexOf(`--${name}`);
  return at === -1 ? fallback : (argv[at + 1] ?? fallback);
};

const campaignPath = arg("campaign");
if (!campaignPath)
  throw new Error("pass --campaign <published campaign .json>");
const locale = arg("locale", "bg");
const backend = arg("backend", "codex");
const model = arg("model", "gpt-6-sol");
const batchSize = Number(arg("batch", "20"));
const dryRun = argv.includes("--dry-run");

const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const campaign = readJson(resolve(campaignPath));
const id = campaign.campaign.id;
const authoredPath = resolve(
  root,
  arg("authored", `translations/src/${id}.${locale}.json`),
);
const outPath = resolve(
  root,
  arg("out", `translations/generated/${id}.${locale}.json`),
);
const authored = existsSync(authoredPath) ? readJson(authoredPath).entries : {};
const previous = existsSync(outPath) ? readJson(outPath).entries : {};

// Names that are meant to stay as they are. A text that comes back unchanged and is not
// one of these counts as a failed translation.
const keep = new Set([
  "SubZeroDev.Adventures",
  "Adventures",
  "SubZeroDev",
  "HDMI 2",
  ...(arg("keep", "") || "").split(",").filter(Boolean),
]);

const source = {
  ...campaign.strings,
  "$catalog.title": campaign.strings[campaign.campaign.titleKey],
  "$catalog.description": campaign.catalog?.description,
  "$catalog.duration": campaign.catalog?.duration,
  "$catalog.contentNotice": campaign.catalog?.contentNotice,
};

const kept = {};
const todo = [];
for (const [key, text] of Object.entries(source)) {
  if (typeof text !== "string" || text.trim() === "") continue;
  if (Object.hasOwn(authored, key)) continue;
  const before = previous[key];
  if (before && before.source === textIdentity(text)) {
    kept[key] = before;
    continue;
  }
  todo.push({ id: key, text });
}

console.log(
  `${id} -> ${locale}: ${Object.keys(authored).length} authored, ${Object.keys(kept).length} already generated, ${todo.length} to translate (${todo.reduce((n, t) => n + t.text.length, 0)} characters)`,
);
if (dryRun) {
  for (const item of todo) console.log(`  ${item.id}`);
  process.exit(0);
}

// ---- Instructions ------------------------------------------------------------------

const instructions = `You translate text for a satirical text adventure from English to Bulgarian.
Rules:
- Translate meaning, not words. Keep each joke working: keep its setup, its repetition and its punchline.
- Instructions to the player must stay clear about what the player has to do or notice.
- Address the player formally (Вие) and consistently. Avoid wording that assigns the player a gender.
- Translate titles and headings too. Keep only these unchanged: ${[...keep].join(", ")}.
- Text in curly braces, such as {first_take}, is a placeholder. Copy each one exactly, as many times as the source has it; never translate or drop it. You may move it where Bulgarian grammar needs it.
- Keep line breaks and paragraphs. Add no commentary.
Answer only with JSON: {"translations": [{"id": "...", "text": "..."}]}, one entry per input, same ids.`;

const schema = {
  type: "object",
  additionalProperties: false,
  required: ["translations"],
  properties: {
    translations: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "text"],
        properties: { id: { type: "string" }, text: { type: "string" } },
      },
    },
  },
};

const payload = (batch) =>
  `${instructions}\n\nInput:\n${JSON.stringify(batch.map(({ id, text }) => ({ id, text })))}`;

// ---- Backends ----------------------------------------------------------------------

function run(command, args, input, cwd) {
  return new Promise((done, fail) => {
    // On Windows `codex` is a .cmd shim, which Node only starts through a shell. The
    // arguments here are fixed flags and paths in a fresh temp directory, never text.
    const child = spawn(command, args, {
      cwd,
      shell: process.platform === "win32",
      stdio: ["pipe", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", fail);
    child.on("close", (code) =>
      code === 0
        ? done()
        : fail(new Error(`${command} exited ${code}: ${stderr.slice(-400)}`)),
    );
    child.stdin.end(input);
  });
}

async function viaCodex(batch) {
  const dir = mkdtempSync(join(tmpdir(), "translate-"));
  try {
    const schemaFile = join(dir, "schema.json");
    const outFile = join(dir, "last.json");
    writeFileSync(schemaFile, JSON.stringify(schema));
    await run(
      "codex",
      [
        "exec",
        "--skip-git-repo-check",
        "--ephemeral",
        "--sandbox",
        "read-only",
        "-C",
        dir,
        "-m",
        model,
        "--output-schema",
        schemaFile,
        "-o",
        outFile,
        "-",
      ],
      payload(batch),
      dir,
    );
    return JSON.parse(readFileSync(outFile, "utf8"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function viaOpenAI(batch) {
  const key = process.env.OPENAI_API_KEY;
  if (!key) throw new Error("set OPENAI_API_KEY for --backend openai");
  const response = await fetch(
    `${process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1"}/chat/completions`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: "system", content: instructions },
          {
            role: "user",
            content: JSON.stringify(
              batch.map(({ id, text }) => ({ id, text })),
            ),
          },
        ],
        response_format: {
          type: "json_schema",
          json_schema: { name: "translations", strict: true, schema },
        },
      }),
    },
  );
  if (!response.ok)
    throw new Error(
      `openai ${response.status}: ${(await response.text()).slice(0, 300)}`,
    );
  const body = await response.json();
  return JSON.parse(body.choices[0].message.content);
}

const translate =
  backend === "openai" ? viaOpenAI : backend === "codex" ? viaCodex : null;
if (!translate) throw new Error(`unknown --backend ${backend}`);

// ---- Validation --------------------------------------------------------------------

function verdict(item, text) {
  if (typeof text !== "string" || text.trim() === "") return "empty";
  const tokens = checkPlaceholders(item.text, text);
  if (!tokens.ok) return tokens.reason;
  const letters = (text.match(/\p{L}/gu) ?? []).length;
  const cyrillic = (text.match(/\p{Script=Cyrillic}/gu) ?? []).length;
  if (keep.has(item.text.trim())) return null;
  if (text.trim() === item.text.trim()) return "came back unchanged in English";
  if (letters > 0 && cyrillic === 0) return "no Bulgarian in the result";
  return null;
}

// ---- Run ---------------------------------------------------------------------------

const results = {};
const failed = [];
async function attempt(batch) {
  try {
    const answer = await translate(batch);
    const texts = new Map(
      (answer.translations ?? []).map((t) => [t.id, t.text]),
    );
    return batch.map((item) => ({
      item,
      text: texts.get(item.id),
      problem: verdict(item, texts.get(item.id)),
    }));
  } catch (error) {
    return batch.map((item) => ({
      item,
      text: undefined,
      problem: String(error.message ?? error),
    }));
  }
}

for (let i = 0; i < todo.length; i += batchSize) {
  const batch = todo.slice(i, i + batchSize);
  const started = Date.now();
  const outcome = await attempt(batch);
  const retry = [];
  for (const { item, text, problem } of outcome) {
    if (problem) retry.push(item);
    else results[item.id] = { text, source: textIdentity(item.text) };
  }
  for (const item of retry) {
    const [{ text, problem }] = await attempt([item]);
    if (problem) failed.push({ key: item.id, problem });
    else results[item.id] = { text, source: textIdentity(item.text) };
  }
  console.log(
    `  ${Math.min(i + batchSize, todo.length)}/${todo.length} (${((Date.now() - started) / 1000).toFixed(1)} s, ${retry.length} retried)`,
  );
}

mkdirSync(dirname(outPath), { recursive: true });
const entries = Object.fromEntries(
  Object.entries({ ...kept, ...results }).sort(([a], [b]) =>
    a.localeCompare(b),
  ),
);
writeFileSync(
  outPath,
  `${JSON.stringify(
    {
      $comment: `Machine translation of ${id} ${campaign.campaign.version} into ${locale} by ${model} (${backend}). Not reviewed. Authored text in ${arg("authored", `translations/src/${id}.${locale}.json`)} wins.`,
      origin: "machine",
      model,
      entries,
    },
    null,
    2,
  )}\n`,
);

console.log(`Wrote ${Object.keys(entries).length} entries to ${outPath}`);
if (failed.length) {
  console.log(`${failed.length} left in English:`);
  for (const { key, problem } of failed) console.log(`  ${key}: ${problem}`);
  process.exitCode = 2;
}
