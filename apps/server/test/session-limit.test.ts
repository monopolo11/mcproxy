import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { createProxyServer } from "../src/server.js";
import { ownerOf } from "./owner.js";

const message = z.object({ id: z.number().optional(), method: z.string() });

/** An HTTP upstream that can leave chosen methods unanswered until released. */
async function upstream() {
  const holding = new Set<string>();
  const held: { method: string; answer: () => void }[] = [];
  /** Sessions the daemon opened here and has not ended. */
  const open = new Set<string>();
  const reply = (res: ServerResponse, id: number, result: object, headers = {}) =>
    res
      .writeHead(200, { "Content-Type": "application/json", ...headers })
      .end(JSON.stringify({ jsonrpc: "2.0", id, result }));
  const server = createServer(async (req, res) => {
    if (req.method === "DELETE") {
      const answer = () => {
        open.delete(String(req.headers["mcp-session-id"]));
        res.writeHead(200).end();
      };
      if (holding.has("DELETE")) held.push({ method: "DELETE", answer });
      else answer();
      return;
    }
    if (req.method !== "POST") return void res.writeHead(405).end();
    let body = "";
    for await (const chunk of req) body += chunk;
    const { id, method } = message.parse(JSON.parse(body));
    if (id === undefined) return void res.writeHead(202).end();
    const answer = () => {
      if (method !== "initialize")
        return void reply(res, id, { tools: [{ name: "echo", inputSchema: { type: "object" } }] });
      const session = randomUUID();
      open.add(session);
      reply(
        res,
        id,
        { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "slow", version: "1" } },
        { "mcp-session-id": session },
      );
    };
    if (holding.has(method)) held.push({ method, answer });
    else answer();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    holding,
    held,
    open,
    release(count = held.length) {
      for (const { answer } of held.splice(0, count)) answer();
    },
    async close() {
      server.closeAllConnections();
      server.close();
    },
  };
}

/** A daemon with one profile endpoint and one toolkit over the same upstream. */
async function setup(t: TestContext) {
  const logs = t.mock.method(console, "log", () => {});
  const slow = await upstream();
  const dir = await mkdtemp(join(tmpdir(), "mcproxy-limit-"));
  const daemon = await createProxyServer({ stateDir: dir, port: 0 });
  t.after(async () => {
    await daemon.close();
    await slow.close();
    await rm(dir, { recursive: true, force: true });
  });
  const cookie = await ownerOf(daemon, { cleanup: () => rm(dir, { recursive: true, force: true }) });
  const create = async (path: string, value: unknown) => {
    const response = await fetch(daemon.url + path, {
      method: "POST",
      headers: { "X-Mcproxy-Request": "1", "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify(value),
    });
    assert.equal(response.status, 201);
    return response.json();
  };
  const { provider } = z.object({ provider: z.object({ id: z.string() }) }).parse(
    await create("/api/providers", { name: "Slow", slug: "slow", transport: { type: "http", url: slow.url } }),
  );
  const endpoint = z.object({ endpoint: z.string() });
  const profile = z
    .object({ profile: endpoint.extend({ id: z.string() }), accessToken: z.string() })
    .parse(await create(`/api/providers/${provider.id}/profiles`, { name: "A", slug: "a", auth: { type: "none" } }));
  const toolkit = z
    .object({ toolkit: endpoint, accessToken: z.string() })
    .parse(await create("/api/toolkits", { name: "Kit", slug: "kit", profileIds: [profile.profile.id] }));

  function client(url: string, token: string) {
    const send = (method: "POST" | "GET" | "DELETE", session?: string, body?: object) =>
      fetch(url, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json, text/event-stream",
          "Content-Type": "application/json",
          ...(session ? { "mcp-session-id": session } : {}),
        },
        ...(body ? { body: JSON.stringify({ jsonrpc: "2.0", ...body }) } : {}),
      });
    const initialize = () =>
      send("POST", undefined, {
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } },
      });
    return {
      initialize,
      async open() {
        const response = await initialize();
        assert.equal(response.status, 200);
        await response.text();
        return response.headers.get("mcp-session-id")!;
      },
      /** A request that reaches the upstream only for methods it is holding. */
      async request(session: string, method: "ping" | "tools/list" | "tools/call" = "ping") {
        const params = method === "tools/call" ? { name: "slow_echo" } : {};
        const response = await send("POST", session, { id: 2, method, params });
        return { status: response.status, body: await response.text() };
      },
      listen: (session: string) => send("GET", session),
      end: async (session: string) => (await send("DELETE", session)).text(),
    };
  }
  const direct = client(profile.profile.endpoint, profile.accessToken);
  const kit = client(toolkit.toolkit.endpoint, toolkit.accessToken);
  return {
    daemon,
    slow,
    direct,
    kit,
    /** Opens idle toolkit sessions, which hold no upstream, up to `total`. */
    async fill(total: number) {
      while (daemon.sessionCount() < total) await kit.open();
    },
    evictions: () => logs.mock.calls.filter((c) => String(c.arguments[0]).includes("reason=session-limit")).length,
  };
}
/** Waits for requests to reach the upstream, failing rather than hanging. */
async function until(done: () => boolean) {
  for (let i = 0; i < 500 && !done(); i++) await delay(10);
  assert.ok(done());
}
async function assertGone(response: Promise<{ status: number; body: string }>) {
  const { status, body } = await response;
  assert.equal(status, 404);
  assert.match(body, /Session not found/);
}

test("a full daemon closes the session idle longest, profile or toolkit", async (t) => {
  const env = await setup(t);
  const used = await env.direct.open();
  const oldProfile = await env.direct.open();
  const oldToolkit = await env.kit.open();
  await env.fill(256);
  // Opened first but used since, so it is no longer the longest idle.
  assert.equal((await env.direct.request(used)).status, 200);

  const first = await env.kit.open();
  assert.equal(env.daemon.sessionCount(), 256);
  await assertGone(env.direct.request(oldProfile));
  await env.direct.open();
  assert.equal(env.daemon.sessionCount(), 256);
  await assertGone(env.kit.request(oldToolkit));
  assert.equal((await env.direct.request(used)).status, 200);
  assert.equal(env.evictions(), 2);

  // A session that ends frees its place, so the next one closes nothing.
  await env.kit.end(first);
  await env.direct.open();
  await env.direct.end(used);
  await env.kit.open();
  assert.equal(env.daemon.sessionCount(), 256);
  assert.equal(env.evictions(), 2);
});

test("a request in progress keeps a session open, a listening stream does not", async (t) => {
  const env = await setup(t);
  const busyProfile = await env.direct.open();
  const busyToolkit = await env.kit.open();
  const listening = await env.direct.open();
  const listeningToolkit = await env.kit.open();
  env.slow.holding.add("ping").add("tools/list");
  const requests = [env.direct.request(busyProfile), env.kit.request(busyToolkit, "tools/list")];
  await until(() => env.slow.held.length === 2);
  const streams = [await env.direct.listen(listening), await env.kit.listen(listeningToolkit)];
  await env.fill(256);

  await env.kit.open();
  await env.kit.open();
  for (const stream of streams) {
    assert.equal(stream.status, 200);
    await stream.text(); // Ends because the session closed.
  }
  await assertGone(env.direct.request(listening));
  await assertGone(env.kit.request(listeningToolkit));
  env.slow.release();
  for (const request of requests) assert.equal((await request).status, 200);
});

test("when every session has a request in progress a new one is refused", async (t) => {
  const env = await setup(t);
  const sessions = [];
  for (let i = 0; i < 256; i++) {
    const client = i % 2 ? env.kit : env.direct;
    sessions.push({ client, id: await client.open(), method: i % 2 ? "tools/list" : "ping" } as const);
  }
  env.slow.holding.add("ping").add("tools/list");
  const requests = sessions.map((s) => s.client.request(s.id, s.method));
  await until(() => env.slow.held.length === 256);

  for (const client of [env.direct, env.kit]) {
    const refused = await client.initialize();
    assert.equal(refused.status, 503);
    assert.match(await refused.text(), /session_limit/);
  }
  assert.equal(env.daemon.sessionCount(), 256);

  env.slow.release(1);
  await until(() => env.slow.held.length === 255);
  await Promise.race(requests);
  await env.kit.open();
  assert.equal(env.daemon.sessionCount(), 256);
  env.slow.release();
  await Promise.all(requests);
});

test("initializes arriving at once never exceed the limit", async (t) => {
  const env = await setup(t);
  env.slow.holding.add("initialize");
  // None can be closed while the upstream has yet to answer its initialize.
  const opening = Array.from({ length: 264 }, () => env.direct.initialize());
  await until(() => env.slow.held.length >= 256);
  await delay(200);
  assert.equal(env.daemon.sessionCount(), 256);
  env.slow.release();
  const statuses = (await Promise.all(opening)).map((r) => r.status);
  assert.equal(statuses.filter((s) => s === 200).length, 256);
  assert.equal(statuses.filter((s) => s === 503).length, 8);

  // With idle sessions to close, all are accepted and the total holds.
  env.slow.holding.clear();
  await Promise.all([...Array.from({ length: 8 }, () => env.direct.open()), ...Array.from({ length: 8 }, () => env.kit.open())]);
  assert.equal(env.daemon.sessionCount(), 256);
});

test("sessions still close after thirty idle minutes", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.now() });
  const env = await setup(t);
  await env.direct.open();
  await env.kit.open();
  t.mock.timers.tick(30 * 60_000);
  assert.equal(env.daemon.sessionCount(), 2);
  t.mock.timers.tick(60_000);
  assert.equal(env.daemon.sessionCount(), 0);
});

test("shutdown waits for sessions that are already closing", async (t) => {
  const env = await setup(t);
  const profile = await env.direct.open();
  const toolkit = await env.kit.open();
  await env.kit.request(toolkit, "tools/list");
  env.slow.holding.add("DELETE");
  await env.direct.end(profile);
  await env.kit.end(toolkit);
  await until(() => env.slow.held.length === 2);
  assert.equal(env.daemon.sessionCount(), 0);

  let closed = false;
  // A second caller, such as a signal during an update's restart, waits too.
  const closing = Promise.race([env.daemon.close(), env.daemon.close()]).then(() => (closed = true));
  assert.equal((await env.direct.initialize()).status, 503);
  for (let left = 2; left > 0; left--) {
    await delay(50);
    assert.equal(closed, false);
    env.slow.release(1);
  }
  await closing;
  assert.equal(env.slow.open.size, 0);
});

test("a toolkit request that outlives its session opens no new upstream", async (t) => {
  const env = await setup(t);
  const session = await env.kit.open();
  env.slow.holding.add("tools/list").add("DELETE");
  // Calling before listing makes the daemon list first, so it connects again to call.
  const call = env.kit.request(session, "tools/call").catch(() => {});
  await until(() => env.slow.held.length === 1);
  await env.kit.end(session);
  await until(() => env.slow.held.length === 2);
  env.slow.release(1);
  await delay(100);
  env.slow.release();
  await call;
  await env.daemon.close();
  assert.equal(env.slow.open.size, 0);
});

test("a session whose upstream never initialized is closed", async (t) => {
  const env = await setup(t);
  await env.slow.close();
  const response = await env.direct.initialize();
  assert.match(await response.text(), /Upstream request failed/);
  await until(() => env.daemon.sessionCount() === 0);
});
