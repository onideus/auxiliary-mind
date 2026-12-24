import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const SCRIPT = fileURLToPath(new URL("./prune-images.mjs", import.meta.url));
const INDEX = "application/vnd.oci.image.index.v1+json";
const MANIFEST = "application/vnd.oci.image.manifest.v1+json";
const daysAgo = (days) => new Date(Date.now() - days * 86_400_000).toISOString();
// Functions, so that an index can name parts that come later in the list.
const part = (name) => ({ mediaType: MANIFEST, layers: [], annotations: { name } });
const index = (...names) => () => ({
  mediaType: INDEX,
  manifests: names.map((name) => ({
    mediaType: name.endsWith("-index") ? INDEX : MANIFEST,
    digest: digest(name),
  })),
});
// The digest is the hash of the bytes the registry sends, as in a real one.
const body = (name) => JSON.stringify(FIXTURE.find(([n]) => n === name)[3](name));
const digest = (name) => `sha256:${createHash("sha256").update(body(name)).digest("hex")}`;
const nameOf = (wanted) => FIXTURE.find(([name]) => digest(name) === wanted)?.[0];

// [name, tags, age in days, manifest]
const FIXTURE = [
  // A release: its parts are untagged, or carry only the tag of the build.
  ["release", ["1.0.0", "1.0", "1", "latest"], 400, index("release-amd64", "release-arm64", "release-provenance")],
  ["release-amd64", [], 400, part],
  ["release-arm64", ["sha-aaaaaaa-arm64"], 400, part],
  ["release-provenance", [], 400, part],
  // An old build. The parts come first, so the order of deletion is not an accident.
  ["old-amd64", ["sha-bbbbbbb-amd64"], 200, part],
  ["old-arm64", ["sha-bbbbbbb-arm64"], 200, part],
  ["old", ["sha-bbbbbbb"], 200, index("old-amd64", "old-arm64")],
  // A recent build whose parts are old by date. An old build lists one of them too.
  ["recent", ["sha-ccccccc"], 5, index("recent-amd64", "shared-arm64")],
  ["recent-amd64", ["sha-ccccccc-amd64"], 100, part],
  ["shared-arm64", [], 200, part],
  ["old-sharing", ["sha-ddddddd"], 200, index("shared-arm64")],
  // An index that a released index lists.
  ["nested", ["0.16.0"], 300, index("inner-index")],
  ["inner-index", [], 300, index("inner-amd64")],
  ["inner-amd64", [], 300, part],
  // A release from before there were indexes, a push in progress, a leftover.
  ["single", ["0.15.0"], 300, part],
  ["pushed-today", [], 0, part],
  ["no-date", [], NaN, part],
  ["leftover", [], 200, part],
];
const DELETED = ["leftover", "old", "old-amd64", "old-arm64", "old-sharing"];

let server;
afterEach(() => server?.close());

/** Runs the real script against one server that plays the API and the registry. */
async function prune({ env = { DRY_RUN: "false" }, replace = {}, unlisted, noTags, failDelete = {} } = {}) {
  const versions = FIXTURE.map(([name, tags, age], i) => ({
    id: i + 1,
    name: digest(name),
    updated_at: Number.isNaN(age) ? "?" : daysAgo(age),
    metadata: { container: { tags } },
  }));
  const listed = versions.filter((v) => nameOf(v.name) !== unlisted);
  const allTags = FIXTURE.flatMap(([, tags]) => tags);
  const deletes = [];
  server = createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    const sendText = (status, text, headers = {}) => {
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(text);
    };
    const send = (status, value, headers) => sendText(status, value && JSON.stringify(value), headers);
    const authorized = (value) => req.headers.authorization === value;
    // Two pages: `next` is what the Link header of the first one names.
    const page = (items, wrap, next) =>
      url.searchParams.get("page") === "2"
        ? send(200, wrap(items.slice(6)))
        : send(200, wrap(items.slice(0, 6)), { link: `<${next}>; rel="next"` });

    if (url.pathname === "/token") {
      const basic = `Basic ${Buffer.from("o:gh-token").toString("base64")}`;
      return authorized(basic) ? send(200, { token: "pull-token" }) : send(401);
    }
    if (url.pathname.startsWith("/v2/o/p/")) {
      if (!authorized("Bearer pull-token")) return send(401);
      if (url.pathname.endsWith("/tags/list")) {
        if (noTags) return send(200, { name: "o/p", tags: null });
        return page(allTags, (tags) => ({ name: "o/p", tags }), "/v2/o/p/tags/list?page=2"); // relative, as registries send it
      }
      const name = nameOf(url.pathname.split("/").pop());
      if (!name) return send(404, {});
      return replace[name] ? send(...replace[name]) : sendText(200, body(name));
    }
    const path = "/users/o/packages/container/p/versions";
    if (!url.pathname.startsWith(path) || !authorized("Bearer gh-token")) return send(404, {});
    if (req.method === "DELETE") {
      const name = nameOf(versions[Number(url.pathname.split("/").pop()) - 1].name);
      deletes.push(name);
      return send(failDelete[name] ?? 204);
    }
    return page(listed, (items) => items, `http://${req.headers.host}${path}?page=2`);
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}`;
  const dir = mkdtempSync(join(tmpdir(), "prune-images-"));
  const outputFile = join(dir, "output");
  const child = spawn(process.execPath, [SCRIPT], {
    env: {
      PATH: process.env.PATH, OWNER: "o", PACKAGE: "p", GITHUB_TOKEN: "gh-token",
      GITHUB_API_URL: base, REGISTRY_URL: base, GITHUB_OUTPUT: outputFile, ...env,
    },
  });
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  const [code] = await once(child, "close");
  const written = existsSync(outputFile) ? readFileSync(outputFile, "utf8") : "";
  rmSync(dir, { recursive: true, force: true });
  return { code, output, deletes, outputs: written.split("\n").filter(Boolean) };
}

describe("prune-images", () => {
  it("deletes only what no kept image lists, indexes before their parts", async () => {
    const { code, output, deletes } = await prune();
    expect(output).toContain(`pruned=5, preserved=${FIXTURE.length - 5}`);
    expect(code).toBe(0);
    expect([...deletes].sort()).toEqual(DELETED);
    expect(deletes.slice(0, 2).sort()).toEqual(["old", "old-sharing"]);
  });

  it("deletes nothing when a kept image cannot be read", async () => {
    const { code, output, deletes } = await prune({ replace: { release: [500, {}] } });
    expect(output).toContain("HTTP 500. Nothing was deleted.");
    expect(code).not.toBe(0);
    expect(deletes).toEqual([]);
  });

  it("deletes nothing when a reply is not the manifest that was asked for", async () => {
    const { code, output, deletes } = await prune({ replace: { release: [200, { errors: [] }] } });
    expect(deletes).toEqual([]);
    expect(output).toContain("does not match its digest. Nothing was deleted.");
    expect(code).not.toBe(0);
  });

  it.each([
    ["release", "1.0.0, 1.0, 1, latest"],
    ["recent", "sha-ccccccc"],
  ])("deletes nothing when the version list lacks the %s index", async (unlisted, tags) => {
    const { code, output, deletes } = await prune({ unlisted });
    expect(deletes).toEqual([]);
    expect(output).toContain(`lacks tags the registry has: ${tags}. Nothing was deleted.`);
    expect(code).not.toBe(0);
    expect(deletes).toEqual([]);
  });

  // The second one is two faults at once: neither list shows the release.
  it.each([undefined, "release"])("deletes nothing when the tag list is empty and the versions lack %j", async (unlisted) => {
    const { code, output, deletes } = await prune({ noTags: true, unlisted });
    expect(deletes).toEqual([]);
    expect(output).toContain("The registry's tag list lacks tags the version list has:");
    expect(code).not.toBe(0);
  });

  it("reports what it deleted when a delete fails part way", async () => {
    const { code, output, deletes, outputs } = await prune({ failDelete: { "old-amd64": 403 } });
    expect(deletes).toEqual(["old", "old-sharing", "old-amd64"]);
    expect(code).not.toBe(0);
    expect(output).toContain("HTTP 403. Stopped here.");
    expect(outputs).toEqual(["pruned=2", `preserved=${FIXTURE.length - 5}`]);
  });

  it("lists the plan on a dry run at 0 days, without any part of the release", async () => {
    const { code, output, deletes } = await prune({ env: { DRY_RUN: "true", RETENTION_DAYS: "0" } });
    expect(code).toBe(0);
    expect(deletes).toEqual([]);
    expect(output).toContain(`WOULD PRUNE ${digest("recent")} `);
    expect(output).not.toContain(digest("release"));
  });

  it.each([undefined, "", "true", "True", "no", "0"])("only lists when DRY_RUN is %j", async (value) => {
    const { code, output, deletes } = await prune({ env: value === undefined ? {} : { DRY_RUN: value } });
    expect(deletes).toEqual([]);
    expect(output).toContain("pruned=0, ");
    expect(output).toContain("would prune=5 (dry run)");
    expect(code).toBe(0);
  });

  it("refuses less than 90 days outside a dry run", async () => {
    const { code, output, deletes } = await prune({ env: { DRY_RUN: "false", RETENTION_DAYS: "0" } });
    expect(output).toContain("allowed only on a dry run");
    expect(code).not.toBe(0);
    expect(deletes).toEqual([]);
  });

  it("goes on after a 404 and stops at any other failed delete", async () => {
    const gone = await prune({ failDelete: { old: 404 } });
    expect(gone.code).toBe(0);
    expect([...gone.deletes].sort()).toEqual(DELETED);
    expect(gone.outputs[0]).toBe("pruned=4"); // it was not this run that deleted it
    server.close();
    const failed = await prune({ failDelete: { old: 500 } });
    expect(failed.code).not.toBe(0);
    expect(failed.deletes).toEqual(["old"]);
  });
});

// The expression that cleanup.yml passes as DRY_RUN. For these values it means
// the same in JavaScript as on GitHub, where an unset variable is empty and a
// scheduled run has no inputs.
describe("the switch in cleanup.yml", () => {
  const workflow = readFileSync(new URL("../workflows/cleanup.yml", import.meta.url), "utf8");
  const expression = workflow.match(/^ +DRY_RUN: \$\{\{ (.+) \}\}$/m)[1];
  const dryRun = new Function("vars", "inputs", `return String(${expression})`);

  it.each([
    ["", undefined, "true"],
    ["", true, "true"],
    ["", false, "true"],
    ["yes", undefined, "true"],
    ["true", undefined, "false"],
    ["true", true, "true"],
    ["true", false, "false"],
  ])("CLEANUP_DELETE=%j with the dry_run input %j gives DRY_RUN=%s", (CLEANUP_DELETE, dry_run, expected) => {
    expect(dryRun({ CLEANUP_DELETE }, { dry_run })).toBe(expected);
  });
});
