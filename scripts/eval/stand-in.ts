/**
 * An embedding server for `--mode wiring`: no model, only word counts.
 *
 * Each word of a text is hashed to one position of the vector, and the counts
 * are normalised. Texts that share words are near each other, and the same text
 * gives the same vector on every machine. That is enough to see whether the main
 * search still filters, joins and cuts as before. It says nothing about how well
 * a real model finds things.
 */

import { createHash } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";

/** The vector size of the migrations. */
export const STAND_IN_DIMENSIONS = 768;

export function wordCountVector(text: string): number[] {
  const vector = new Array<number>(STAND_IN_DIMENSIONS).fill(0);
  // The server marks a query as such for the model. The mark is not a word of the text.
  const words = text.toLowerCase().replace(/^search_\w+: /, "").match(/[\p{L}\p{N}]+/gu) ?? [];
  for (const word of words) {
    vector[createHash("sha256").update(word).digest().readUInt32BE(0) % STAND_IN_DIMENSIONS] += 1;
  }
  const length = Math.sqrt(vector.reduce((sum, count) => sum + count * count, 0));
  return length === 0 ? vector.fill(1, 0, 1) : vector.map((count) => count / length);
}

export interface StandIn {
  url: string;
  close: () => Promise<void>;
}

/** Start it on a free port of this machine. */
export async function startStandIn(): Promise<StandIn> {
  const server = http.createServer(async (req, res) => {
    const send = (status: number, payload: object) =>
      void res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(payload));
    if (req.method === "GET" && req.url === "/health") return send(200, { status: "ok" });
    if (req.method !== "POST" || req.url !== "/v1/embeddings") return send(404, { error: "not found" });
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const { input } = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { input: string | string[] };
      send(200, { data: [input].flat().map((text, index) => ({ index, embedding: wordCountVector(text) })) });
    } catch {
      send(400, { error: "bad request" });
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
