import http from "node:http";
import type { AddressInfo } from "node:net";

/**
 * A local HTTP server that stands in for the embedding server. Its answer can
 * be switched per request text, so a test decides which item is embedded, is
 * refused, or waits. Vectors have 768 numbers, unless a test asks for another
 * length, and depend only on the text.
 */

export type StubAnswer =
  /** Keep the request open until release() or reset(). */
  | "hold"
  /** Never answer; only reset() ends the request. */
  | "hang"
  /** Drop the connection; as the default answer, /health fails as well. */
  | "down"
  | FinalAnswer;

/** Answers that end a request, so that a held one can be released with them. */
type FinalAnswer =
  /** Answer with a vector. */
  | "healthy"
  /** Answer with a vector of this many numbers. */
  | { vectorLength: number }
  /** Answer with this HTTP status. */
  | { status: number; body?: string };

interface OpenRequest {
  text: string;
  answer: StubAnswer;
  res: http.ServerResponse;
}

const VECTOR_LENGTH = 768;

function vectorFor(text: string, length: number): number[] {
  let seed = 1;
  for (const ch of text) seed = (seed * 31 + ch.codePointAt(0)!) % 1_000_003;
  return Array.from({ length }, (_, i) => Math.sin(seed + i) + 0.01);
}

export class EmbeddingStub {
  url = "";
  /** Every text received since the last reset(), oldest first. */
  received: string[] = [];

  private defaultAnswer: StubAnswer = "healthy";
  private rules: Array<{ fragment: string; answer: StubAnswer }> = [];
  private open: OpenRequest[] = [];
  private readonly server = http.createServer((req, res) => this.handle(req, res));

  static async start(): Promise<EmbeddingStub> {
    const stub = new EmbeddingStub();
    await new Promise<void>((resolve) => stub.server.listen(0, "127.0.0.1", resolve));
    stub.url = `http://127.0.0.1:${(stub.server.address() as AddressInfo).port}`;
    return stub;
  }

  /** The answer for every text that no rule matches. */
  answerAll(answer: StubAnswer): void {
    this.defaultAnswer = answer;
  }

  /** The answer for texts that contain `fragment`; replaces an earlier rule for it. */
  answerFor(fragment: string, answer: StubAnswer): void {
    this.rules = [{ fragment, answer }, ...this.rules.filter((r) => r.fragment !== fragment)];
  }

  /** Answer the held requests, or those whose text contains `fragment`. */
  release(fragment = "", answer: FinalAnswer = "healthy"): void {
    const matches = (r: OpenRequest) => r.answer === "hold" && r.text.includes(fragment);
    const held = this.open.filter(matches);
    this.open = this.open.filter((r) => !matches(r));
    for (const { text, res } of held) this.respond(res, text, answer);
  }

  countReceived(fragment: string): number {
    return this.received.filter((t) => t.includes(fragment)).length;
  }

  /** End every open request with an error, forget the rules, answer healthily again. */
  reset(): void {
    const open = this.open;
    this.open = [];
    for (const { res } of open) res.destroy();
    this.rules = [];
    this.defaultAnswer = "healthy";
    this.received = [];
  }

  async close(): Promise<void> {
    this.reset();
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse): void {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      if (req.url === "/health") {
        if (this.defaultAnswer === "down") res.destroy();
        else res.writeHead(200).end("ok");
        return;
      }
      const { input } = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { input: string };
      this.received.push(input);
      const answer = this.rules.find((r) => input.includes(r.fragment))?.answer ?? this.defaultAnswer;
      if (answer === "hold" || answer === "hang") this.open.push({ text: input, answer, res });
      else if (answer === "down") res.destroy();
      else this.respond(res, input, answer);
    });
  }

  private respond(res: http.ServerResponse, text: string, answer: FinalAnswer): void {
    if (answer === "healthy" || "vectorLength" in answer) {
      const length = answer === "healthy" ? VECTOR_LENGTH : answer.vectorLength;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ index: 0, embedding: vectorFor(text, length) }] }));
    } else {
      res.writeHead(answer.status, { "Content-Type": "text/plain" });
      res.end(answer.body ?? "refused by the stub");
    }
  }
}
