/**
 * Builds a translation sidecar (packages/translate, `TranslationSidecar`) from a published
 * campaign file and a keyed translations file under translations/src/.
 *
 *   node scripts/build-translation-sidecar.mjs <campaign-id> <locale>
 *
 * Reads public/campaigns/<id>.json for the exact content id, version and source text, and
 * translations/src/<id>.<locale>.json for the target text. Writes
 * public/translations/<id>.<locale>.json. Each entry records the identity of the source text
 * it was made from, so a later edit to the English makes the entry stale instead of wrong.
 * Entries with a missing key, a broken token or a bad variant are refused, not written.
 */

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  checkPlaceholders,
  textIdentity,
} from "../packages/translate/src/core/index.ts";

const [id, locale] = process.argv.slice(2);
if (!id || !locale)
  throw new Error(
    "usage: build-translation-sidecar.mjs <campaign-id> <locale>",
  );

const root = fileURLToPath(new URL("..", import.meta.url));
const read = (path) => JSON.parse(readFileSync(`${root}${path}`, "utf8"));
const campaign = read(`public/campaigns/${id}.json`);
const authored = read(`translations/src/${id}.${locale}.json`);

const entries = {};
const problems = [];
for (const [key, raw] of Object.entries(authored.entries)) {
  const source = campaign.strings[key];
  if (source === undefined) {
    problems.push(`${key}: no such key`);
    continue;
  }
  const value = typeof raw === "string" ? { text: raw } : raw;
  const check = checkPlaceholders(source, value.text);
  if (!check.ok) problems.push(`${key}: ${check.reason}`);
  for (const variant of value.variants ?? []) {
    const variantCheck = checkPlaceholders(
      source,
      variant.text,
      Object.keys(variant.when),
    );
    if (!variantCheck.ok)
      problems.push(`${key} variant: ${variantCheck.reason}`);
  }
  entries[key] = {
    ...value,
    origin: authored.origin,
    source: textIdentity(source),
  };
}
if (problems.length)
  throw new Error(`refusing to write:\n${problems.join("\n")}`);

mkdirSync(`${root}public/translations`, { recursive: true });
const sidecar = {
  formatVersion: 1,
  sourceLocale: "en",
  targetLocale: locale,
  content: { id: campaign.campaign.id, version: campaign.campaign.version },
  entries,
};
writeFileSync(
  `${root}public/translations/${id}.${locale}.json`,
  `${JSON.stringify(sidecar, null, 1)}\n`,
);
console.log(`${id}.${locale}: ${Object.keys(entries).length} entries`);
