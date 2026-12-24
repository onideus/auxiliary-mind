import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const SCRIPT = fileURLToPath(new URL("./prune-images.mjs", import.meta.url));
const INDEX = "application/vnd.oci.image.index.v1+json";
const MANIFEST = "application/vnd.oci.image.manifest.v1+json";
const digest = (name) => `sha256:${name}`;
const daysAgo = (days) => new Date(Date.now() - days * 86_400_000).toISOString();
const part = { mediaType: MANIFEST, layers: [] };
const index = (...names) => ({
  mediaType: INDEX,
  manifests: names.map((name) => ({
    mediaType: name.endsWith("-index") ? INDEX : MANIFEST,
    digest: digest(name),
  })),
});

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
async function prune({ env = {}, unreadable, unlisted, failDelete = {} } = {}) {
  const versions = FIXTURE.map(([name, tags, age], i) => ({
    id: i + 1,
    name: digest(name),
    updated_at: Number.isNaN(age) ? "?" : daysAgo(age),
    metadata: { container: { tags } },
  }));
  const listed = versions.filter((v) => v.name !== digest(unlisted));
  const allTags = FIXTURE.flatMap(([, tags]) => tags);
  const deletes = [];
  server = createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    const send = (status, body, headers = {}) => {
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(body && JSON.stringify(body));
    };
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
        return page(allTags, (tags) => ({ name: "o/p", tags }), "/v2/o/p/tags/list?page=2"); // relative, as registries send it
      }
      const wanted = url.pathname.split("/").pop();
      if (wanted === digest(unreadable)) return send(500, {});
      const found = FIXTURE.find(([name]) => digest(name) === wanted);
      return found ? send(200, found[3]) : send(404, {});
    }
    const path = "/users/o/packages/container/p/versions";
    if (!url.pathname.startsWith(path) || !authorized("Bearer gh-token")) return send(404, {});
    if (req.method === "DELETE") {
      const name = versions[Number(url.pathname.split("/").pop()) - 1].name.replace("sha256:", "");
      deletes.push(name);
      return send(failDelete[name] ?? 204);
    }
    return page(listed, (items) => items, `http://${req.headers.host}${path}?page=2`);
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}`;
  const child = spawn(process.execPath, [SCRIPT], {
    env: {
      PATH: process.env.PATH, OWNER: "o", PACKAGE: "p", GITHUB_TOKEN: "gh-token",
      GITHUB_API_URL: base, REGISTRY_URL: base, ...env,
    },
  });
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  const [code] = await once(child, "close");
  return { code, output, deletes };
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
    const { code, output, deletes } = await prune({ unreadable: "release" });
    expect(output).toContain("HTTP 500. Nothing was deleted.");
    expect(code).not.toBe(0);
    expect(deletes).toEqual([]);
  });

  it("deletes nothing when the version list lacks a released image", async () => {
    const { code, output, deletes } = await prune({ unlisted: "release" });
    expect(output).toContain("lacks released tags the registry has: 1.0.0, 1.0, 1, latest");
    expect(code).not.toBe(0);
    expect(deletes).toEqual([]);
  });

  it("lists the plan on a dry run at 0 days, without any part of the release", async () => {
    const { code, output, deletes } = await prune({ env: { DRY_RUN: "true", RETENTION_DAYS: "0" } });
    expect(code).toBe(0);
    expect(deletes).toEqual([]);
    expect(output).toContain(`WOULD PRUNE ${digest("recent")} `);
    expect(output).not.toContain(digest("release"));
  });

  it("refuses less than 90 days outside a dry run", async () => {
    const { code, output, deletes } = await prune({ env: { RETENTION_DAYS: "0" } });
    expect(output).toContain("allowed only with DRY_RUN=true");
    expect(code).not.toBe(0);
    expect(deletes).toEqual([]);
  });

  it("goes on after a 404 and stops at any other failed delete", async () => {
    const gone = await prune({ failDelete: { old: 404 } });
    expect(gone.code).toBe(0);
    expect([...gone.deletes].sort()).toEqual(DELETED);
    server.close();
    const failed = await prune({ failDelete: { old: 500 } });
    expect(failed.code).not.toBe(0);
    expect(failed.deletes).toEqual(["old"]);
  });
});
