import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { readFile, stat } from "node:fs/promises";
import { resolve, extname, relative, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { timingSafeEqual } from "node:crypto";
import { Context, Effect, Exit, Scope } from "effect";
import { ZodError } from "zod";
import {
  AppError,
  providerInput,
  profileInput,
  profilePatch,
  oauthCallbackInput,
  toolkitInput,
  toolkitPatch,
  compatible,
} from "./model.js";
import { Store, hash } from "./store.js";
import {
  defaultPort,
  localPlatform,
  Vault,
  type Platform,
  type Tailnet,
} from "./platform.js";
import { OAuth } from "./oauth.js";
import { discoverAuth } from "./discover.js";
import { callbackCsp, callbackPage, type CallbackOutcome } from "./callback-page.js";
import { ProxySessions, ProxyService, type CloseReason } from "./proxy.js";
import { ToolkitSessions } from "./toolkit.js";
import { logger, reason } from "./log.js";
import { Updater, updatePatch, type UpdateSource } from "./update.js";
const log = logger("http");
export interface ServerOptions {
  stateDir?: string;
  port?: number;
  platform?: Platform;
  webDir?: string;
  devOrigin?: string;
  /** Opens a second loopback listener for `tailscale serve` to forward to. */
  tailnet?: Tailnet;
  /** Enables `/api/update`; the daemon passes `gitSource`, tests a fake. */
  updates?: UpdateSource;
}
export class Storage extends Context.Service<Storage, Store>()(
  "mcproxy/Storage",
) {}
const json = (res: ServerResponse, status: number, value?: unknown) => {
  res.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(value === undefined ? undefined : JSON.stringify(value));
};
async function body(req: IncomingMessage) {
  let length = 0;
  const chunks: Buffer[] = [];
  for await (const raw of req) {
    const chunk: Buffer = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    length += chunk.length;
    if (length > 1024 * 1024)
      throw new AppError("body_too_large", "Request body exceeds 1 MiB", 413);
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString()) as unknown;
  } catch {
    throw new AppError("invalid_json", "Invalid JSON");
  }
}
export async function createProxyServer(options: ServerOptions = {}) {
  const platform = options.platform ?? localPlatform;
  const stateDir = options.stateDir ?? platform.stateDirectory();
  const scope = Scope.makeUnsafe();
  const acquire = <A>(open: () => Promise<A>, close: (a: A) => Promise<void>) =>
    Effect.runPromise(
      Effect.acquireRelease(
        Effect.tryPromise({
          try: open,
          catch: () =>
            new AppError(
              "startup_failed",
              "Could not initialize local service",
              500,
            ),
        }),
        (a) => Effect.promise(() => close(a)),
      ).pipe(Effect.provideService(Scope.Scope, scope)),
    );
  try {
    const key = await platform.credentials.loadKey(stateDir);
    const store = await acquire(
      async () => new Store(stateDir, new Vault(key)),
      async (s) => s.close(),
    );
    let base = "";
    const oauth = new OAuth(store, () => base);
    const proxy = await acquire(
      async () => new ProxySessions(store, oauth),
      (p) => p.dispose(),
    );
    const toolkits = await acquire(
      async () => new ToolkitSessions(proxy),
      (t) => t.dispose(),
    );
    const source = options.updates;
    const updater = source
      ? await acquire(
          async () => new Updater(source, store),
          async (u) => u.dispose(),
        )
      : undefined;
    /** Profile sessions and any toolkit or root session that includes the profile. */
    const closeProfile = (id: string, why: CloseReason) =>
      Promise.all([proxy.closeProfile(id, why), toolkits.closeProfile(id, why)]);
    /** Finishes a pending authorization from callback parameters, redirected or pasted. */
    const completeAuthorization = async (params: URLSearchParams) => {
      const state = params.get("state");
      const code = params.get("code");
      if (!state || (!code && !params.has("error")))
        throw new AppError("oauth_state", "Missing authorization state or code");
      const profileId = await oauth.callback(state, code, params.get("error"));
      await closeProfile(profileId, "reconnected");
      return profileId;
    };
    const runtime = Context.make(Storage, store).pipe(
      Context.add(ProxyService, proxy),
    );
    const run = Effect.runPromiseWith(runtime);
    // One handler per listener: whether a request came through the tailnet
    // front is decided by the socket it arrived on, never by its headers.
    const listener = (front?: Tailnet) => (req: IncomingMessage, res: ServerResponse) => {
      void run(
        Effect.gen(function* () {
          const storage = yield* Storage;
          const sessions = yield* ProxyService;
          yield* Effect.tryPromise({
            try: () => handle(storage, sessions, req, res, front),
            catch: (error) => {
              const failure =
                error instanceof AppError
                  ? error
                  : error instanceof ZodError
                    ? new AppError("validation", "Invalid request fields")
                    : error instanceof Error &&
                        "code" in error &&
                        String(error.code).startsWith("SQLITE_CONSTRAINT")
                      ? new AppError("conflict", "Slug already exists", 409)
                      : new AppError("internal", "Request failed", 500);
              // Path only: the query can carry OAuth codes and state.
              const fields = {
                method: req.method,
                path: req.url?.split("?")[0],
                status: failure.status,
                code: failure.code,
                error: failure === error ? undefined : reason(error),
              };
              if (failure.status >= 500) log.error("request failed", fields);
              else log.warn("request rejected", fields);
              return failure;
            },
          });
        }),
      ).catch((error) => {
        if (!res.headersSent)
          json(res, error instanceof AppError ? error.status : 500, {
            error: {
              code: error instanceof AppError ? error.code : "internal",
              message:
                error instanceof AppError ? error.message : "Request failed",
            },
          });
        else res.end();
      });
    };
    const server = createServer(listener());
    async function handle(
      storage: Store,
      sessions: ProxySessions,
      req: IncomingMessage,
      res: ServerResponse,
      front: Tailnet | undefined,
    ) {
      const host = req.headers.host;
      if (host !== new URL(front?.origin ?? base).host)
        throw new AppError("invalid_host", "Invalid Host", 403);
      // tailscale serve overwrites this header with the calling device's
      // signed-in user, so it cannot be spoofed through the tailnet listener.
      if (front && req.headers["tailscale-user-login"] !== front.user)
        throw new AppError("tailnet_user", "Tailscale user not allowed", 403);
      const origin = req.headers.origin;
      const allowedOrigins = front
        ? [front.origin]
        : [base, options.devOrigin ?? "http://127.0.0.1:5173"];
      if (origin && !allowedOrigins.includes(origin))
        throw new AppError("invalid_origin", "Origin not allowed", 403);
      res.setHeader("Referrer-Policy", "no-referrer");
      res.setHeader(
        "Content-Security-Policy",
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'",
      );
      const url = new URL(req.url ?? "/", base);
      const parts = url.pathname.split("/").filter(Boolean);
      const method = req.method;
      const authorize = (tokenHash: string, subject: string) => {
        const supplied = req.headers.authorization?.match(
          /^Bearer ([A-Za-z0-9_-]+)$/,
        )?.[1];
        if (
          !supplied ||
          !timingSafeEqual(Buffer.from(hash(supplied)), Buffer.from(tokenHash))
        )
          throw new AppError(
            "unauthorized",
            `A valid ${subject} bearer token is required`,
            401,
          );
        if (!["GET", "POST", "DELETE"].includes(method ?? ""))
          throw new AppError("method_not_allowed", "Method not allowed", 405);
      };
      if (parts[0] === "mcps") {
        const provider = storage
          .allProviders()
          .find((p) => p.slug === parts[1]);
        if (provider && parts.length === 2) {
          const root = storage.root(provider.id);
          if (!root) throw new AppError("not_found", "Endpoint not found", 404);
          authorize(root.tokenHash, "root");
          await toolkits.handle(
            storage.rootGroup(provider),
            req,
            res,
            method === "POST" ? await body(req) : undefined,
          );
          return;
        }
        const profile =
          provider &&
          storage.allProfiles(provider.id).find((p) => p.slug === parts[2]);
        if (!profile || parts.length !== 3)
          throw new AppError("not_found", "Endpoint not found", 404);
        authorize(profile.tokenHash, "profile");
        await sessions.handle(
          profile,
          req,
          res,
          method === "POST" ? await body(req) : undefined,
        );
        return;
      }
      if (parts[0] === "toolkits") {
        const toolkit = storage.allToolkits().find((t) => t.slug === parts[1]);
        if (!toolkit || parts.length !== 2)
          throw new AppError("not_found", "Endpoint not found", 404);
        authorize(toolkit.tokenHash, "toolkit");
        await toolkits.handle(
          storage.toolkitGroup(toolkit),
          req,
          res,
          method === "POST" ? await body(req) : undefined,
        );
        return;
      }
      if (url.pathname === "/oauth/callback" && method === "GET") {
        let status = 200;
        let outcome: CallbackOutcome;
        try {
          const profileId = await completeAuthorization(url.searchParams);
          const profile = storage.profile(profileId);
          outcome = {
            ok: true,
            provider: storage.provider(profile.providerId).name,
            profile: profile.name,
          };
        } catch (error) {
          const failure = error instanceof AppError
            ? error
            : new AppError("oauth_failed", "Authorization failed. Connect again to retry");
          status = failure.status;
          outcome = { ok: false, message: failure.message };
        }
        res.writeHead(status, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "content-security-policy": callbackCsp,
        });
        res.end(callbackPage(outcome));
        return;
      }
      if (parts[0] === "api") {
        // Reading a secret gets the same CSRF marker as mutations.
        const requireMarker = () => {
          if (req.headers["x-mcproxy-request"] !== "1")
            throw new AppError(
              "request_header",
              "X-Mcproxy-Request: 1 is required",
              403,
            );
        };
        if (!["GET", "HEAD"].includes(method ?? "")) requireMarker();
        if (url.pathname === "/api/health" && method === "GET") {
          json(res, 200, {
            status: "ok",
            version: updater?.status().version ?? "development",
            platform: process.platform,
          });
          return;
        }
        if (parts[1] === "update") {
          if (!updater)
            throw new AppError("not_found", "Updates are not enabled", 404);
          if (url.pathname === "/api/update" && method === "GET") {
            json(res, 200, updater.status());
            return;
          }
          if (url.pathname === "/api/update" && method === "PATCH") {
            updater.setChannel(updatePatch.parse(await body(req)).channel);
            json(res, 200, updater.status());
            return;
          }
          if (url.pathname === "/api/update/check" && method === "POST") {
            await updater.check();
            json(res, 200, updater.status());
            return;
          }
          if (url.pathname === "/api/update/apply" && method === "POST") {
            await updater.apply();
            json(res, 202, updater.status());
            return;
          }
        }
        if (url.pathname === "/api/providers") {
          if (method === "GET") {
            json(res, 200, {
              providers: storage
                .allProviders()
                .map((p) => storage.providerView(p, base)),
            });
            return;
          }
          if (method === "POST") {
            json(res, 201, {
              provider: storage.providerView(
                storage.createProvider(providerInput.parse(await body(req))),
                base,
              ),
            });
            return;
          }
        }
        if (parts[1] === "providers" && parts[2]) {
          const id = parts[2];
          const provider = storage.provider(id);
          if (
            parts.length === 4 &&
            parts[3] === "discover-auth" &&
            method === "POST"
          ) {
            if (provider.transport.type !== "http")
              throw new AppError(
                "invalid_transport",
                "Auth discovery requires an HTTP provider",
              );
            json(res, 200, {
              authType: await discoverAuth(provider.transport.url),
            });
            return;
          }
          if (parts.length === 3 && method === "DELETE") {
            const profileIds = storage.allProfiles(id).map((p) => p.id);
            storage.deleteProvider(id);
            await Promise.all([
              toolkits.closeGroup(id, "root-deleted"),
              ...profileIds.map((profileId) =>
                closeProfile(profileId, "profile-deleted"),
              ),
            ]);
            json(res, 204);
            return;
          }
          if (parts[3] === "root") {
            if (parts.length === 4 && method === "POST") {
              const result = storage.createRoot(id);
              json(res, 201, {
                root: storage.providerView(provider, base).root,
                accessToken: result.accessToken,
              });
              return;
            }
            if (parts.length === 4 && method === "DELETE") {
              storage.deleteRoot(id);
              await toolkits.closeGroup(id, "root-deleted");
              json(res, 204);
              return;
            }
            if (parts.length === 5 && parts[4] === "token") {
              if (method === "GET") {
                requireMarker();
                json(res, 200, { accessToken: storage.revealRootToken(id) });
                return;
              }
              if (method === "POST") {
                const accessToken = storage.rotateRootToken(id);
                await toolkits.closeGroup(id, "token-rotated");
                json(res, 200, { accessToken });
                return;
              }
            }
          }
          if (parts[3] === "profiles" && parts.length === 4) {
            if (method === "GET") {
              json(res, 200, {
                profiles: storage
                  .allProfiles(id)
                  .map((p) => storage.view(p, base)),
              });
              return;
            }
            if (method === "POST") {
              const result = storage.createProfile(
                id,
                profileInput.parse(await body(req)),
              );
              // A new profile changes the root's tools and prefixes.
              await toolkits.closeGroup(id, "members-changed");
              json(res, 201, {
                profile: storage.view(result.profile, base),
                accessToken: result.accessToken,
              });
              return;
            }
          }
        }
        if (parts[1] === "profiles" && parts[2]) {
          const id = parts[2];
          const p = storage.profile(id);
          if (parts.length === 3 && method === "DELETE") {
            storage.deleteProfile(id);
            await closeProfile(id, "profile-deleted");
            json(res, 204);
            return;
          }
          if (parts.length === 3 && method === "PATCH") {
            const patch = profilePatch.parse(await body(req));
            if (!patch.name && !patch.auth) {
              json(res, 200, { profile: storage.view(p, base) });
              return;
            }
            if (patch.auth) {
              compatible(storage.provider(p.providerId).transport, patch.auth);
            }
            const updated = storage.update(id, {
              ...(patch.name ? { name: patch.name } : {}),
              ...(patch.auth
                ? {
                    authType: patch.auth.type,
                    secret: storage.vault.seal({ auth: patch.auth }),
                    status:
                      patch.auth.type === "oauth" ? "needs_auth" : "ready",
                  }
                : {}),
            });
            if (patch.auth) await closeProfile(id, "credentials-changed");
            json(res, 200, { profile: storage.view(updated, base) });
            return;
          }
          if (parts.length === 4 && parts[3] === "token") {
            if (method === "GET") {
              requireMarker();
              json(res, 200, { accessToken: storage.revealToken(id) });
              return;
            }
            if (method === "POST") {
              const accessToken = storage.rotateToken(id);
              await sessions.closeProfile(id, "token-rotated");
              json(res, 200, { accessToken });
              return;
            }
          }
          if (parts.length === 4 && parts[3] === "tools" && method === "GET") {
            // Connects upstream with stored credentials, so it needs the CSRF marker.
            if (req.headers["x-mcproxy-request"] !== "1")
              throw new AppError(
                "request_header",
                "X-Mcproxy-Request: 1 is required",
                403,
              );
            json(res, 200, { tools: await sessions.tools(p) });
            return;
          }
          if (parts.length === 4 && parts[3] === "test" && method === "POST") {
            json(res, 200, await sessions.test(p));
            return;
          }
          if (
            parts.length === 5 &&
            parts[3] === "oauth" &&
            parts[4] === "start" &&
            method === "POST"
          ) {
            const authorization = await oauth.start(id);
            json(res, 200, authorization);
            return;
          }
          if (
            parts.length === 5 &&
            parts[3] === "oauth" &&
            parts[4] === "callback" &&
            method === "POST"
          ) {
            // Accepts the full callback URL or just its query string, with or without `?`.
            const pasted = oauthCallbackInput.parse(await body(req)).url;
            const query = pasted.slice(pasted.indexOf("?") + 1).split("#")[0];
            const params = new URLSearchParams(query);
            if (params.get("state") !== storage.secret(id).pending?.state)
              throw new AppError(
                "oauth_state",
                "This URL does not match the pending authorization",
              );
            await completeAuthorization(params);
            json(res, 200, { profile: storage.view(storage.profile(id), base) });
            return;
          }
        }
        if (url.pathname === "/api/toolkits") {
          if (method === "GET") {
            json(res, 200, {
              toolkits: storage
                .allToolkits()
                .map((t) => storage.toolkitView(t, base)),
            });
            return;
          }
          if (method === "POST") {
            const result = storage.createToolkit(
              toolkitInput.parse(await body(req)),
            );
            json(res, 201, {
              toolkit: storage.toolkitView(result.toolkit, base),
              accessToken: result.accessToken,
            });
            return;
          }
        }
        if (parts[1] === "toolkits" && parts[2]) {
          const id = parts[2];
          const t = storage.toolkit(id);
          if (parts.length === 3 && method === "DELETE") {
            storage.deleteToolkit(id);
            await toolkits.closeGroup(id, "toolkit-deleted");
            json(res, 204);
            return;
          }
          if (parts.length === 3 && method === "PATCH") {
            const patch = toolkitPatch.parse(await body(req));
            const updated = storage.updateToolkit(id, patch);
            // New members mean new prefixes, so open sessions restart.
            if (patch.profileIds)
              await toolkits.closeGroup(id, "members-changed");
            json(res, 200, { toolkit: storage.toolkitView(updated, base) });
            return;
          }
          if (parts.length === 4 && parts[3] === "token") {
            if (method === "GET") {
              requireMarker();
              json(res, 200, { accessToken: storage.revealToolkitToken(id) });
              return;
            }
            if (method === "POST") {
              const accessToken = storage.rotateToolkitToken(id);
              await toolkits.closeGroup(id, "token-rotated");
              json(res, 200, { accessToken });
              return;
            }
          }
          if (parts.length === 4 && parts[3] === "test" && method === "POST") {
            json(res, 200, await toolkits.test(storage.toolkitGroup(t)));
            return;
          }
        }
        throw new AppError("not_found", "Route not found", 404);
      }
      if (method !== "GET" && method !== "HEAD")
        throw new AppError("not_found", "Route not found", 404);
      const root = resolve(
        options.webDir ??
          fileURLToPath(new URL("../../web/dist", import.meta.url)),
      );
      const path = resolve(root, "." + decodeURIComponent(url.pathname));
      const within = relative(root, path);
      if (
        within === ".." ||
        within.startsWith("../") ||
        within.startsWith("..\\") ||
        isAbsolute(within)
      )
        throw new AppError("not_found", "File not found", 404);
      let file = path;
      try {
        if (!(await stat(file)).isFile()) file = resolve(root, "index.html");
      } catch {
        file = resolve(root, "index.html");
      }
      let data: Buffer;
      try {
        data = await readFile(file);
      } catch {
        throw new AppError(
          "ui_not_built",
          "Build the web application first",
          404,
        );
      }
      const mime: Record<string, string> = {
        ".html": "text/html",
        ".js": "text/javascript",
        ".css": "text/css",
        ".svg": "image/svg+xml",
        ".png": "image/png",
        ".ico": "image/x-icon",
      };
      res.writeHead(200, {
        "content-type": mime[extname(file)] ?? "application/octet-stream",
      });
      res.end(method === "HEAD" ? undefined : data);
    }
    /** Binds a listener to loopback for the scope's lifetime; returns its port. */
    const listen = async (
      s: typeof server,
      port: number,
      beforeClose?: () => Promise<void>,
    ) => {
      s.requestTimeout = 30_000;
      s.headersTimeout = 15_000;
      await acquire(
        () =>
          new Promise<typeof s>((resolve, reject) => {
            s.once("error", reject);
            s.listen(port, "127.0.0.1", () => {
              s.off("error", reject);
              resolve(s);
            });
          }),
        async (s) => {
          await beforeClose?.();
          s.closeAllConnections();
          await new Promise<void>((resolve, reject) =>
            s.close((error) => (error ? reject(error) : resolve())),
          );
        },
      );
      const address = s.address();
      if (!address || typeof address === "string")
        throw new Error("Missing listening address");
      return address.port;
    };
    const port = await listen(server, options.port ?? defaultPort, async () => {
      await toolkits.dispose();
      await proxy.dispose();
    });
    base = `http://127.0.0.1:${port}`;
    const tailnet = options.tailnet;
    const tailnetPort = tailnet
      ? await listen(createServer(listener(tailnet)), tailnet.port)
      : undefined;
    void updater?.check();
    return {
      url: base,
      port,
      tailnetPort,
      close: () => Effect.runPromise(Scope.close(scope, Exit.void)),
      sessionCount: () => proxy.sessions.size + toolkits.sessions.size,
    };
  } catch (error) {
    await Effect.runPromise(Scope.close(scope, Exit.void));
    throw error;
  }
}
