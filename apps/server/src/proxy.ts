import { AssociatedHTTPTransport } from "./http-relay.js";
import type { JSONRPCMessage, Tool } from "@modelcontextprotocol/sdk/types.js";
import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { DownstreamTransport } from "./downstream.js";
import { SessionLimit, type Slot } from "./session-limit.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  isInitializeRequest,
  isJSONRPCResultResponse,
  isJSONRPCRequest,
} from "@modelcontextprotocol/sdk/types.js";
import { AppError } from "./model.js";
import { Store, type Profile, type Secret } from "./store.js";
import { OAuth } from "./oauth.js";
import { isUntrustedCertificate, logger, reason } from "./log.js";
const log = logger("proxy");
/** Why a downstream session closed; profile and toolkit sessions share these. */
export type CloseReason =
  | "idle"
  | "session-limit"
  | "client-closed"
  | "upstream-closed"
  | "relay-failed"
  | "queue-overflow"
  | "initialize-rejected"
  | "upstream-failed"
  | "shutdown"
  | "token-rotated"
  | "credentials-changed"
  | "reconnected"
  | "profile-deleted"
  | "members-changed"
  | "toolkit-deleted"
  | "root-deleted"
  | "access-changed"
  | "device-deleted";
interface Session {
  profileId: string;
  /** Whose token opened it: `endpoint` or `device:<id>`; only they may use it. */
  principal: string;
  /** `provider/profile`, for logs. */
  label: string;
  down: DownstreamTransport;
  up: Transport;
  scope: Scope.Closeable;
  touched: number;
  slot: Slot;
  pending: JSONRPCMessage[];
  pendingBytes: number;
  get?: ServerResponse;
}
export class ProxyService extends Context.Service<
  ProxyService,
  ProxySessions
>()("mcproxy/ProxySessions") {}
/**
 * What the UI and API show when an upstream cannot be reached. Names the fix
 * for an untrusted certificate, since Node only reads extra CAs at startup.
 */
export function upstreamFailureMessage(error: unknown) {
  return isUntrustedCertificate(error)
    ? "Upstream certificate is not trusted. Behind a TLS-inspecting proxy, start mcproxy with NODE_EXTRA_CA_CERTS set to the proxy's CA bundle."
    : "Upstream connection or initialization failed";
}

export class ProxySessions {
  readonly sessions = new Map<string, Session>();
  /** Shared with toolkit and root sessions. */
  readonly limit = new SessionLimit();
  /** Teardowns in progress. Their sessions have left the map, so `dispose` waits for them here. */
  private readonly closing = new Set<Promise<void>>();
  private stopping = false;
  private readonly timer: ReturnType<typeof setInterval>;
  constructor(
    private readonly store: Store,
    private readonly oauth: OAuth,
  ) {
    this.timer = setInterval(() => {
      for (const [id, s] of this.sessions)
        if (Date.now() - s.touched > 30 * 60_000) void this.close(id, "idle");
    }, 60_000);
    this.timer.unref();
  }
  async upstream(profile: Profile): Promise<Transport> {
    const provider = this.store.provider(profile.providerId);
    await this.oauth.ready(profile.id);
    const secret = this.store.secret(profile.id);
    if (provider.transport.type === "stdio")
      return new StdioClientTransport({
        ...provider.transport,
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          HOME: process.env.HOME ?? "",
          ...(secret.auth.type === "env" ? secret.auth.env : {}),
        },
        stderr: "ignore",
      });
    const headers: Record<string, string> =
      secret.auth.type === "bearer"
        ? { Authorization: `Bearer ${secret.auth.token}` }
        : secret.auth.type === "headers"
          ? secret.auth.headers
          : {};
    return new AssociatedHTTPTransport(new URL(provider.transport.url), {
      requestInit: { headers },
      fetch: async (url, init) => {
        const request = {
          ...init,
          ...(init?.method === "DELETE"
            ? { signal: AbortSignal.timeout(2000) }
            : {}),
        };
        if (secret.auth.type !== "oauth") return fetch(url, request);
        await this.oauth.ready(profile.id);
        const accessToken = this.store.secret(profile.id).tokens?.access_token;
        const send = (accessToken: string | undefined) => {
          const headers = new Headers(init?.headers);
          if (accessToken)
            headers.set("Authorization", `Bearer ${accessToken}`);
          return fetch(url, { ...request, headers });
        };
        const response = await send(accessToken);
        if (response.status !== 401 || !accessToken) return response;
        await response.body?.cancel();
        await this.oauth.ready(profile.id, accessToken);
        return send(this.store.secret(profile.id).tokens?.access_token);
      },
    });
  }
  async close(id: string, why: CloseReason) {
    const s = this.sessions.get(id);
    if (!s) return;
    this.sessions.delete(id);
    this.limit.release(s.slot);
    log.info("session closed", { session: id, profile: s.label, reason: why });
    s.pending.length = 0;
    s.pendingBytes = 0;
    const closed = Effect.runPromise(Scope.close(s.scope, Exit.void));
    this.closing.add(closed);
    await closed.finally(() => this.closing.delete(closed));
  }
  async closeProfile(id: string, why: CloseReason) {
    await Promise.all(
      [...this.sessions]
        .filter(([, s]) => s.profileId === id)
        .map(([key]) => this.close(key, why)),
    );
  }
  /** Sessions opened by one principal, optionally only on one profile. */
  async closePrincipal(principal: string, why: CloseReason, profileId?: string) {
    await Promise.all(
      [...this.sessions]
        .filter(([, s]) => s.principal === principal && (!profileId || s.profileId === profileId))
        .map(([key]) => this.close(key, why)),
    );
  }
  async dispose() {
    this.stopping = true;
    clearInterval(this.timer);
    for (const id of [...this.sessions.keys()]) void this.close(id, "shutdown");
    await Promise.all(this.closing);
  }
  async handle(
    profile: Profile,
    principal: string,
    req: IncomingMessage,
    res: ServerResponse,
    body: unknown,
  ) {
    if (this.stopping)
      throw new AppError("shutting_down", "Daemon is shutting down", 503);
    const header = req.headers["mcp-session-id"];
    if (Array.isArray(header))
      throw new AppError("invalid_session", "Invalid session");
    let session = header ? this.sessions.get(header) : undefined;
    let initializedSessionId: string | undefined;
    if (header && (!session || session.profileId !== profile.id || session.principal !== principal))
      throw new AppError("invalid_session", "Session not found", 404);
    if (!session) {
      if (req.method !== "POST" || !isInitializeRequest(body))
        throw new AppError(
          "initialize_required",
          "Initialize a new session",
          400,
        );
      const id = randomUUID();
      const scope = Scope.makeUnsafe();
      const generation = this.store.generation(profile.id);
      const up = await this.upstream(profile);
      let slot: Slot;
      try {
        this.store.assertGeneration(profile.id, generation);
        if (this.stopping)
          throw new AppError("shutting_down", "Daemon is shutting down", 503);
        const current = this.store.profile(profile.id);
        if (
          current.tokenHash !== profile.tokenHash ||
          JSON.stringify(this.store.secret(profile.id).auth) !==
            JSON.stringify(this.store.vault.open<Secret>(profile.secret).auth)
        )
          throw new AppError(
            "profile_changed",
            "Profile changed. Initialize again",
            401,
          );
        // Claimed last, so a request refused above closes no one's session.
        slot = this.limit.claim(() => void this.close(id, "session-limit"));
      } catch (error) {
        await up.close().catch(() => {});
        throw error;
      }
      const down = new DownstreamTransport({
        sessionIdGenerator: () => id,
      });
      session = {
        profileId: profile.id,
        principal,
        label: this.store.label(profile),
        up,
        down,
        scope,
        touched: Date.now(),
        slot,
        pending: [],
        pendingBytes: 0,
      };
      const currentSession = session;
      this.sessions.set(id, session);
      initializedSessionId = id;
      const end = (why: CloseReason) => () => {
        void this.close(id, why);
      };
      const cleanup = end("relay-failed");
      up.onclose = end("upstream-closed");
      // The downstream transport closes when the client sends DELETE.
      down.onclose = end("client-closed");
      up.onerror = () => {};
      down.onerror = () => {};
      up.onmessage = (message) => {
        if (!this.sessions.has(id)) return;
        if (
          isJSONRPCResultResponse(message) &&
          typeof message.result.protocolVersion === "string"
        )
          up.setProtocolVersion?.(message.result.protocolVersion);
        const relatedRequestId =
          up instanceof AssociatedHTTPTransport
            ? up.associations.get(message)
            : undefined;
        const response = !("method" in message);
        if (
          !response &&
          relatedRequestId === undefined &&
          (!currentSession.get || currentSession.get.destroyed)
        ) {
          currentSession.pendingBytes += Buffer.byteLength(
            JSON.stringify(message),
          );
          if (
            currentSession.pending.length >= 128 ||
            currentSession.pendingBytes > 1024 * 1024
          ) {
            void this.close(id, "queue-overflow");
            return;
          }
          currentSession.pending.push(message);
          return;
        }
        void down.send(message, { relatedRequestId }).catch(cleanup);
      };
      down.onmessage = (message) => {
        void up.send(message).catch((error) => {
          // Closing the session cuts its requests off; that is no failure.
          if (!this.sessions.has(id)) return;
          log.warn("upstream request failed", {
            session: id,
            profile: currentSession.label,
            error: reason(error),
          });
          if (!isJSONRPCRequest(message)) return cleanup();
          void down
            .send({
              jsonrpc: "2.0",
              id: message.id,
              error: { code: -32000, message: "Upstream request failed" },
            })
            // Without an initialized upstream the session can never be used.
            .then(isInitializeRequest(message) ? end("upstream-failed") : undefined)
            .catch(cleanup);
        });
      };
      // Synchronous up to `up.start()`: a close in between would release the
      // upstream before it starts and leave its process running.
      Effect.runSync(
        Scope.addFinalizer(
          scope,
          Effect.promise(async () => {
            up.onmessage = undefined;
            down.onmessage = undefined;
            up.onclose = undefined;
            down.onclose = undefined;
            if (up instanceof StreamableHTTPClientTransport)
              await up.terminateSession().catch(() => {});
            await Promise.allSettled([up.close(), down.close()]);
          }),
        ),
      );
      try {
        await up.start();
        await down.start();
      } catch (error) {
        log.warn("upstream connect failed", {
          session: id,
          profile: currentSession.label,
          error: reason(error),
        });
        await this.close(id, "upstream-failed");
        throw new AppError(
          "upstream_failed",
          "Could not connect to upstream",
          502,
        );
      }
      log.info("session opened", { session: id, profile: currentSession.label });
    } else if (req.method !== "GET") this.limit.begin(session.slot);
    session.touched = Date.now();
    const active = session;
    try {
      const status = await session.down.handleNodeRequest(req, res, body, async () => {
        active.get = res;
        res.once("close", () => {
          if (active.get === res) active.get = undefined;
        });
        const queued = active.pending.splice(0);
        active.pendingBytes = 0;
        for (const message of queued) await active.down.send(message);
      });
      // A rejected initialize never gives the client a session ID to delete.
      if (initializedSessionId && status >= 400)
        await this.close(initializedSessionId, "initialize-rejected");
    } catch (error) {
      if (initializedSessionId)
        await this.close(initializedSessionId, "initialize-rejected");
      throw error;
    } finally {
      if (req.method !== "GET") this.limit.end(active.slot);
    }
    if (req.method === "DELETE" && header)
      await this.close(header, "client-closed");
  }
  /** Initializes the upstream as a one-off client, updating profile status. */
  async test(profile: Profile) {
    const generation = this.store.generation(profile.id);
    try {
      const result = await this.inspect(profile, async (client) => {
        const capabilities = client.getServerCapabilities() ?? {};
        const tools = capabilities.tools ? await listAllTools(client) : [];
        return { capabilities, tools };
      });
      this.store.assertGeneration(profile.id, generation);
      this.store.update(profile.id, { status: "ready" });
      log.info("connection test passed", {
        profile: this.store.label(profile),
        tools: result.tools.length,
      });
      return { ok: true, message: "Upstream initialized", ...result };
    } catch (error) {
      log.warn("connection test failed", {
        profile: this.store.label(profile),
        error: reason(error),
      });
      if (
        this.store.generation(profile.id) === generation &&
        this.store.profile(profile.id).status !== "needs_auth"
      )
        this.store.update(profile.id, { status: "error" });
      return { ok: false, message: upstreamFailureMessage(error) };
    }
  }
  /** The upstream's tools, without touching profile status. */
  async tools(profile: Profile) {
    try {
      return await this.inspect(profile, async (client) =>
        client.getServerCapabilities()?.tools ? listAllTools(client) : [],
      );
    } catch (error) {
      log.warn("tools fetch failed", {
        profile: this.store.label(profile),
        error: reason(error),
      });
      throw new AppError("upstream_failed", upstreamFailureMessage(error), 502);
    }
  }
  /** Runs `use` against a short-lived upstream client, always closing it. */
  async inspect<T>(
    profile: Profile,
    use: (client: Client) => Promise<T>,
  ): Promise<T> {
    let up: Transport | undefined;
    const client = new Client({
      name: "mcproxy-connection-test",
      version: "0.1.0",
    });
    try {
      up = await this.upstream(profile);
      await client.connect(up, { timeout: 10_000 });
      return await use(client);
    } finally {
      if (up instanceof StreamableHTTPClientTransport)
        await up.terminateSession().catch(() => {});
      await client.close();
    }
  }
}

/** Every tool the upstream advertises, following pagination up to a sane bound. */
export async function listAllTools(client: Client) {
  const tools: Tool[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 50; page++) {
    const result = await client.listTools(cursor ? { cursor } : undefined, {
      timeout: 10_000,
    });
    tools.push(...result.tools);
    cursor = result.nextCursor;
    if (!cursor) break;
  }
  return tools;
}
