import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { imageTags } from "./image-tags.mjs";

describe("imageTags", () => {
  it.each([
    ["0.15.0", ["v0.14.0"], ["0.15.0", "0.15", "latest"]],
    ["1.0.0", ["v0.15.0"], ["1.0.0", "1.0", "1", "latest"]],
    ["1.0.0", ["v0.15.0", "v1.0.0-rc.1"], ["1.0.0", "1.0", "1", "latest"]],
    ["1.0.10", ["v1.0.2", "v1.0.9"], ["1.0.10", "1.0", "1", "latest"]],
    ["1.0.3", ["v1.0.2", "v1.1.0"], ["1.0.3", "1.0"]],
    ["1.4.1", ["v1.4.0", "v2.0.0"], ["1.4.1", "1.4", "1"]],
    ["1.0.2", ["v1.0.3"], ["1.0.2"]],
    ["1.1.0-rc.1", ["v1.0.0"], ["1.1.0-rc.1"]],
    ["1.0.0", [], ["1.0.0", "1.0", "1", "latest"]],
  ])("%s with git tags %j", (version, gitTags, expected) => {
    expect(imageTags(version, gitTags)).toEqual(expected);
  });
});

// Run directly, it also reads what the floating tags hold now. `published` maps
// a tag to the version its image carries; docker is a stand-in that knows only those.
describe("image-tags run directly", () => {
  let dir;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "image-tags-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const run = (version, gitTags, published, missing = "ERROR: not found") => {
    const cases = Object.entries(published).map(([tag, label]) => {
      const image = { config: { Labels: { "org.opencontainers.image.version": label } } };
      return `*" registry/o/p:${tag} "*) echo '${JSON.stringify(image)}';;`;
    });
    writeFileSync(
      join(dir, "docker"),
      `#!/bin/sh\ncase " $* " in ${cases.join(" ")} *) echo "${missing}" >&2; exit 1;; esac\n`,
    );
    chmodSync(join(dir, "docker"), 0o755);
    const script = fileURLToPath(new URL("./image-tags.mjs", import.meta.url));
    const { status, stdout } = spawnSync(process.execPath, [script], {
      encoding: "utf8",
      env: {
        PATH: `${dir}${delimiter}${process.env.PATH}`,
        VERSION: version, GIT_TAGS: gitTags.join("\n"), IMAGE: "registry/o/p",
      },
    });
    return { status, tags: stdout.split("\n").filter(Boolean) };
  };

  it("moves the floating tags forward", () => {
    const published = { latest: "1.0.2", 1: "1.0.2", "1.0": "1.0.2" };
    expect(run("1.0.3", ["v1.0.2"], published)).toEqual({ status: 0, tags: ["1.0.3", "1.0", "1", "latest"] });
  });

  // 1.1.0 moved the tags and then failed, so there is no git tag v1.1.0.
  it("does not move a tag back over a release that has no git tag yet", () => {
    const published = { latest: "1.1.0", 1: "1.1.0", "1.0": "1.0.2" };
    expect(run("1.0.3", ["v1.0.2"], published)).toEqual({ status: 0, tags: ["1.0.3", "1.0"] });
  });

  it("does not move the major tag back when latest is on a later major", () => {
    const published = { latest: "2.0.0", 1: "1.1.0", "1.0": "1.0.2" };
    expect(run("1.0.3", ["v1.0.2", "v2.0.0"], published)).toEqual({ status: 0, tags: ["1.0.3", "1.0"] });
  });

  it("finishes a release whose tags have already moved", () => {
    const published = { latest: "1.1.0", 1: "1.1.0", 1.1: "1.1.0" };
    expect(run("1.1.0", ["v1.0.2"], published)).toEqual({ status: 0, tags: ["1.1.0", "1.1", "1", "latest"] });
  });

  it("prints no tags when the registry fails", () => {
    const { status, tags } = run("1.0.3", ["v1.0.2"], {}, "ERROR: 503 Service Unavailable");
    expect(status).not.toBe(0);
    expect(tags).toEqual([]);
  });
});
