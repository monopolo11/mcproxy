import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  CallToolRequestSchema,
  CallToolResultSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
  ToolListChangedNotificationSchema,
  isInitializeRequest,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { DownstreamTransport } from "./downstream.js";
import { AppError } from "./model.js";
import type { Slot } from "./session-limit.js";
import { ProxySessions, listAllTools, upstreamFailureMessage, type CloseReason } from "./proxy.js";
import type { Group, GroupMember } from "./store.js";
import { logger, reason } from "./log.js";

const log = logger("toolkit");

/** Which profiles a group serves and under which prefixes, for comparing. */
const membersKey = (members: readonly GroupMember[]) =>
  members
    .map((m) => `${m.profile.id}:${m.prefix}`)
    .sort()
    .join(",");

/** One member of a group inside one downstream session. */
interface Member extends GroupMember {
  /** Lazily opened upstream; dropped on failure so the next request retries. */
  connecting?: Promise<Client>;
  /** Prefixed name to upstream name, from the last successful tools/list. */
  tools: Map<string, string>;
}
interface Session {
  id: string;
  groupId: string;
  /** Whose token opened it: `endpoint` or `device:<id>`; only they may use it. */
  principal: string;
  log: Group["log"];
  members: Member[];
  down: DownstreamTransport;
  server: Server;
  touched: number;
  slot: Slot;
}

/**
 * Serves a group (a toolkit or a provider's root): one MCP endpoint whose
 * tools are the union of its member profiles' tools, each renamed with the
 * member's prefix. Every downstream session owns its own upstream
 * connections, like profile sessions do.
 */
export class ToolkitSessions {
  readonly sessions = new Map<string, Session>();
  /** Teardowns in progress. Their sessions have left the map, so `dispose` waits for them here. */
  private readonly closing = new Set<Promise<unknown>>();
  private stopping = false;
  private readonly timer: ReturnType<typeof setInterval>;
  constructor(private readonly proxy: ProxySessions) {
    this.timer = setInterval(() => {
      for (const [id, s] of this.sessions)
        if (Date.now() - s.touched > 30 * 60_000) void this.close(id, "idle");
    }, 60_000);
    this.timer.unref();
  }
  async close(id: string, why: CloseReason) {
    const s = this.sessions.get(id);
    if (!s) return;
    this.sessions.delete(id);
    this.proxy.limit.release(s.slot);
    log.info("session closed", { session: id, ...s.log, reason: why });
    s.down.onclose = undefined;
    const closed = Promise.allSettled([
      s.server.close(),
      ...s.members.map((m) => disconnect(m)),
    ]);
    this.closing.add(closed);
    await closed;
    this.closing.delete(closed);
  }
  /** Closes every session of a toolkit or provider root. */
  async closeGroup(groupId: string, why: CloseReason) {
    await this.closeWhere((s) => s.groupId === groupId, why);
  }
  /** Credentials or membership of a profile changed: drop sessions using it. */
  async closeProfile(profileId: string, why: CloseReason) {
    await this.closeWhere(
      (s) => s.members.some((m) => m.profile.id === profileId),
      why,
    );
  }
  /** Sessions opened by one principal, optionally only on one group. */
  async closePrincipal(principal: string, why: CloseReason, groupId?: string) {
    await this.closeWhere(
      (s) => s.principal === principal && (!groupId || s.groupId === groupId),
      why,
    );
  }
  private async closeWhere(match: (s: Session) => boolean, why: CloseReason) {
    await Promise.all(
      [...this.sessions]
        .filter(([, s]) => match(s))
        .map(([id]) => this.close(id, why)),
    );
  }
  async dispose() {
    this.stopping = true;
    clearInterval(this.timer);
    for (const id of [...this.sessions.keys()]) void this.close(id, "shutdown");
    await Promise.all(this.closing);
  }
  async handle(
    group: Group,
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
    if (header && (!session || session.groupId !== group.id || session.principal !== principal))
      throw new AppError("invalid_session", "Session not found", 404);
    // Members or prefixes moved under an open session (a grant revoked, a profile
    // deleted elsewhere in the group): it ends, and the client initializes again.
    if (header && session && membersKey(session.members) !== membersKey(group.members())) {
      await this.close(header, "members-changed");
      throw new AppError("invalid_session", "Session not found", 404);
    }
    let created: string | undefined;
    if (!session) {
      if (req.method !== "POST" || !isInitializeRequest(body))
        throw new AppError(
          "initialize_required",
          "Initialize a new session",
          400,
        );
      const id = randomUUID();
      session = this.create(id, group, principal);
      this.sessions.set(id, session);
      created = id;
      try {
        await session.server.connect(session.down);
      } catch {
        await this.close(id, "initialize-rejected");
        throw new AppError("internal", "Request failed", 500);
      }
      log.info("session opened", {
        session: id,
        ...group.log,
        members: session.members.length,
      });
    } else if (req.method !== "GET") this.proxy.limit.begin(session.slot);
    session.touched = Date.now();
    try {
      const status = await session.down.handleNodeRequest(
        req,
        res,
        body,
        async () => {},
      );
      if (created && status >= 400)
        await this.close(created, "initialize-rejected");
    } catch (error) {
      if (created) await this.close(created, "initialize-rejected");
      throw error;
    } finally {
      if (req.method !== "GET") this.proxy.limit.end(session.slot);
    }
    if (req.method === "DELETE" && header)
      await this.close(header, "client-closed");
  }
  private create(id: string, group: Group, principal: string): Session {
    const members: Member[] = group
      .members()
      .map((member) => ({ ...member, tools: new Map() }));
    const server = new Server(
      { name: group.name, version: "0.1.0" },
      { capabilities: { tools: { listChanged: true } } },
    );
    const down = new DownstreamTransport({ sessionIdGenerator: () => id });
    down.onclose = () => {
      void this.close(id, "client-closed");
    };
    const session: Session = {
      id,
      groupId: group.id,
      principal,
      log: group.log,
      members,
      down,
      server,
      touched: Date.now(),
      slot: this.proxy.limit.claim(() => void this.close(id, "session-limit")),
    };
    server.setRequestHandler(ListToolsRequestSchema, async () => {
      const lists = await Promise.allSettled(
        members.map((m) => this.listMember(session, m)),
      );
      const tools = lists.flatMap((r) =>
        r.status === "fulfilled" ? r.value : [],
      );
      if (members.length && lists.every((r) => r.status === "rejected"))
        throw new McpError(
          ErrorCode.InternalError,
          "No member profile is reachable",
        );
      return { tools };
    });
    server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      const { name, arguments: args, _meta } = request.params;
      let member = members.find((m) => m.tools.has(name));
      if (!member) {
        // The client may call before listing, or after a list change.
        await Promise.allSettled(
          members
            .filter((m) => name.startsWith(m.prefix))
            .map((m) => this.listMember(session, m)),
        );
        member = members.find((m) => m.tools.has(name));
      }
      if (!member)
        throw new McpError(ErrorCode.InvalidParams, `Unknown tool: ${name}`);
      const client = await this.connect(session, member);
      try {
        return await client.request(
          {
            method: "tools/call",
            params: {
              name: member.tools.get(name)!,
              ...(args ? { arguments: args } : {}),
              ...(_meta ? { _meta } : {}),
            },
          },
          CallToolResultSchema,
          { signal: extra.signal, timeout: 10 * 60_000, resetTimeoutOnProgress: true },
        );
      } catch (error) {
        throw passthrough(error);
      }
    });
    return session;
  }
  /** Lists one member's tools, renaming them and refreshing the name map. */
  private async listMember(session: Session, member: Member) {
    const client = await this.connect(session, member);
    const tools = client.getServerCapabilities()?.tools
      ? await listAllTools(client)
      : [];
    member.tools = new Map(
      tools.map((tool) => [member.prefix + tool.name, tool.name]),
    );
    return tools.map(
      (tool): Tool => ({ ...tool, name: member.prefix + tool.name }),
    );
  }
  private connect(session: Session, member: Member) {
    member.connecting ??= (async () => {
      const client = new Client({ name: "mcproxy-toolkit", version: "0.1.0" });
      let up: Transport | undefined;
      try {
        up = await this.proxy.upstream(member.profile);
        // A request can outlive its session; an upstream opened now might never close.
        if (!this.sessions.has(session.id))
          throw new McpError(ErrorCode.ConnectionClosed, "Session closed");
        await client.connect(up, { timeout: 10_000 });
      } catch (error) {
        log.warn("member connect failed", {
          ...session.log,
          profile: `${member.provider.slug}/${member.profile.slug}`,
          error: reason(error),
        });
        member.connecting = undefined;
        if (up instanceof StreamableHTTPClientTransport)
          await up.terminateSession().catch(() => {});
        await client.close().catch(() => {});
        throw error;
      }
      client.onclose = () => {
        member.connecting = undefined;
        member.tools.clear();
      };
      client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
        member.tools.clear();
        void session.server.sendToolListChanged().catch(() => {});
      });
      return client;
    })();
    return member.connecting;
  }
  /** Connects to each member once and reports its prefixed tool names. */
  async test(group: Group) {
    const members = await Promise.all(
      group.members().map(async ({ profile, provider, prefix }) => {
        try {
          const tools = await this.proxy.inspect(profile, async (client) =>
            client.getServerCapabilities()?.tools
              ? listAllTools(client)
              : [],
          );
          return {
            profileId: profile.id,
            ok: true,
            message: "Upstream initialized",
            tools: tools.map((tool) => prefix + tool.name),
          };
        } catch (error) {
          log.warn("member test failed", {
            ...group.log,
            profile: `${provider.slug}/${profile.slug}`,
            error: reason(error),
          });
          return {
            profileId: profile.id,
            ok: false,
            message: upstreamFailureMessage(error),
            tools: [],
          };
        }
      }),
    );
    return { members };
  }
}

async function disconnect(member: Member) {
  const connecting = member.connecting;
  member.connecting = undefined;
  if (!connecting) return;
  const client = await connecting.catch(() => undefined);
  if (!client) return;
  client.onclose = undefined;
  const up = client.transport;
  if (up instanceof StreamableHTTPClientTransport)
    await up.terminateSession().catch(() => {});
  await client.close().catch(() => {});
}

/**
 * An upstream JSON-RPC error keeps its code, data and original message; the
 * SDK client wraps the message with its own prefix, which is stripped here.
 */
function passthrough(error: unknown) {
  if (error instanceof McpError)
    return Object.assign(
      new Error(error.message.replace(/^MCP error -?\d+: /, "")),
      { code: error.code, data: error.data },
    );
  return new McpError(ErrorCode.InternalError, "Upstream request failed");
}
