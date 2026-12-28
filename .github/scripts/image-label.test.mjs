import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const SCRIPT = fileURLToPath(new URL("./image-label.sh", import.meta.url));
const REVISION = "org.opencontainers.image.revision";

// A stand-in for docker: `raw` answers the --raw read of the tag, `image` the
// read of the image config. Each is [exit code, output].
describe("image-label", () => {
  let dir;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "image-label-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const run = ({ raw = [0, "{}"], image = [0, "{}"] }) => {
    const answer = ([code, text]) => `printf '%s\\n' '${text}' ${code ? ">&2" : ""}; exit ${code}`;
    writeFileSync(
      join(dir, "docker"),
      `#!/bin/sh\ncase " $* " in *" --raw "*) ${answer(raw)};; *) ${answer(image)};; esac\n`,
    );
    chmodSync(join(dir, "docker"), 0o755);
    const { status, stdout } = spawnSync("bash", [SCRIPT, "registry/o/p:1.0.0", REVISION], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}` },
    });
    return { status, stdout };
  };
  const config = (labels) => ({ config: { Labels: labels } });

  it("prints nothing for a tag that does not exist", () => {
    expect(run({ raw: [1, "ERROR: registry/o/p:1.0.0: not found"] })).toEqual({ status: 0, stdout: "" });
  });

  it.each([
    ["the registry fails", { raw: [1, "ERROR: unexpected status: 503 Service Unavailable"] }],
    ["access is refused", { raw: [1, "ERROR: failed to authorize: 403 Forbidden"] }],
    ["a part of an existing image is missing", { image: [1, "ERROR: sha256:abc: not found"] }],
  ])("fails when %s", (_, answers) => {
    const { status, stdout } = run(answers);
    expect(status).not.toBe(0);
    expect(stdout).toBe("");
  });

  it.each([
    ["a multi-platform image", { "linux/amd64": config({ [REVISION]: "abc" }), "linux/arm64": config({}) }, "abc\n"],
    ["a single-platform image", config({ [REVISION]: "abc" }), "abc\n"],
    ["an image without the label", config(null), "unknown\n"],
  ])("reads the label of %s", (_, image, expected) => {
    expect(run({ image: [0, JSON.stringify(image)] })).toEqual({ status: 0, stdout: expected });
  });
});
