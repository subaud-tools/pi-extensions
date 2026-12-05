// A tiny shared channel for tests: a unix socket server that records each
// connection's first line (the hello), then answers initialize and
// tools/list like a channel server and pushes one channel notification after
// tools/list. With dropFirstListing, the first connection is closed when it
// asks for tools/list, as a shared channel exiting for a new binary would.
// With dropEveryConnection, every connection is closed just after tools/list
// is answered: a shared channel that keeps closing live connections.
import { createServer } from "node:net";
import type { Socket } from "node:net";

export type FakeShared = {
  path: string;
  // Every connection's lines, in order; the hello is lines[0].
  connections: Array<{ lines: Array<Record<string, unknown>> }>;
  close(): Promise<void>;
  // Exits the way tools-common's shared channel does for a new binary: stop
  // accepting (removing the socket), then end each connection's session, so
  // every client sees its connection close. A new channel may then listen on
  // the same path.
  drain(): Promise<void>;
};

export async function fakeSharedChannel(
  path: string,
  toolName = "shared_status",
  opts: { dropFirstListing?: boolean; dropEveryConnection?: boolean } = {},
): Promise<FakeShared> {
  const connections: FakeShared["connections"] = [];
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    const conn = { lines: [] as Array<Record<string, unknown>> };
    connections.push(conn);
    const send = (msg: unknown) => socket.write(JSON.stringify(msg) + "\n");
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf-8");
      let nl = buffer.indexOf("\n");
      while (nl >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        nl = buffer.indexOf("\n");
        if (line === "") continue;
        const msg = JSON.parse(line) as Record<string, unknown>;
        conn.lines.push(msg);
        if (conn.lines.length === 1) continue; // the hello
        if (msg.method === "initialize") {
          send({ jsonrpc: "2.0", id: msg.id, result: {
            capabilities: { experimental: { "claude/channel": {} }, tools: {} },
            instructions: "FAKE SHARED INSTRUCTIONS",
            protocolVersion: "2025-06-18",
            serverInfo: { name: "fake-shared", version: "0.0.1" },
          } });
        } else if (msg.method === "tools/list") {
          if (opts.dropFirstListing && connections.length === 1) {
            socket.destroy();
            return;
          }
          send({ jsonrpc: "2.0", id: msg.id, result: { tools: [{
            name: toolName, description: "Report shared status", inputSchema: { type: "object", properties: {} },
          }] } });
          if (opts.dropEveryConnection) setTimeout(() => socket.end(), 20);
          setTimeout(() => send({ jsonrpc: "2.0", method: "notifications/claude/channel", params: {
            content: "shared: something happened", meta: { intent: "fyi" },
          } }), 50);
        } else if (msg.method === "tools/call") {
          send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "shared ok" }] } });
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(path, resolve));
  return {
    path,
    connections,
    close: () => new Promise<void>((resolve) => {
      for (const s of sockets) s.destroy();
      server.close(() => resolve());
    }),
    drain: () => new Promise<void>((resolve) => {
      server.close(() => resolve());
      for (const s of sockets) s.end();
    }),
  };
}
