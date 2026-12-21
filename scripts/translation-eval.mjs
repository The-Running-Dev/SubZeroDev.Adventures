/**
 * Compares OpenAI models as the Bulgarian translator for Adventures, against the authored
 * Bulgarian for The Bureaucracy and the Getting Started `first_take` templates.
 *
 *   OPENAI_API_KEY=... node scripts/translation-eval.mjs --list
 *   OPENAI_API_KEY=... node scripts/translation-eval.mjs --models gpt-a,gpt-b \
 *       [--price gpt-a=0.10:0.50,gpt-b=0.75:4.5] [--sample 24] [--out translation-eval-out]
 *
 * Needs Node 24 (imports the translation package's TypeScript directly). Calls the
 * Chat Completions API with a JSON schema, so it works on any model that supports
 * structured output. Nothing is written except the report files in --out, which hold
 * game text only, never the key.
 *
 * Scores per model: tokens intact (hard requirement), Cyrillic share, length against the
 * authored text, similarity to the authored text (character bigram Dice, a rough signal
 * that cannot judge quality), latency and cost. `report.md` lists every output side by
 * side under blinded labels for a human to judge; `key.json` maps labels to models.
 */

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { checkPlaceholders } from "../packages/translate/src/core/index.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const at = argv.indexOf(`--${name}`);
  return at === -1 ? fallback : (argv[at + 1] ?? fallback);
};
const apiKey = process.env.OPENAI_API_KEY;
if (!apiKey) throw new Error("set OPENAI_API_KEY");
const base = process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1";
const headers = {
  authorization: `Bearer ${apiKey}`,
  "content-type": "application/json",
};

if (argv.includes("--list")) {
  const response = await fetch(`${base}/models`, { headers });
  if (!response.ok) throw new Error(`models: ${response.status}`);
  const { data } = await response.json();
  console.log(
    data
      .map((m) => m.id)
      .sort()
      .join("\n"),
  );
  process.exit(0);
}

const models = (arg("models", "") || "").split(",").filter(Boolean);
if (models.length === 0) throw new Error("pass --models a,b (see --list)");
const prices = Object.fromEntries(
  (arg("price", "") || "")
    .split(",")
    .filter(Boolean)
    .map((pair) => {
      const [model, rates] = pair.split("=");
      const [input, output] = rates.split(":").map(Number);
      return [model, { input, output }];
    }),
);
const sampleSize = Number(arg("sample", "24"));
const out = resolve(root, arg("out", "translation-eval-out"));

// ---- Test set ---------------------------------------------------------------------

const read = (path) => JSON.parse(readFileSync(`${root}${path}`, "utf8"));
const bureaucracy = read("public/campaigns/bulgaria-bureaucracy.json");
const authored = read("translations/src/bulgaria-bureaucracy.bg.json").entries;
const started = read("public/campaigns/getting-started.json");

const keys = Object.keys(authored).filter(
  (key) =>
    !key.startsWith("$catalog") && bureaucracy.strings[key] !== undefined,
);
// An even spread across the file: scenes, choices, event text, achievements.
const stride = Math.max(1, Math.floor(keys.length / sampleSize));
const items = keys
  .filter((_, index) => index % stride === 0)
  .slice(0, sampleSize)
  .map((key) => ({
    id: key,
    source: bureaucracy.strings[key],
    reference: authored[key],
  }));
// Template correctness: the token has to survive and the sentence has to read well.
for (const key of [
  "getting-started.branch_converge.text",
  "getting-started.branching_demo.choice_powerful",
  "getting-started.branching_demo.choice_complicated",
  "getting-started.start.text",
]) {
  items.push({ id: key, source: started.strings[key], reference: undefined });
}

// ---- Translation ------------------------------------------------------------------

const instructions = [
  "You translate text for a satirical, text-based adventure game from English to Bulgarian.",
  "Keep the register dry, deadpan and idiomatic; keep jokes working in Bulgarian rather than translating word for word.",
  "Keep proper names, product names and the game's name unchanged.",
  "Text in curly braces such as {first_take} is a placeholder: copy each one exactly, as many times as the source has it, and never translate or remove it. You may move it where Bulgarian grammar needs it.",
  "Keep line breaks and paragraph structure. Do not add commentary.",
  'Return JSON: {"translations": [{"id": string, "text": string}]} with one entry per input, same ids.',
].join("\n");

async function translateBatch(model, batch) {
  const started = performance.now();
  const response = await fetch(`${base}/chat/completions`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model,
      messages: [
        { role: "system", content: instructions },
        {
          role: "user",
          content: JSON.stringify(
            batch.map(({ id, source }) => ({ id, text: source })),
          ),
        },
      ],
      response_format: {
        type: "json_schema",
        json_schema: {
          name: "translations",
          strict: true,
          schema: {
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
                  properties: {
                    id: { type: "string" },
                    text: { type: "string" },
                  },
                },
              },
            },
          },
        },
      },
    }),
  });
  const ms = performance.now() - started;
  if (!response.ok)
    throw new Error(
      `${model}: ${response.status} ${(await response.text()).slice(0, 300)}`,
    );
  const body = await response.json();
  const parsed = JSON.parse(body.choices[0].message.content);
  return {
    ms,
    usage: body.usage ?? {},
    texts: new Map(parsed.translations.map((t) => [t.id, t.text])),
  };
}

const bigrams = (text) => {
  const clean = text.toLowerCase().replace(/\s+/g, " ");
  const set = new Map();
  for (let i = 0; i < clean.length - 1; i++) {
    const pair = clean.slice(i, i + 2);
    set.set(pair, (set.get(pair) ?? 0) + 1);
  }
  return set;
};
function dice(a, b) {
  const x = bigrams(a),
    y = bigrams(b);
  let overlap = 0,
    total = 0;
  for (const [pair, count] of x) {
    overlap += Math.min(count, y.get(pair) ?? 0);
    total += count;
  }
  for (const count of y.values()) total += count;
  return total === 0 ? 0 : (2 * overlap) / total;
}

const results = {};
for (const model of models) {
  const outputs = new Map();
  let ms = 0,
    input = 0,
    output = 0;
  for (let i = 0; i < items.length; i += 8) {
    const batch = items.slice(i, i + 8);
    const run = await translateBatch(model, batch);
    ms += run.ms;
    input += run.usage.prompt_tokens ?? 0;
    output += run.usage.completion_tokens ?? 0;
    for (const [id, text] of run.texts) outputs.set(id, text);
  }
  let tokensOk = 0,
    missing = 0,
    cyrillic = 0,
    similarity = [],
    lengthRatio = [];
  for (const item of items) {
    const text = outputs.get(item.id);
    if (text === undefined) {
      missing++;
      continue;
    }
    if (checkPlaceholders(item.source, text).ok) tokensOk++;
    const letters = text.match(/\p{L}/gu) ?? [];
    cyrillic += letters.length
      ? (text.match(/\p{Script=Cyrillic}/gu) ?? []).length / letters.length
      : 0;
    if (item.reference) {
      similarity.push(dice(text, item.reference));
      lengthRatio.push(text.length / item.reference.length);
    }
  }
  const mean = (list) =>
    list.length ? list.reduce((a, b) => a + b, 0) / list.length : null;
  const price = prices[model];
  results[model] = {
    items: items.length,
    missing,
    tokensIntact: `${tokensOk}/${items.length}`,
    cyrillicShare: +(cyrillic / Math.max(1, items.length - missing)).toFixed(2),
    meanSimilarityToAuthored: +mean(similarity)?.toFixed(3),
    meanLengthVsAuthored: +mean(lengthRatio)?.toFixed(2),
    secondsTotal: +(ms / 1000).toFixed(1),
    promptTokens: input,
    completionTokens: output,
    costUsd: price
      ? +((input * price.input + output * price.output) / 1e6).toFixed(4)
      : "give --price",
    outputs,
  };
}

// ---- Report -----------------------------------------------------------------------

mkdirSync(out, { recursive: true });
const labels = Object.fromEntries(
  models.map((model, i) => [model, String.fromCharCode(65 + i)]),
);
writeFileSync(`${out}/key.json`, JSON.stringify(labels, null, 2));
const summary = Object.fromEntries(
  Object.entries(results).map(([model, r]) => {
    const { outputs, ...rest } = r;
    return [model, rest];
  }),
);
writeFileSync(`${out}/summary.json`, JSON.stringify(summary, null, 2));

const cell = (text) =>
  String(text ?? "")
    .replace(/\n/g, "<br>")
    .replace(/\|/g, "\\|");
let md =
  "# Translation comparison\n\nModels are blinded as A, B, ...; the key is in key.json. Judge meaning, natural Bulgarian, tone and jokes. The authored column is the reference where one exists.\n\n";
for (const item of items) {
  md += `## ${item.id}\n\n| | |\n|---|---|\n| English | ${cell(item.source)} |\n`;
  if (item.reference) md += `| Authored | ${cell(item.reference)} |\n`;
  for (const model of models)
    md += `| ${labels[model]} | ${cell(results[model].outputs.get(item.id))} |\n`;
  md += "\n";
}
writeFileSync(`${out}/report.md`, md);
console.log(JSON.stringify(summary, null, 2));
console.log(`\nReport: ${out}/report.md (blinded), key: ${out}/key.json`);
