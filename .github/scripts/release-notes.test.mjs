import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const SCRIPT = fileURLToPath(new URL("./release-notes.mjs", import.meta.url));
const finding = (id, severity, fixed) => ({
  VulnerabilityID: id, PkgName: "pkg", InstalledVersion: "1", Severity: severity, ...(fixed && { FixedVersion: fixed }),
});
const CHANGELOG = `# Changelog

## [Unreleased]

- Not released yet.

## [1.0.0] - 2027-01-01

### Changed

- **Breaking:** Read [the guide](docs/guide.md#start) and [the site](https://example.com/a).

## [0.15.0] - 2026-12-31

- Older.

[Unreleased]: https://example.com/compare
`;

describe("release-notes", () => {
  let dir;
  let sha;
  const git = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  const report = (name, ...found) =>
    writeFileSync(join(dir, name), JSON.stringify({ Results: [{ Class: "os-pkgs", Vulnerabilities: found }] }));

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "release-notes-"));
    git("init", "-q");
    writeFileSync(join(dir, "CHANGELOG.md"), CHANGELOG);
    git("add", "-A");
    git(
      "-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false",
      "commit", "-q", "-m", "feat: first (#1)",
    );
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    sha = git("rev-parse", "HEAD");
    report("amd64.json", finding("CVE-1", "HIGH"));
    report("arm64.json", finding("CVE-1", "HIGH"), finding("CVE-2", "CRITICAL"), finding("CVE-3", "LOW", "2"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  // Only what is listed here: no tokens, so the script makes no network call.
  const notes = (env) => {
    execFileSync(process.execPath, [SCRIPT], {
      cwd: dir,
      env: {
        PATH: process.env.PATH, VERSION: "1.0.0", FULL_SHA: sha, IMAGE: "ghcr.io/o/p", REPO: "o/p",
        IMAGE_DIGEST: "ghcr.io/o/p@sha256:abc", TRIVY_REPORT: "amd64.json", OUT: "notes.md", ...env,
      },
    });
    return readFileSync(join(dir, "notes.md"), "utf8");
  };
  const section = (text, platform) => text.split(`**${platform}**`)[1].split(/\n\*\*|\n#/)[0];

  it("names the platforms and tags, and gives each architecture its own scan result", () => {
    const text = notes({ TRIVY_REPORT_ARM64: "arm64.json", IMAGE_TAGS: "1.0.0\n1.0\n1\nlatest\n" });
    expect(text).toContain("Platforms: linux/amd64, linux/arm64. Tags: `1.0.0`, `1.0`, `1`, `latest`.");
    expect(section(text, "linux/amd64")).toContain("with no fix available upstream: 1 ");
    expect(section(text, "linux/amd64")).toContain("listed in `trivy-report.json`");
    expect(section(text, "linux/arm64")).toContain("with no fix available upstream: 2 ");
    expect(section(text, "linux/arm64")).toContain("CRITICAL 1, HIGH 1, MEDIUM 0, LOW 1");
    expect(section(text, "linux/arm64")).toContain("listed in `trivy-report-arm64.json`");
    expect(text).toContain("- `sbom-arm64.cdx.json`");
    expect(text).toContain("- `trivy-report-arm64.json`");
  });

  it("says nothing about arm64 when it is given no arm64 report", () => {
    const text = notes();
    expect(text).toContain("Platforms: linux/amd64.\n");
    expect(text).not.toContain("arm64");
  });

  it("puts the changelog section of this version first, with links that work on the release page", () => {
    const text = notes();
    expect(text).toContain("## What changed\n\n### Changed\n\n- **Breaking:** Read ");
    expect(text).toContain(`[the guide](https://github.com/o/p/blob/${sha}/docs/guide.md#start) and [the site](https://example.com/a).`);
    expect(text.indexOf("## What changed")).toBeLessThan(text.indexOf("## Image"));
    expect(text.indexOf("## Image")).toBeLessThan(text.indexOf("## Merged changes"));
    expect(text).not.toContain("Not released yet");
    expect(text).not.toContain("Older");
  });

  it("stops the last section at the link list", () => {
    const text = notes({ VERSION: "0.15.0" });
    expect(text).toContain("## What changed\n\n- Older.\n\n## Image");
  });

  it("leaves the section out for a version the changelog does not have", () => {
    const text = notes({ VERSION: "1.0.0-rc.1" });
    expect(text).not.toContain("## What changed");
    expect(text).toContain("## Merged changes");
  });
});
