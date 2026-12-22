/**
 * Reports how much of the published campaign content a locale actually covers.
 *
 *   node scripts/check-translation-coverage.mjs [locale] [--feed <url>] [--strict]
 *
 * Fetches the content feed's manifest, each campaign, and each campaign's
 * translations/<id>.<locale>.json, then runs the same `verifySidecar` the player runs. A
 * campaign whose sidecar is missing or does not match the published version falls back to
 * English wholesale in the app, so that is reported first; after that come source keys with
 * no verified entry and entries the player would reject. With --strict the exit code is 1
 * when anything is missing. Strings that only an attached side quest adds are not in the
 * host file, so they are outside this check.
 */
import { verifySidecar } from "../packages/translate/src/core/index.ts";

const args = process.argv.slice(2);
const flag = (name) => {
  const at = args.indexOf(name);
  return at < 0 ? undefined : args.splice(at, 2)[1];
};
const feed =
  flag("--feed") ??
  "https://the-running-dev.github.io/SubZeroDev.Adventures.Content/";
const strict = args.includes("--strict");
const locale = args.find((a) => !a.startsWith("--")) ?? "bg";

const get = async (path) => {
  const response = await fetch(new URL(path, feed));
  if (!response.ok) return { status: response.status };
  try {
    return { json: await response.json() };
  } catch {
    return { status: "not JSON" };
  }
};

const manifest = (await get("manifest.json")).json;
if (!manifest) throw new Error(`No manifest at ${feed}`);

let problems = 0;
for (const entry of manifest.campaigns) {
  const campaign = (await get(entry.file)).json;
  if (!campaign) {
    console.log(`${entry.id}: campaign file unreadable`);
    problems++;
    continue;
  }
  const strings = {
    ...campaign.strings,
    "$catalog.title": campaign.strings[campaign.campaign.titleKey],
    "$catalog.description": campaign.catalog.description,
    "$catalog.duration": campaign.catalog.duration,
    "$catalog.contentNotice": campaign.catalog.contentNotice,
  };
  const sidecarFile = await get(`translations/${entry.id}.${locale}.json`);
  if (!sidecarFile.json) {
    console.log(
      `${entry.id}: NO ${locale} SIDECAR (${sidecarFile.status}); the whole campaign shows English`,
    );
    problems++;
    continue;
  }
  const verified = verifySidecar(
    sidecarFile.json,
    { id: entry.id, version: campaign.campaign.version, strings },
    locale,
  );
  if (!verified) {
    console.log(
      `${entry.id}: sidecar is for ${sidecarFile.json.content?.version}, campaign is ${campaign.campaign.version}; ignored, the whole campaign shows English`,
    );
    problems++;
    continue;
  }
  const missing = Object.entries(strings).filter(
    ([key, text]) => text && !verified.entries.has(key),
  );
  const same = [...verified.entries].filter(
    ([key, e]) =>
      !e.variants && e.text === strings[key] && /[A-Za-z]{4}/.test(e.text),
  );
  console.log(
    `${entry.id}: ${verified.entries.size}/${Object.keys(strings).length} verified, ${missing.length} missing, ${verified.rejected.length} rejected, ${same.length} identical to English`,
  );
  for (const [key, text] of missing.slice(0, 5))
    console.log(`    missing ${key}: ${String(text).slice(0, 70)}`);
  if (missing.length > 5) console.log(`    ... ${missing.length - 5} more`);
  for (const r of verified.rejected.slice(0, 5))
    console.log(`    rejected ${r.key}: ${r.reason}`);
  problems += missing.length + verified.rejected.length;
}
console.log(problems ? `\n${problems} problem(s).` : "\nFull coverage.");
if (strict && problems) process.exit(1);
