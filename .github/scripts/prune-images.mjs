// Deletes old image versions from GHCR for cleanup.yml, without breaking an
// image that is kept.
//
// GHCR lists every manifest as a "version" of its own: the multi-platform index
// a tag names, the manifest of each architecture, and any provenance manifest.
// Deleting one of the parts leaves the tag in place and breaks the pull, and
// the version list does not say what points at what. So, in this order:
//
//   1. Read the registry's tags, then every version. If either list has a tag
//      that the other lacks, one of them is incomplete: delete nothing.
//   2. Keep every version with a tag that does not start with "sha-", and every
//      version newer than the retention window.
//   3. Keep everything a kept index lists, whatever its age or tags.
//   4. If any manifest cannot be read, or is not the content its digest names,
//      delete nothing.
//   5. Delete the rest, sha-<short> indexes before their parts.
//
// Env:
//   OWNER, PACKAGE   the package, e.g. onideus and auxiliary-mind
//   GITHUB_TOKEN     token that can read and delete the package's versions
//   RETENTION_DAYS   default 90; less is refused unless it is a dry run
//   DRY_RUN          only the exact word "false" deletes; anything else, or
//                    nothing, lists what would be deleted
//   GITHUB_API_URL, REGISTRY_URL   default to GitHub and ghcr.io
//
// No dependencies: runs on the runner's Node.

import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";

const DAY_MS = 86_400_000;
const MIN_RETENTION_DAYS = 90;
const INDEX_TYPES = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
];
const MANIFEST_TYPES = [
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
];

const need = (k) => {
  const v = process.env[k];
  if (!v) throw new Error(`${k} is required`);
  return v;
};
const OWNER = need("OWNER");
const PACKAGE = need("PACKAGE");
const TOKEN = need("GITHUB_TOKEN");
const API = process.env.GITHUB_API_URL || "https://api.github.com";
const REGISTRY = process.env.REGISTRY_URL || "https://ghcr.io";
const DRY_RUN = process.env.DRY_RUN !== "false";
const retentionInput = process.env.RETENTION_DAYS || String(MIN_RETENTION_DAYS);
if (!/^\d+$/.test(retentionInput)) throw new Error(`RETENTION_DAYS must be a whole number, not '${retentionInput}'`);
const RETENTION_DAYS = Number(retentionInput);
if (RETENTION_DAYS < MIN_RETENTION_DAYS && !DRY_RUN) {
  throw new Error(`RETENTION_DAYS below ${MIN_RETENTION_DAYS} is allowed only on a dry run`);
}

const versionsUrl = `${API}/users/${OWNER}/packages/container/${PACKAGE}/versions`;
const apiHeaders = { Authorization: `Bearer ${TOKEN}`, Accept: "application/vnd.github+json" };

async function get(what, url, headers, digest) {
  const res = await fetch(url, { headers });
  if (!res.ok) throw new Error(`${what}: HTTP ${res.status}. Nothing was deleted.`);
  const bytes = Buffer.from(await res.arrayBuffer());
  // Any other reply, such as an error sent with status 200, would read as an
  // image without parts, and its parts would be deleted.
  if (digest && digest !== `sha256:${createHash("sha256").update(bytes).digest("hex")}`) {
    throw new Error(`${what}: the reply does not match its digest. Nothing was deleted.`);
  }
  return { body: JSON.parse(bytes.toString("utf8")), link: res.headers.get("link") };
}

async function getPages(what, firstUrl, headers) {
  const pages = [];
  for (let url = firstUrl; url; ) {
    const { body, link } = await get(what, url, headers);
    pages.push(body);
    const next = link?.match(/<([^>]+)>;\s*rel="?next"?/)?.[1];
    url = next && new URL(next, url).href; // the registry's links are relative
  }
  return pages;
}

const tagsOf = (version) => version.metadata?.container?.tags ?? [];
const isReleaseTag = (tag) => !tag.startsWith("sha-");

// ── Read everything ──────────────────────────────────────────────────────────
const { body: auth } = await get(
  "Registry token",
  `${REGISTRY}/token?service=ghcr.io&scope=repository:${OWNER}/${PACKAGE}:pull`,
  { Authorization: `Basic ${Buffer.from(`${OWNER}:${TOKEN}`).toString("base64")}` },
);
const registryHeaders = {
  Authorization: `Bearer ${auth.token}`,
  Accept: [...INDEX_TYPES, ...MANIFEST_TYPES].join(", "),
};
const registryTags = (
  await getPages("Registry tag list", `${REGISTRY}/v2/${OWNER}/${PACKAGE}/tags/list?n=100`, registryHeaders)
).flatMap((page) => page.tags ?? []);
const versions = (await getPages("Version list", `${versionsUrl}?per_page=100`, apiHeaders)).flat();

const listedTags = new Set(versions.flatMap(tagsOf));
// Both lists come from the same package, so they must name the same tags. A tag
// pushed while they are being read also stops the run; the next one will do.
const requireSame = (what, wanted, found) => {
  const missing = [...wanted].filter((tag) => !found.has(tag));
  if (missing.length) throw new Error(`${what}: ${missing.join(", ")}. Nothing was deleted.`);
};
requireSame("The version list lacks tags the registry has", registryTags, listedTags);
requireSame("The registry's tag list lacks tags the version list has", listedTags, new Set(registryTags));

// ── Decide what stays ────────────────────────────────────────────────────────
const cutoff = Date.now() - RETENTION_DAYS * DAY_MS;
// An unreadable date compares false, so it counts as newer and is kept.
const isOld = (version) => Date.parse(version.updated_at) < cutoff;
const keep = new Set(versions.filter((v) => tagsOf(v).some(isReleaseTag) || !isOld(v)).map((v) => v.name));

// A Set visits what is added while it is being walked, so an index listed by
// another index is read too, and nothing is read twice.
const toRead = new Set(keep);
for (const digest of toRead) {
  const { body: manifest } = await get(
    `Manifest ${digest}`,
    `${REGISTRY}/v2/${OWNER}/${PACKAGE}/manifests/${digest}`,
    registryHeaders,
    digest,
  );
  for (const child of manifest.manifests ?? []) {
    keep.add(child.digest);
    if (!MANIFEST_TYPES.includes(child.mediaType)) toRead.add(child.digest);
  }
}

// ── Delete the rest ──────────────────────────────────────────────────────────
// Indexes first: a run that stops half way leaves spare parts for next week,
// not a tag whose parts are gone.
const isBuildIndex = (version) => tagsOf(version).some((tag) => /^sha-[0-9a-f]+$/.test(tag));
const remove = versions
  .filter((v) => !keep.has(v.name))
  .sort((a, b) => Number(isBuildIndex(b)) - Number(isBuildIndex(a)));

const preserved = versions.length - remove.length;
let pruned = 0;
try {
  for (const version of remove) {
    console.log(
      `${DRY_RUN ? "WOULD PRUNE" : "PRUNE"} ${version.name} tags=[${tagsOf(version).join(",")}] updated=${version.updated_at}`,
    );
    if (DRY_RUN) continue;
    const res = await fetch(`${versionsUrl}/${version.id}`, { method: "DELETE", headers: apiHeaders });
    if (res.ok) pruned++;
    // 404: already gone, which is what was asked for. Not counted as deleted here.
    else if (res.status !== 404) throw new Error(`Deleting ${version.name}: HTTP ${res.status}. Stopped here.`);
  }
} finally {
  // Also when a delete failed: what was deleted before it is gone, so say so.
  console.log(`Summary: pruned=${pruned}, preserved=${preserved}${DRY_RUN ? `, would prune=${remove.length} (dry run)` : ""}`);
  if (process.env.GITHUB_OUTPUT) {
    // would_prune is set on a dry run only.
    const wouldPrune = DRY_RUN ? `would_prune=${remove.length}\n` : "";
    appendFileSync(process.env.GITHUB_OUTPUT, `pruned=${pruned}\npreserved=${preserved}\n${wouldPrune}`);
  }
}
