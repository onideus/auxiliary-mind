// Preloaded into a spawned server (NODE_OPTIONS=--import) to simulate a fault in
// our own code: building the per-request McpServer throws. /health still answers.
import { McpServer } from "@modelcontextprotocol/server";

McpServer.prototype.registerPrompt = () => {
  throw new Error("simulated registration fault");
};
