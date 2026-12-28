import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const SCRIPT = fileURLToPath(new URL("./check-release-commit.sh", import.meta.url));
// Kept apart from the words before it: the real check reads this file too.
const IMAGE = "ghcr.io/onideus/auxiliary-mind";
const COMPOSE = (tag) => `services:\n  app:\n    image: ${IMAGE}:${tag}\n`;
const CHANGELOG = "# Changelog\n\n## [Unreleased]\n\n## [1.0.0] - 2027-01-01\n\n## [0.15.0] - 2026-12-31\n";

describe("check-release-commit", () => {
  let dir;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "release-commit-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const check = (version, files) => {
    const git = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
    git("init", "-q");
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
    git("add", "-A");
    git(
      "-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false",
      "commit", "-q", "-m", "test",
    );
    // The commit counts, not what lies in the working folder.
    writeFileSync(join(dir, "docker-compose.yml"), COMPOSE("not-committed"));
    const { status, stdout } = spawnSync("bash", [SCRIPT], {
      cwd: dir,
      encoding: "utf8",
      env: { PATH: process.env.PATH, VERSION: version, FULL_SHA: git("rev-parse", "HEAD") },
    });
    return { status, stdout };
  };

  it.each([
    ["0.15.0", "latest"],
    ["1.0.0", "1"],
  ])("accepts v%s when everything names :%s", (version, tag) => {
    const { status, stdout } = check(version, {
      "CHANGELOG.md": CHANGELOG,
      "docker-compose.yml": COMPOSE(tag),
      "docs/self-hosting.md": `docker pull ${IMAGE}:${tag}\n`,
    });
    expect(stdout).not.toContain("::error");
    expect(status).toBe(0);
  });

  it.each([
    ["a compose file", "compose.yaml", COMPOSE("latest")],
    ["a guide", "docs/self-hosting.md", COMPOSE("latest")],
    ["a docker pull", "docs/guide.md", `docker pull ${IMAGE}:latest`],
    ["a docker pull with options", "docs/guide.md", `docker pull -q --platform linux/arm64 ${IMAGE}:latest`],
    ["a quoted name", "compose.yaml", `    image: "${IMAGE}:latest"`],
    ["a variable in a script", "install.sh", `IMAGE="${IMAGE}:latest"`],
    ["a default in a script", "install.sh", `IMAGE="\${AM_IMAGE:-${IMAGE}:latest}"`],
    ["a docker run", "docs/guide.md", `docker run --rm -p 3100:3100 ${IMAGE}:latest`],
  ])("refuses the wrong tag in %s and says where", (_, path, text) => {
    const { status, stdout } = check("1.0.0", {
      "CHANGELOG.md": CHANGELOG, "docker-compose.yml": COMPOSE("1"), [path]: `# line one\n${text}\n`,
    });
    expect(status).not.toBe(0);
    expect(stdout).toContain("needs the image tag '1'");
    expect(stdout).toMatch(new RegExp(`${path}:\\d+ \\(latest\\)`));
    expect(stdout).not.toContain("docker-compose.yml:");
  });

  it("does not read the changelog or the upgrade page for tags, nor a placeholder", () => {
    const { status } = check("1.0.0", {
      "CHANGELOG.md": `${CHANGELOG}\ndocker pull ${IMAGE}:0.14.0\n`,
      "docs/upgrading-from-context-library.md": COMPOSE("latest"),
      "docs/guide.md": `docker pull ${IMAGE}:<version>\n`,
      "docker-compose.yml": COMPOSE("1"),
    });
    expect(status).toBe(0);
  });

  it("refuses a commit that names no image tag at all", () => {
    const { status, stdout } = check("1.0.0", { "CHANGELOG.md": CHANGELOG });
    expect(status).not.toBe(0);
    expect(stdout).toContain("names no image tag");
  });

  it.each(["1.0.1", "1.0", "1.0.0-rc.1"])("refuses v%s without its own changelog heading", (version) => {
    const { status, stdout } = check(version, { "CHANGELOG.md": CHANGELOG, "docker-compose.yml": COMPOSE("1") });
    expect(status).not.toBe(0);
    expect(stdout).toContain(`Rename \`## [Unreleased]\` to \`## [${version}] - `);
    expect(stdout).toContain("wait for the image, and release that commit.");
  });

  it("says so when there is no changelog, and reports both problems at once", () => {
    const { status, stdout } = check("1.0.0", { "docker-compose.yml": COMPOSE("latest") });
    expect(status).not.toBe(0);
    expect(stdout).toContain("has no CHANGELOG.md");
    expect(stdout).not.toContain("Rename");
    expect(stdout).toContain("needs the image tag '1'");
  });
});
