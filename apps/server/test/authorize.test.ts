import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { OAuthClientInformationMixed, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { createProxyServer } from "../src/server.js";
import { publicFetch } from "../src/authorize.js";
import { ownerOf } from "./owner.js";

const clientId = "https://client.example/mcp-client.json";
/** The client's metadata document; its loopback redirect has no port, the request picks one. */
const document = {
  client_id: clientId,
  client_name: "Test Client",
  redirect_uris: ["http://127.0.0.1/callback"],
  token_endpoint_auth_method: "none",
};

/** A daemon with one stdio profile, whose client metadata fetches hit `document`. */
async function setup() {
  const dir = await mkdtemp(join(tmpdir(), "mcproxy-authorize-"));
  const daemon = await createProxyServer({
    stateDir: dir,
    port: 0,
    clientFetch: async (url) =>
      String(url) === clientId ? Response.json(document) : new Response("missing", { status: 404 }),
  });
  const cookie = await ownerOf(daemon, { cleanup: () => rm(dir, { recursive: true, force: true }) });
  const api = async (path: string, method = "GET", value?: unknown) => {
    const response = await fetch(daemon.url + path, {
      method,
      headers: { "X-Mcproxy-Request": "1", "Content-Type": "application/json", Cookie: cookie },
      ...(value === undefined ? {} : { body: JSON.stringify(value) }),
    });
    return { status: response.status, data: await response.json() };
  };
  const { data: created } = await api("/api/providers", "POST", {
    name: "Local",
    slug: "local",
    transport: { type: "stdio", command: process.execPath, args: [resolve("test/stdio-fixture.mjs")] },
  });
  const { data: profile } = await api(`/api/providers/${created.provider.id}/profiles`, "POST", {
    name: "A",
    slug: "a",
    auth: { type: "none" },
  });
  return {
    daemon,
    api,
    endpoint: new URL(profile.profile.endpoint),
    async close() {
      await daemon.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

/** An MCP client's OAuth state, kept in memory, identified by `clientId`. */
function clientProvider(redirectUrl: string) {
  let information: OAuthClientInformationMixed | undefined;
  let tokens: OAuthTokens | undefined;
  let verifier = "";
  let authorization: URL | undefined;
  const provider: OAuthClientProvider = {
    redirectUrl,
    clientMetadataUrl: clientId,
    clientMetadata: { client_name: "Test Client", redirect_uris: [redirectUrl] },
    state: () => "client-state",
    clientInformation: () => information,
    saveClientInformation: (value) => void (information = value),
    tokens: () => tokens,
    saveTokens: (value) => void (tokens = value),
    redirectToAuthorization: (url) => void (authorization = url),
    saveCodeVerifier: (value) => void (verifier = value),
    codeVerifier: () => verifier,
  };
  return { provider, authorization: () => authorization, tokens: () => tokens };
}

test("an MCP client authorizes with its metadata document and gets a device", async () => {
  const env = await setup();
  try {
    const client = clientProvider("http://127.0.0.1:43123/callback");
    const transport = new StreamableHTTPClientTransport(env.endpoint, { authProvider: client.provider });
    await assert.rejects(new Client({ name: "test", version: "1" }).connect(transport), /Unauthorized/);
    const authorize = client.authorization();
    assert.ok(authorize, "the 401 led the client to this daemon's authorization endpoint");
    assert.equal(authorize.origin + authorize.pathname, env.daemon.url + "/oauth/authorize");
    assert.equal(authorize.searchParams.get("client_id"), clientId);

    const described = await env.api(`/api/oauth/authorize${authorize.search}`);
    assert.equal(described.status, 200, JSON.stringify(described.data));
    assert.deepEqual(described.data.client, {
      clientId,
      clientName: "Test Client",
      clientHost: "client.example",
      redirectUri: "http://127.0.0.1:43123/callback",
    });
    const params = Object.fromEntries(authorize.searchParams);
    const approved = await env.api("/api/oauth/authorize", "POST", { ...params, approve: true });
    const back = new URL(approved.data.redirect);
    assert.equal(back.origin + back.pathname, "http://127.0.0.1:43123/callback");
    assert.equal(back.searchParams.get("state"), "client-state");
    assert.equal(back.searchParams.get("iss"), env.daemon.url);
    const code = back.searchParams.get("code")!;

    await transport.finishAuth(code);
    const connected = new Client({ name: "test", version: "1" });
    await connected.connect(new StreamableHTTPClientTransport(env.endpoint, { authProvider: client.provider }));
    assert.ok((await connected.listTools()).tools.length > 0);
    await connected.close();

    const { data } = await env.api("/api/devices");
    assert.deepEqual(
      data.devices.map((d: { name: string; access: unknown }) => [d.name, d.access]),
      [["Test Client", { mode: "owner" }]],
    );
    const replay = await fetch(env.daemon.url + "/oauth/token", {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        code_verifier: await client.provider.codeVerifier(),
        client_id: clientId,
        redirect_uri: "http://127.0.0.1:43123/callback",
      }),
    });
    assert.equal(replay.status, 400);
    assert.equal((await replay.json()).error, "invalid_grant", "a code works once");
  } finally {
    await env.close();
  }
});

test("authorization refuses redirects the document does not list and reports denial", async () => {
  const env = await setup();
  try {
    const request = {
      response_type: "code",
      client_id: clientId,
      redirect_uri: "http://127.0.0.1:43123/callback",
      code_challenge: "c".repeat(43),
      code_challenge_method: "S256",
      state: "s",
    };
    const query = (overrides: Record<string, string>) =>
      "/api/oauth/authorize?" + new URLSearchParams({ ...request, ...overrides });
    const elsewhere = await env.api(query({ redirect_uri: "https://evil.example/callback" }));
    assert.equal(elsewhere.status, 400);
    assert.equal(elsewhere.data.error.code, "invalid_redirect");
    const script = await env.api(query({ redirect_uri: "javascript:alert(1)" }));
    assert.equal(script.data.error.code, "invalid_redirect");
    const unknown = await env.api(query({ client_id: "https://client.example/other.json" }));
    assert.equal(unknown.data.error.code, "invalid_client");
    const foreign = await env.api(query({ resource: "https://other.example/mcps/local/a" }));
    assert.equal(foreign.data.error.code, "invalid_target");

    assert.equal(
      (await fetch(env.daemon.url + "/.well-known/openid-configuration")).status,
      404,
      "other discovery probes fall through to the next URL",
    );

    const denied = await env.api("/api/oauth/authorize", "POST", { ...request, approve: false });
    const back = new URL(denied.data.redirect);
    assert.equal(back.searchParams.get("error"), "access_denied");
    assert.equal(back.searchParams.get("state"), "s");
    assert.equal(back.searchParams.has("code"), false);
    assert.equal((await env.api("/api/devices")).data.devices.length, 0);
  } finally {
    await env.close();
  }
});

test("client metadata documents are never fetched from this machine or private networks", async () => {
  for (const url of ["https://127.0.0.1/doc.json", "https://[::1]/doc.json", "https://10.1.2.3/doc.json", "https://[::ffff:127.0.0.1]/doc.json", "https://[64:ff9b:1::a00:1]/doc.json", "https://localhost/doc.json"])
    await assert.rejects(publicFetch(new URL(url)), { code: "EINTERNAL" }, url);
});
