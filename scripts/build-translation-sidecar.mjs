/**
 * Builds a translation sidecar (packages/translate, `TranslationSidecar`) from a published
 * campaign file and a keyed translations file under translations/src/.
 *
 *   node scripts/build-translation-sidecar.mjs <campaign-id> <locale>
 *
 * Reads public/campaigns/<id>.json for the exact content id, version and source text, then
 * translations/src/<id>.<locale>.json (authored) and translations/generated/<id>.<locale>.json
 * (machine, from `npm run translate` in SubZeroDev.Adventures.Content); either may be absent, and authored wins.
 * A generated entry made from English that has since changed is dropped as stale. Writes
 * public/translations/<id>.<locale>.json. Each entry records the identity of the source text
 * it was made from, so a later edit to the English makes the entry stale instead of wrong.
 * Entries with a missing key, a broken token or a bad variant are refused, not written.
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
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
const optional = (path) =>
  existsSync(`${root}${path}`)
    ? read(path)
    : { origin: "authored", entries: {} };
const authored = optional(`translations/src/${id}.${locale}.json`);
const generated = optional(`translations/generated/${id}.${locale}.json`);

// Catalog fields are not in `strings`; they get `$catalog.*` keys so one sidecar covers the
// library card as well as the story. The title is the campaign's own title string.
const sourceStrings = {
  ...campaign.strings,
  "$catalog.title": campaign.strings[campaign.campaign.titleKey],
  "$catalog.description": campaign.catalog.description,
  "$catalog.duration": campaign.catalog.duration,
  "$catalog.contentNotice": campaign.catalog.contentNotice,
};

const entries = {};
const problems = [];
let stale = 0;
for (const [key, raw] of Object.entries(generated.entries)) {
  const source = sourceStrings[key];
  if (source === undefined || raw.source !== textIdentity(source)) {
    stale++;
    continue;
  }
  if (!checkPlaceholders(source, raw.text).ok) {
    problems.push(`${key} (generated): broken placeholder`);
    continue;
  }
  entries[key] = { text: raw.text, origin: "machine", source: raw.source };
}
for (const [key, raw] of Object.entries(authored.entries)) {
  const source = sourceStrings[key];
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
console.log(
  `${id}.${locale}: ${Object.keys(entries).length} entries${stale ? `, ${stale} stale generated entries dropped` : ""}`,
);
