import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { request } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createProxyServer } from "../src/server.js";
import { remoteFromEnv } from "../src/platform.js";
import { owner, signIn, signInOwner } from "./owner.js";

const stdio = { type: "stdio", command: process.execPath, args: [resolve("test/stdio-fixture.mjs")] };

/** A raw request, since fetch cannot set Host; resolves status and parsed JSON. */
function send(
  port: number,
  path: string,
  headers: Record<string, string>,
  method = "GET",
  value?: unknown,
) {
  return new Promise<{ status: number; data: any; cookies: string[] }>((done, fail) => {
    const req = request(`http://127.0.0.1:${port}${path}`, { method, headers }, (res) => {
      let text = "";
      res.on("data", (chunk) => (text += chunk));
      res.on("end", () =>
        done({
          status: res.statusCode ?? 0,
          data: text ? JSON.parse(text) : undefined,
          cookies: (res.headers["set-cookie"] ?? []).map((c) => c.split(";")[0]),
        }),
      );
    });
    req.on("error", fail);
    req.end(value === undefined ? undefined : JSON.stringify(value));
  });
}

async function daemon() {
  const dir = await mkdtemp(join(tmpdir(), "mcproxy-access-"));
  const remote = { origins: ["http://lan.example:7434", "https://mcp.example.com"], bind: "127.0.0.1", port: 0 };
  const server = await createProxyServer({ stateDir: dir, port: 0, remote });
  const json = { "X-Mcproxy-Request": "1", "Content-Type": "application/json" };
  /** Management call on the loopback origin as the account behind `cookie`. */
  const as = (cookie: string) => async (path: string, method = "GET", value?: unknown) => {
    const response = await fetch(server.url + path, {
      method,
      headers: { ...json, Cookie: cookie },
      ...(value === undefined ? {} : { body: JSON.stringify(value) }),
    });
    return { status: response.status, data: response.status === 204 ? undefined : await response.json() };
  };
  return {
    server,
    json,
    as,
    async close() {
      await server.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

async function connect(endpoint: string, token: string) {
  const client = new Client({ name: "test", version: "1" });
  const transport = new StreamableHTTPClientTransport(new URL(endpoint), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  await client.connect(transport, { timeout: 5000 });
  return { client, transport };
}

test("remote origins share one listener that never passes for the loopback origin", async () => {
  const env = await daemon();
  const port = env.server.remotePort!;
  try {
    const lan = { Host: "lan.example:7434" };
    assert.equal((await send(port, "/api/setup", lan)).data.needed, true);
    assert.equal((await send(port, "/api/health", { Host: "evil.example" })).status, 403, "unknown host");
    assert.equal(
      (await send(port, "/api/health", { Host: new URL(env.server.url).host })).status,
      403,
      "a loopback Host through the remote listener is refused",
    );
    assert.equal(
      (await send(env.server.port, "/api/health", lan)).status,
      403,
      "the loopback listener never answers for a remote host",
    );
    assert.equal(
      (await send(port, "/api/health", { ...lan, Origin: "https://mcp.example.com" })).status,
      403,
      "each remote host only accepts its own origin",
    );
    const setup = await send(port, "/api/setup", { ...lan, ...env.json }, "POST", owner);
    assert.equal(setup.status, 403, "the first account is claimed only from loopback");
    assert.equal(setup.data.error.code, "setup_local");
    await signInOwner(env.server.url);
    assert.equal(
      (await send(env.server.port, "/api/setup", env.json, "POST", owner)).status,
      409,
      "setup runs once",
    );
    assert.equal((await send(port, "/api/providers", lan)).status, 401, "management needs a session");

    // Signing in on a remote origin gives a session there, and views use that origin.
    const domain = { Host: "mcp.example.com", Origin: "https://mcp.example.com", ...env.json };
    const signedIn = await send(port, "/api/auth/sign-in/email", domain, "POST", owner);
    assert.equal(signedIn.status, 200);
    assert.ok(signedIn.cookies.some((c) => c.startsWith("__Secure-")), "https origins get secure cookies");
    const session = { ...domain, Cookie: signedIn.cookies.join("; ") };
    const created = await send(port, "/api/providers", session, "POST", { name: "Notes", slug: "notes", transport: stdio });
    assert.equal(created.status, 201);
    const profile = await send(port, `/api/providers/${created.data.provider.id}/profiles`, session, "POST", {
      name: "Work",
      slug: "work",
      auth: { type: "none" },
    });
    assert.equal(profile.data.profile.endpoint, "https://mcp.example.com/mcps/notes/work");
    assert.equal(
      (await send(port, "/api/auth/sign-up/email", domain, "POST", { ...owner, email: "x@example.com" })).status,
      404,
      "sign-up and other Better Auth routes stay closed",
    );

    // Behind a local proxy every browser shares its socket, so each gets the
    // sign-in budget of the address the proxy forwarded, not one shared budget.
    const wrong = { ...owner, password: "not-the-password" };
    for (let attempt = 0; attempt < 12; attempt++)
      await send(port, "/api/auth/sign-in/email", { ...domain, "X-Forwarded-For": "100.64.0.9" }, "POST", wrong);
    assert.equal(
      (await send(port, "/api/auth/sign-in/email", { ...domain, "X-Forwarded-For": "100.64.0.9" }, "POST", owner)).status,
      429,
      "the guessing client is limited",
    );
    assert.equal(
      (await send(port, "/api/auth/sign-in/email", { ...domain, "X-Forwarded-For": "spoofed, 100.64.0.10" }, "POST", owner))
        .status,
      200,
      "another client behind the same proxy still signs in",
    );
    // A peer inventing a new forwarded address per guess still hits its own cap.
    let capped = 0;
    for (let attempt = 0; attempt < 60; attempt++) {
      const forged = { ...domain, "X-Forwarded-For": `198.51.100.${attempt}` };
      if ((await send(port, "/api/auth/sign-in/email", forged, "POST", wrong)).status === 429) capped++;
    }
    assert.ok(capped >= 50, "forged forwarding headers buy at most a few fresh budgets a minute");
    assert.equal(
      (await send(port, "/api/auth/sign-in/email", { ...domain, "X-Forwarded-For": "100.64.0.10" }, "POST", owner)).status,
      200,
      "clients already signed in through the proxy are not locked out by the flood",
    );
  } finally {
    await env.close();
  }
});

test("members see and use only what they are granted, and devices only what their rules allow", async () => {
  const env = await daemon();
  try {
    const admin = env.as(await signInOwner(env.server.url));
    const notes = (await admin("/api/providers", "POST", { name: "Notes", slug: "notes", transport: stdio })).data.provider;
    const docs = (await admin("/api/providers", "POST", { name: "Docs", slug: "docs", transport: stdio })).data.provider;
    const work = (await admin(`/api/providers/${notes.id}/profiles`, "POST", { name: "Work", slug: "work", auth: { type: "none" } })).data;
    const home = (await admin(`/api/providers/${notes.id}/profiles`, "POST", { name: "Home", slug: "home", auth: { type: "none" } })).data;
    await admin(`/api/providers/${docs.id}/profiles`, "POST", { name: "Main", slug: "main", auth: { type: "none" } });
    const root = (await admin(`/api/providers/${notes.id}/root`, "POST")).data;

    const member = { name: "Member", email: "member@example.com", password: "member-password", role: "member" };
    const created = await admin("/api/users", "POST", {
      ...member,
      targets: [{ providerId: notes.id, profileId: work.profile.id }],
    });
    assert.equal(created.status, 201, JSON.stringify(created.data));
    const you = env.as(await signIn(env.server.url, member));
    assert.equal((await you("/api/me")).data.user.role, "member");
    assert.deepEqual((await you("/api/providers")).data.providers.map((p: { slug: string }) => p.slug), ["notes"]);
    assert.deepEqual((await you(`/api/providers/${notes.id}/profiles`)).data.profiles.map((p: { slug: string }) => p.slug), ["work"]);
    assert.equal((await you(`/api/providers/${docs.id}/profiles`)).status, 404, "ungranted MCPs are invisible");
    assert.equal((await you("/api/providers", "POST", { name: "X", slug: "x", transport: stdio })).status, 403);
    assert.equal((await you(`/api/profiles/${work.profile.id}/token`)).status, 403, "endpoint tokens are admin-only");
    assert.equal((await you("/api/users")).status, 403);
    assert.equal(
      (await you("/api/devices", "POST", { name: "Wide", access: { mode: "rules", targets: [{ providerId: notes.id }] } })).status,
      403,
      "a device cannot reach past its owner",
    );

    // The member's device reaches their one profile, and the root narrowed to it.
    const laptop = (await you("/api/devices", "POST", { name: "Laptop", access: { mode: "owner" } })).data;
    assert.equal(laptop.device.access.mode, "owner");
    const ok = await connect(work.profile.endpoint, laptop.accessToken);
    assert.ok((await ok.client.listTools()).tools.length > 0);
    await assert.rejects(connect(home.profile.endpoint, laptop.accessToken), /403|not allowed/);
    const viaRoot = await connect(root.root.endpoint, laptop.accessToken);
    const names = (await viaRoot.client.listTools()).tools.map((t) => t.name);
    assert.ok(names.length > 0 && names.every((n) => n.startsWith("work_")), names.join());
    await viaRoot.transport.terminateSession().catch(() => {});

    // A device session belongs to that device: the endpoint token cannot ride it.
    const hijack = await fetch(work.profile.endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${work.accessToken}`,
        "Mcp-Session-Id": ok.transport.sessionId!,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/list" }),
    });
    assert.equal(hijack.status, 404);

    // Members see only their own profiles among a root's members.
    const seen = (await you("/api/providers")).data.providers.find((p: { id: string }) => p.id === notes.id);
    assert.deepEqual(seen.root.members.map((m: { profileId: string }) => m.profileId), [work.profile.id]);

    // Deleting a profile the device never reached still moves the root's prefixes, so its session ends.
    const narrowRoot = await connect(root.root.endpoint, laptop.accessToken);
    assert.ok((await narrowRoot.client.listTools()).tools.every((t) => t.name.startsWith("work_")));
    assert.equal((await admin(`/api/profiles/${home.profile.id}`, "DELETE")).status, 204);
    await assert.rejects(narrowRoot.client.listTools(), "a session on stale prefixes ends");
    const relisted = await connect(root.root.endpoint, laptop.accessToken);
    assert.ok((await relisted.client.listTools()).tools.every((t) => !t.name.startsWith("work_")), "one profile, no prefix");
    await relisted.transport.terminateSession().catch(() => {});

    // Re-sending the same grants with a password reset keeps the device connected.
    const userId = created.data.user.id;
    const same = await admin(`/api/users/${userId}`, "PATCH", {
      password: "member-password",
      targets: [{ providerId: notes.id, profileId: work.profile.id }],
    });
    assert.equal(same.status, 200);
    assert.ok((await ok.client.listTools()).tools.length > 0, "unchanged grants keep sessions");
    assert.equal((await you("/api/me")).status, 401, "a password reset signs the member out");
    const again = env.as(await signIn(env.server.url, member));
    assert.equal((await again("/api/me")).status, 200);

    // Revoking the grant locks the device out; admins cannot leave zero admins.
    assert.equal((await admin(`/api/users/${userId}`, "PATCH", { targets: [] })).status, 200);
    await assert.rejects(ok.client.listTools(), "the device's session closed with its access");
    await assert.rejects(connect(work.profile.endpoint, laptop.accessToken), /403|not allowed/);
    const me = (await admin("/api/me")).data.user;
    assert.equal((await admin(`/api/users/${me.id}`, "PATCH", { role: "member" })).status, 409);

    // An admin device in rules mode reaches only its targets.
    const phone = (await admin("/api/devices", "POST", {
      name: "Phone",
      access: { mode: "rules", targets: [{ providerId: docs.id }] },
    })).data;
    await assert.rejects(connect(work.profile.endpoint, phone.accessToken), /403|not allowed/);
    assert.equal((await admin(`/api/devices/${phone.device.id}`, "DELETE")).status, 204);
    await assert.rejects(connect(work.profile.endpoint, phone.accessToken), /401|bearer token/);

    // Role and password changes go through Better Auth's admin routes as the caller.
    assert.equal((await admin(`/api/users/${userId}`, "PATCH", { role: "admin", password: "renewed-password" })).status, 200);
    const promoted = env.as(await signIn(env.server.url, { email: member.email, password: "renewed-password" }));
    assert.equal((await promoted("/api/me")).data.user.role, "admin");
    assert.equal((await admin(`/api/users/${me.id}`, "PATCH", { role: "member" })).status, 200, "another admin remains");
    assert.equal((await admin("/api/users")).status, 403, "the demoted caller lost admin");
    assert.equal((await promoted(`/api/users/${me.id}`, "PATCH", { role: "admin" })).status, 200);

    assert.equal((await admin(`/api/users/${userId}`, "DELETE")).status, 204);
    await assert.rejects(connect(work.profile.endpoint, laptop.accessToken), /401|bearer token/);
    assert.equal((await again("/api/me")).status, 401, "removed users are signed out");
  } finally {
    await env.close();
  }
});

test("remote origins come from MCPROXY_ORIGINS and the older tailnet settings", () => {
  assert.equal(remoteFromEnv({}), undefined);
  assert.deepEqual(remoteFromEnv({ MCPROXY_ORIGINS: "http://192.168.1.20:7434, https://mcp.example.com/" }), {
    origins: ["http://192.168.1.20:7434", "https://mcp.example.com"],
    bind: "127.0.0.1",
    port: 7434,
  });
  assert.deepEqual(
    remoteFromEnv({ MCPROXY_TAILNET_ORIGIN: "https://box.example.ts.net", MCPROXY_TAILNET_PORT: "9000", MCPROXY_BIND: "0.0.0.0" }),
    { origins: ["https://box.example.ts.net"], bind: "0.0.0.0", port: 9000 },
  );
  assert.throws(() => remoteFromEnv({ MCPROXY_ORIGINS: "https://box.example.ts.net/ui" }));
  assert.throws(() => remoteFromEnv({ MCPROXY_ORIGINS: "box.example.ts.net" }));
  assert.throws(() => remoteFromEnv({ MCPROXY_ORIGINS: "https://a.example,https://a.example" }));
  assert.throws(() => remoteFromEnv({ MCPROXY_ORIGINS: "https://a.example", MCPROXY_REMOTE_PORT: "70000" }));
});

test("the client ID origin must be one of the remote https origins", () => {
  const origins = "http://192.168.1.20:7434,https://mcp.example.com";
  assert.equal(
    remoteFromEnv({ MCPROXY_ORIGINS: origins, MCPROXY_CLIENT_ID_ORIGIN: "https://mcp.example.com/" })?.clientIdOrigin,
    "https://mcp.example.com",
  );
  assert.throws(() => remoteFromEnv({ MCPROXY_ORIGINS: origins, MCPROXY_CLIENT_ID_ORIGIN: "http://192.168.1.20:7434" }));
  assert.throws(() => remoteFromEnv({ MCPROXY_ORIGINS: origins, MCPROXY_CLIENT_ID_ORIGIN: "https://other.example.com" }));
  assert.throws(() => remoteFromEnv({ MCPROXY_CLIENT_ID_ORIGIN: "https://mcp.example.com" }));
});
