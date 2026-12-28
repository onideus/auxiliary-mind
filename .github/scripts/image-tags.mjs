// Which image tags a release publishes, given its version and the git tags that
// exist. A floating tag moves only when this is the highest stable version in
// the range the tag covers, so patching an older line never moves anyone back.
//
//   prerelease       exact version only
//   stable 0.x       exact, 0.<minor>, latest (never "0": 0.x versions promise
//                    nothing to each other)
//   stable from 1.0  exact, <major>.<minor>, <major>, latest
//
// Run directly, reads VERSION and GIT_TAGS (one tag per line) and prints one
// image tag per line, exact version first. It also asks the registry which
// versions the floating tags of IMAGE hold now: a release that failed after
// moving them has no git tag yet, and must not be moved back over either.
// Needs docker buildx and jq. No other dependencies.

import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const STABLE_RE = /^v?(\d+)\.(\d+)\.(\d+)$/;
const parse = (tag) => STABLE_RE.exec(tag)?.slice(1).map(Number) ?? null;
const compare = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

export function imageTags(version, gitTags) {
  const own = parse(version);
  if (!own) return [version]; // prerelease: nothing floating moves
  const stable = gitTags.map(parse).filter(Boolean);
  const isHighest = (inRange) => stable.filter(inRange).every((other) => compare(other, own) <= 0);
  const [major, minor] = own;
  const tags = [version];
  if (isHighest((o) => o[0] === major && o[1] === minor)) tags.push(`${major}.${minor}`);
  if (major >= 1 && isHighest((o) => o[0] === major)) tags.push(`${major}`);
  if (isHighest(() => true)) tags.push("latest");
  return tags;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { VERSION, IMAGE } = process.env;
  if (!VERSION || !IMAGE) throw new Error("VERSION and IMAGE are required");
  const gitTags = (process.env.GIT_TAGS ?? "").split("\n").filter(Boolean);
  // Throws if the registry cannot be read. A missing tag gives nothing, and an
  // image without the label "unknown"; neither counts as a version.
  const versionHeldBy = (tag) =>
    execFileSync(
      "bash",
      [fileURLToPath(new URL("./image-label.sh", import.meta.url)), `${IMAGE}:${tag}`, "org.opencontainers.image.version"],
      { encoding: "utf8" },
    ).trim();
  const published = imageTags(VERSION, []).slice(1).map(versionHeldBy);
  console.log(imageTags(VERSION, [...gitTags, ...published]).join("\n"));
}
