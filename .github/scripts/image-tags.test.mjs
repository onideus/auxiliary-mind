import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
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

  it("prints one tag per line when run directly", () => {
    const script = fileURLToPath(new URL("./image-tags.mjs", import.meta.url));
    const out = execFileSync(process.execPath, [script], {
      encoding: "utf8",
      env: { ...process.env, VERSION: "1.0.3", GIT_TAGS: "v1.0.2\nv1.1.0\n" },
    });
    expect(out).toBe("1.0.3\n1.0\n");
  });
});
