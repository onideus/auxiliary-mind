// Builds RELEASE_NOTES.md for release.yml: the version's section of CHANGELOG.md
// at the released commit, if it has one, then what changed since the previous
// release (from squash-merge subjects, grouped by conventional-commit prefix),
// the security alerts fixed in that window, the release-time Trivy result,
// and the exact image. No dependencies: runs on the runner's Node.
//
// Env:
//   VERSION        version being released, without "v"
//   FULL_SHA       commit being released (must be on main)
//   IMAGE          image repository, e.g. ghcr.io/owner/name
//   IMAGE_DIGEST   repo@sha256:... of the pushed release image; empty on a dry run
//   IMAGE_TAGS     tags this release publishes, separated by spaces or newlines (optional)
//   TRIVY_REPORT   path to Trivy's JSON report of the amd64 release image (optional)
//   TRIVY_REPORT_ARM64  the same for the arm64 image; set it when the release has one
//   PREV_TAG       previous stable release tag (optional; computed if unset)
//   PREV_TRIVY_REPORT  Trivy JSON report of the previous release's amd64 image, scanned
//                  with the same data (optional). Its vulnerabilities that this
//                  image no longer has are listed as fixed in this release.
//   REPO           owner/name; SERVER_URL defaults to https://github.com
//   GITHUB_TOKEN   token with security-events read, for code scanning alerts
//   DEPENDABOT_TOKEN  optional token that can read Dependabot alerts (GITHUB_TOKEN
//                  cannot); without it the Dependabot list is left out
//   OUT            output path (default RELEASE_NOTES.md)

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const need = (k) => {
  const v = process.env[k];
  if (!v) throw new Error(`${k} is required`);
  return v;
};
const VERSION = need("VERSION");
const FULL_SHA = need("FULL_SHA");
const IMAGE = need("IMAGE");
const REPO = need("REPO");
const IMAGE_DIGEST = process.env.IMAGE_DIGEST ?? "";
const IMAGE_TAGS = (process.env.IMAGE_TAGS ?? "").split(/\s+/).filter(Boolean);
const TRIVY_REPORT = process.env.TRIVY_REPORT ?? "";
const TRIVY_REPORT_ARM64 = process.env.TRIVY_REPORT_ARM64 ?? "";
const SERVER_URL = process.env.SERVER_URL ?? "https://github.com";
const TOKEN = process.env.GITHUB_TOKEN ?? "";
const DEPENDABOT_TOKEN = process.env.DEPENDABOT_TOKEN ?? "";
const PREV_TRIVY_REPORT = process.env.PREV_TRIVY_REPORT ?? "";
const OUT = process.env.OUT ?? "RELEASE_NOTES.md";
const API = process.env.GITHUB_API_URL ?? "https://api.github.com";
const repoUrl = `${SERVER_URL}/${REPO}`;

const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
const isAncestor = (a, b) => {
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", a, b]);
    return true;
  } catch {
    return false;
  }
};

// ── Range: previous stable release that is an ancestor of this commit ────────
const prevTag =
  process.env.PREV_TAG ||
  git("tag", "-l", "v*", "--sort=-v:refname")
    .split("\n")
    .filter((t) => /^v\d+\.\d+\.\d+$/.test(t) && t !== `v${VERSION}`)
    .find((t) => isAncestor(t, FULL_SHA));
const range = prevTag ? `${prevTag}..${FULL_SHA}` : FULL_SHA;
const commits = git("log", "--first-parent", "--format=%H%x09%cI%x09%s", range)
  .split("\n")
  .filter(Boolean)
  .map((line) => {
    const [sha, date, ...rest] = line.split("\t");
    return { sha, date, subject: rest.join("\t") };
  });

// ── This version's section of CHANGELOG.md, written for people who run it ────
function changelogSection() {
  let text;
  try {
    text = execFileSync("git", ["show", `${FULL_SHA}:CHANGELOG.md`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return ""; // no changelog; release.yml refuses that for a stable version
  }
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((l) => l.startsWith(`## [${VERSION}]`));
  if (start < 0) return "";
  const rest = lines.slice(start + 1);
  // Up to the next version, or the link list at the end of the file.
  const end = rest.findIndex((l) => /^## |^\[[^\]]+\]: /.test(l));
  return (end < 0 ? rest : rest.slice(0, end))
    .join("\n")
    .trim()
    // Links are relative to the repository; the notes are shown elsewhere.
    .replace(/\]\((?![a-z][a-z0-9+.-]*:|#|\/)([^)]+)\)/gi, `](${repoUrl}/blob/${FULL_SHA}/$1)`);
}
const changelog = changelogSection();

// ── Categorise squash-merge subjects ─────────────────────────────────────────
const SECTIONS = [
  ["breaking", "Breaking changes"],
  ["security", "Security"],
  ["feat", "Features"],
  ["fix", "Fixes"],
  ["perf", "Performance"],
  ["deps", "Dependencies"],
  ["ci", "CI & build"],
  ["docs", "Documentation"],
  ["maint", "Maintenance"],
  ["other", "Other changes"],
];
// A title that plainly describes a security fix goes under Security whatever its prefix.
const SECURITY_RE = /\b(security|vulnerab\w*|CVE-\d{4}-\d+|GHSA-[\w-]+|high-severity|critical\b.*\bfinding)/i;
const CONVENTIONAL_RE = /^(\w+)(?:\(([^)]*)\))?(!)?:\s*(.+)$/;

const groups = new Map(SECTIONS.map(([k]) => [k, []]));
for (const c of commits) {
  const m = c.subject.match(/^(.*?)\s*\(#(\d+)\)$/);
  const pr = m ? Number(m[2]) : null;
  const title = (m ? m[1] : c.subject).replace(/^\[Pipeline\]\s*/, "");
  if (/^chore(\([^)]*\))?:\s*bump version to /i.test(title)) continue; // legacy version-bump PRs
  const cc = title.match(CONVENTIONAL_RE);
  const type = cc?.[1].toLowerCase();
  const scope = cc?.[2]?.toLowerCase() ?? "";
  let key;
  if (cc?.[3]) key = "breaking";
  else if (SECURITY_RE.test(title) || type === "security" || scope === "security") key = "security";
  else if (!cc) key = "other";
  else if (/^deps(-dev)?$/.test(scope)) key = "deps";
  else if (type === "feat") key = "feat";
  else if (type === "fix") key = "fix";
  else if (type === "perf") key = "perf";
  else if (type === "ci" || type === "build") key = "ci";
  else if (type === "docs") key = "docs";
  else if (["chore", "test", "refactor", "style", "revert"].includes(type)) key = "maint";
  else key = "other";
  const ref = pr ? ` ([#${pr}](${repoUrl}/pull/${pr}))` : ` (\`${c.sha.slice(0, 7)}\`)`;
  groups.get(key).push(`- ${title}${ref}`);
}

// ── Security alerts fixed in this release's window ───────────────────────────
// A fix lands on main shortly after the merge that caused it, so the window
// runs from the first commit in this release to the first commit after it
// (or now, if this is main's head).
// git gives local offsets and GitHub gives UTC, so compare epoch milliseconds.
const windowStart = commits.length ? Date.parse(commits[commits.length - 1].date) : NaN;
const nextOnMain = git("log", "--first-parent", "--reverse", "--format=%cI", `${FULL_SHA}..origin/main`)
  .split("\n")
  .filter(Boolean)[0];
const windowEnd = nextOnMain ? Date.parse(nextOnMain) : Date.now();
const inWindow = (t) => {
  const ms = Date.parse(t ?? "");
  return ms >= windowStart && ms < windowEnd;
};

async function apiList(path, token) {
  if (!token) return { error: "no token" };
  const items = [];
  let url = `${API}${path}`;
  for (let page = 0; url && page < 10; page++) {
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json" },
    });
    if (!res.ok) return { error: `HTTP ${res.status}` };
    items.push(...(await res.json()));
    url = res.headers.get("link")?.match(/<([^>]+)>;\s*rel="next"/)?.[1];
  }
  return { items };
}

const SEV_ORDER = { critical: 0, high: 1, medium: 2, moderate: 2, low: 3 };
const bySeverity = (a, b) => (SEV_ORDER[a.sev] ?? 9) - (SEV_ORDER[b.sev] ?? 9);

const dependabot = DEPENDABOT_TOKEN
  ? await apiList(`/repos/${REPO}/dependabot/alerts?state=fixed&per_page=100`, DEPENDABOT_TOKEN)
  : { skipped: true };
const depFixed = (dependabot.items ?? [])
  .filter((a) => inWindow(a.fixed_at))
  .map((a) => ({
    sev: a.security_advisory?.severity ?? "unknown",
    runtime: a.dependency?.scope !== "development",
    line:
      `**${(a.security_advisory?.severity ?? "unknown").toUpperCase()}** ` +
      `[${a.security_advisory?.ghsa_id}](${a.html_url}) \`${a.dependency?.package?.name}\`` +
      (a.security_vulnerability?.first_patched_version?.identifier
        ? ` (fixed in ${a.security_vulnerability.first_patched_version.identifier})`
        : "") +
      ` — ${a.security_advisory?.summary ?? ""}`,
  }))
  .sort(bySeverity);

const codeScanning = await apiList(`/repos/${REPO}/code-scanning/alerts?state=fixed&per_page=100`, TOKEN);
const csFixed = (codeScanning.items ?? [])
  .filter((a) => inWindow(a.fixed_at))
  .map((a) => {
    const sev = a.rule?.security_severity_level ?? a.rule?.severity ?? "unknown";
    return {
      sev,
      line:
        `**${sev.toUpperCase()}** [${a.tool?.name} #${a.number}](${a.html_url}) ` +
        `${a.rule?.description ?? a.rule?.id} — \`${a.most_recent_instance?.location?.path ?? "?"}\``,
    };
  })
  .sort(bySeverity);

// ── Release-time Trivy result, and comparison with the previous image ───────
const loadReport = (path) =>
  path && existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null;
const vulnsOf = (report) =>
  (report?.Results ?? []).flatMap((r) => (r.Vulnerabilities ?? []).map((v) => ({ ...v, Class: r.Class })));
const vulnKey = (v) => `${v.VulnerabilityID}|${v.PkgName}`;
const vulnLine = (v, versionNote) =>
  `**${v.Severity}** ${v.PrimaryURL ? `[${v.VulnerabilityID}](${v.PrimaryURL})` : v.VulnerabilityID} ` +
  `\`${v.PkgName}\`${versionNote}${v.Title ? ` — ${v.Title}` : ""}`;
const VULN_SEV = ["CRITICAL", "HIGH", "MEDIUM", "LOW", "UNKNOWN"];
const byVulnSeverity = (a, b) => VULN_SEV.indexOf(a.Severity) - VULN_SEV.indexOf(b.Severity);
const LIST_LIMIT = 25;
const listVulns = (list, versionNote) => {
  const shown = list.slice(0, LIST_LIMIT).map((v) => `- ${vulnLine(v, versionNote(v))}`);
  if (list.length > LIST_LIMIT) shown.push(`- …and ${list.length - LIST_LIMIT} more.`);
  return shown;
};
const severityCounts = (list) =>
  VULN_SEV.map((s) => [s, list.filter((v) => v.Severity === s).length])
    .filter(([, n]) => n)
    .map(([s, n]) => `${s} ${n}`)
    .join(", ");

const report = loadReport(TRIVY_REPORT);
const prevReport = loadReport(PREV_TRIVY_REPORT);
let imageFixed = null; // null = no previous image to compare with
let imageNew = [];
if (report && prevReport) {
  const now = vulnsOf(report);
  const before = vulnsOf(prevReport);
  const nowKeys = new Set(now.map(vulnKey));
  const beforeKeys = new Set(before.map(vulnKey));
  imageFixed = before.filter((v) => !nowKeys.has(vulnKey(v))).sort(byVulnSeverity);
  imageNew = now.filter((v) => !beforeKeys.has(vulnKey(v))).sort(byVulnSeverity);
}

const scanSummary = (scan, file) => {
  if (!scan) return ["- Scan report unavailable."];
  const vulns = vulnsOf(scan);
  const count = (pred) => vulns.filter(pred).length;
  const hc = (v) => v.Severity === "HIGH" || v.Severity === "CRITICAL";
  const fixable = (v) => Boolean(v.FixedVersion);
  return [
    `- Fixable HIGH/CRITICAL: **${count((v) => hc(v) && fixable(v))}** (the release is blocked unless this is 0).`,
    `- Known HIGH/CRITICAL with no fix available upstream: ${count((v) => hc(v) && !fixable(v))} ` +
      `(mostly base-image OS packages; listed in \`${file}\`).`,
    `- All severities: ${["CRITICAL", "HIGH", "MEDIUM", "LOW", "UNKNOWN"]
      .map((s) => `${s} ${count((v) => v.Severity === s)}`)
      .join(", ")}.`,
    `- Scanned ${scan.CreatedAt ? `at ${scan.CreatedAt.slice(0, 16).replace("T", " ")} UTC ` : ""}` +
      `with Trivy${scan.Trivy?.Version ? ` ${scan.Trivy.Version}` : ""}, OS and npm packages.`,
  ];
};
const platforms = [{ name: "linux/amd64", scan: report, file: "trivy-report.json" }];
if (TRIVY_REPORT_ARM64) {
  platforms.push({ name: "linux/arm64", scan: loadReport(TRIVY_REPORT_ARM64), file: "trivy-report-arm64.json" });
}
const scanLines = platforms.flatMap((p) => [`**${p.name}**`, "", ...scanSummary(p.scan, p.file), ""]);

// ── Assemble ─────────────────────────────────────────────────────────────────
const short = FULL_SHA.slice(0, 7);
const today = new Date().toISOString().slice(0, 10);
const out = [];
out.push(`# Auxiliary Mind v${VERSION}`, "");
out.push(
  `Released ${today} from [\`${short}\`](${repoUrl}/commit/${FULL_SHA})` +
    (prevTag ? `, ${commits.length} merged change${commits.length === 1 ? "" : "s"} since ${prevTag}.` : "."),
  "",
);

if (changelog) out.push("## What changed", "", changelog, "");

out.push("## Image", "");
out.push("```bash", `docker pull ${IMAGE}:${VERSION}`, "```", "");
out.push(
  IMAGE_DIGEST
    ? `Digest: \`${IMAGE_DIGEST.split("@")[1]}\` — pin with \`${IMAGE_DIGEST}\`.`
    : "Digest: assigned when the image is pushed (dry run).",
);
out.push(
  "",
  `Platforms: ${platforms.map((p) => p.name).join(", ")}.` +
    (IMAGE_TAGS.length ? ` Tags: ${IMAGE_TAGS.map((t) => `\`${t}\``).join(", ")}.` : ""),
  "",
  `The image was built when \`${short}\` merged. That commit passed CI, which runs on amd64. Each architecture ` +
    "passed the build-time Trivy scan, the release-time re-scan below and a start-up check. " +
    "The release only adds the version to the image config.",
  "",
);

out.push("## Security", "");
out.push("### Fixed in this release", "");
if (imageFixed) {
  out.push(
    `**In the image** — known vulnerabilities in ${prevTag}'s amd64 image that this one no longer has ` +
      "(both scanned with the same data, OS and npm packages):",
    "",
    ...(imageFixed.length
      ? [`Totals: ${severityCounts(imageFixed)}.`, "", ...listVulns(imageFixed, (v) =>
          v.FixedVersion ? ` (was ${v.InstalledVersion}, fixed in ${v.FixedVersion})` : ` (was ${v.InstalledVersion})`)]
      : ["- None."]),
    "",
  );
}
if (dependabot.error) out.push(`- Dependabot alerts could not be read (${dependabot.error}).`, "");
if (codeScanning.error) out.push(`- Code scanning alerts could not be read (${codeScanning.error}).`, "");
const fixedGroups = [
  ["Dependabot alerts closed — runtime dependencies", depFixed.filter((x) => x.runtime)],
  ["In source code (code scanning)", csFixed],
  ["Dependabot alerts closed — development and build tooling only (not shipped in the image)", depFixed.filter((x) => !x.runtime)],
];
let anyFixed = Boolean(imageFixed?.length);
for (const [label, list] of fixedGroups) {
  if (!list.length) continue;
  anyFixed = true;
  out.push(`**${label}:**`, "", ...list.map((x) => `- ${x.line}`), "");
}
if (!anyFixed && !imageFixed) out.push("- No security alerts were closed by changes in this release.", "");
if (groups.get("security").length) {
  out.push("**Security-related changes:**", "", ...groups.get("security"), "");
}
if (imageFixed) {
  out.push("### New since " + prevTag, "");
  out.push(
    ...(imageNew.length
      ? [
          `Known vulnerabilities in packages this image added or changed since ${prevTag} (same scan data). ` +
            "A fixable HIGH or CRITICAL one would have blocked the release, so the ones listed have no fix available upstream.",
          "",
          `Totals: ${severityCounts(imageNew)}.`,
          "",
          ...listVulns(imageNew.filter((v) => v.Severity === "CRITICAL" || v.Severity === "HIGH"), (v) =>
            ` (${v.InstalledVersion})`),
        ]
      : ["- None."]),
    "",
  );
}
out.push("### Release scan", "", ...scanLines);

out.push("## Merged changes", "");
let any = false;
for (const [key, heading] of SECTIONS) {
  if (key === "security") continue; // listed under Security above
  const items = groups.get(key);
  if (!items.length) continue;
  any = true;
  out.push(`### ${heading}`, "", ...items, "");
}
if (!any && !groups.get("security").length) out.push("- No merged changes.", "");
if (prevTag) out.push(`**Full changelog:** ${repoUrl}/compare/${prevTag}...v${VERSION}`, "");

out.push("## Attached files", "");
out.push("- `RELEASE_NOTES.md` — these notes.");
out.push("- `sbom.cdx.json` — CycloneDX SBOM of the amd64 image: every OS and npm package it contains.");
out.push("- `trivy-report.json` — the release-time vulnerability scan of the amd64 image, all severities.");
if (TRIVY_REPORT_ARM64) {
  out.push("- `sbom-arm64.cdx.json` — the SBOM of the arm64 image.");
  out.push("- `trivy-report-arm64.json` — the release-time vulnerability scan of the arm64 image.");
}
out.push("");

writeFileSync(OUT, out.join("\n"));
console.log(`Wrote ${OUT}: ${commits.length} commits since ${prevTag ?? "the beginning"}, ` +
  `${depFixed.length} Dependabot + ${csFixed.length} code scanning alerts fixed.`);
