import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { readFile, stat } from "node:fs/promises";
import { resolve, extname, relative, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { timingSafeEqual } from "node:crypto";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import { ZodError } from "zod";
import { isAPIError } from "better-auth/api";
import {
  AppError,
  providerInput,
  profileInput,
  profilePatch,
  oauthCallbackInput,
  oauthStartInput,
  toolkitInput,
  toolkitPatch,
  compatible,
  deviceInput,
  devicePatch,
  setupInput,
  userInput,
  userPatch,
} from "./model.js";
import { Store, hash, type Group } from "./store.js";
import { Access, type Reach } from "./access.js";
import { Auths, authSecret, clientAddress, handleAuth, isPublicAuthRoute, requestHeaders } from "./auth.js";
import {
  defaultPort,
  localPlatform,
  Vault,
  type Platform,
  type Remote,
} from "./platform.js";
import { OAuth, clientMetadataDocument, clientMetadataPath } from "./oauth.js";
import {
  AuthorizationServer,
  authorizationServerMetadata,
  authorizeDecision,
  authorizeRequest,
  protectedResourceMetadata,
  resourceChallenge,
  TokenError,
} from "./authorize.js";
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
  /** Opens a second listener for LAN, tailnet and custom-domain origins. */
  remote?: Remote;
  /** Enables `/api/update`; the daemon passes `gitSource`, tests a fake. */
  updates?: UpdateSource;
  /** Fetches MCP clients' metadata documents during authorization; tests pass a fake. */
  clientFetch?: (url: URL) => Promise<Response>;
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
/** The request body, up to 1 MiB. */
async function raw(req: IncomingMessage) {
  let length = 0;
  const chunks: Buffer[] = [];
  for await (const raw of req) {
    const chunk: Buffer = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    length += chunk.length;
    if (length > 1024 * 1024)
      throw new AppError("body_too_large", "Request body exceeds 1 MiB", 413);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
/** Parses a JSON body; `empty` stands in when none was sent. */
async function body(req: IncomingMessage, empty?: unknown) {
  const data = await raw(req);
  if (!data.length && empty !== undefined) return empty;
  try {
    return JSON.parse(data.toString()) as unknown;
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
          catch: (cause) =>
            new AppError(
              "startup_failed",
              "Could not initialize local service",
              500,
              { cause },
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
    const access = new Access(store);
    const authorization = new AuthorizationServer(access, options.clientFetch);
    let base = "";
    const devOrigin = options.devOrigin ?? "http://127.0.0.1:5173";
    // The local development UI signs in through the loopback origin's instance.
    const auths = new Auths(store.sqlite, authSecret(key), (origin) =>
      origin === base ? [devOrigin] : [],
    );
    let settingUp: Promise<unknown> = Promise.resolve();
    /** Runs role changes and removals one at a time, so the last-admin check holds. */
    let adminQueue: Promise<unknown> = Promise.resolve();
    const adminChanges = <T>(change: () => Promise<T>) => {
      const run = adminQueue.then(change);
      adminQueue = run.catch(() => {});
      return run;
    };
    const clientIdOrigin = options.remote?.clientIdOrigin;
    const clientId = clientIdOrigin && clientIdOrigin + clientMetadataPath;
    const oauth = await acquire(
      async () => new OAuth(store, () => base, clientId),
      (o) => o.dispose(),
    );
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
    const closeProfile = (id: string, why: CloseReason) => {
      if (why === "profile-deleted" || why === "credentials-changed")
        oauth.cancelRefresh(id);
      return Promise.all([proxy.closeProfile(id, why), toolkits.closeProfile(id, why)]);
    };
    /** Every MCP session opened with these devices' tokens. */
    const closeDevices = (ids: string[], why: CloseReason) =>
      Promise.all(
        ids.flatMap((id) => [
          proxy.closePrincipal(`device:${id}`, why),
          toolkits.closePrincipal(`device:${id}`, why),
        ]),
      );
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
    // One handler per listener: whether a request came through the remote
    // listener is decided by the socket it arrived on, never by its headers.
    const listener = (front?: Remote) => (req: IncomingMessage, res: ServerResponse) => {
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
                    : isAPIError(error)
                      ? new AppError(
                          typeof error.body?.code === "string" ? error.body.code.toLowerCase() : "auth_failed",
                          error.body?.message ?? "Request failed",
                          error.statusCode,
                        )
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
    /** A group served only with the members `reach` allows; prefixes stay those of the full group. */
    const narrow = (group: Group, reach: Reach | undefined): Group =>
      reach ? { ...group, members: () => group.members().filter((m) => reach.profile(m.profile)) } : group;
    async function handle(
      storage: Store,
      sessions: ProxySessions,
      req: IncomingMessage,
      res: ServerResponse,
      front: Remote | undefined,
    ) {
      // The loopback listener answers only for its own origin; the remote one
      // for whichever configured origin the Host names.
      const host = req.headers.host;
      const origin = front
        ? front.origins.find((o) => new URL(o).host === host)
        : host === new URL(base).host
          ? base
          : undefined;
      if (!origin) throw new AppError("invalid_host", "Invalid Host", 403);
      const allowedOrigins = front ? [origin] : [base, devOrigin];
      if (req.headers.origin && !allowedOrigins.includes(req.headers.origin))
        throw new AppError("invalid_origin", "Origin not allowed", 403);
      res.setHeader("Referrer-Policy", "no-referrer");
      res.setHeader(
        "Content-Security-Policy",
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'",
      );
      const url = new URL(req.url ?? "/", origin);
      const parts = url.pathname.split("/").filter(Boolean);
      const method = req.method;
      /**
       * Who calls an MCP endpoint: the endpoint's own token, or a device token.
       * Devices carry their reach and a principal that pins their sessions.
       */
      const caller = (tokenHash: string, subject: string) => {
        const supplied = req.headers.authorization?.match(
          /^Bearer ([A-Za-z0-9_-]+)$/,
        )?.[1];
        const own =
          supplied !== undefined &&
          timingSafeEqual(Buffer.from(hash(supplied)), Buffer.from(tokenHash));
        const device = supplied && !own ? access.deviceByToken(supplied) : undefined;
        if (!own && !device) {
          // Points OAuth-capable clients at this origin's authorization server.
          res.setHeader("WWW-Authenticate", resourceChallenge(origin, url.pathname));
          throw new AppError(
            "unauthorized",
            `A valid ${subject} or device bearer token is required`,
            401,
          );
        }
        if (!["GET", "POST", "DELETE"].includes(method ?? ""))
          throw new AppError("method_not_allowed", "Method not allowed", 405);
        return device
          ? { principal: `device:${device.id}`, reach: access.deviceReach(device) }
          : { principal: "endpoint", reach: undefined };
      };
      const denied = () =>
        new AppError("forbidden", "This device is not allowed to use this endpoint", 403);
      /**
       * Authenticates, reads the body, then authenticates again: access can be
       * revoked while a body arrives, and the session must use the access of now.
       * `allows` says whether a device's reach opens this endpoint.
       */
      const admit = async (
        /** The endpoint's current token hash, read again after the body: it may rotate or go away meanwhile. */
        tokenHash: () => string | undefined,
        subject: string,
        allows: (reach: Reach) => boolean,
      ) => {
        const check = () => {
          const current = tokenHash();
          if (current === undefined) throw new AppError("not_found", "Endpoint not found", 404);
          const who = caller(current, subject);
          if (who.reach && !allows(who.reach)) throw denied();
          return who;
        };
        check();
        const payload = method === "POST" ? await body(req) : undefined;
        return { ...check(), payload };
      };
      if (url.pathname === "/.well-known/oauth-authorization-server" && method === "GET") {
        json(res, 200, authorizationServerMetadata(origin));
        return;
      }
      const resourcePrefix = "/.well-known/oauth-protected-resource";
      if (
        (url.pathname === resourcePrefix || url.pathname.startsWith(resourcePrefix + "/")) &&
        method === "GET"
      ) {
        json(res, 200, protectedResourceMetadata(origin, url.pathname.slice(resourcePrefix.length)));
        return;
      }
      // Other discovery probes get a 404, not the UI, so clients move on to the next URL.
      if (url.pathname.startsWith("/.well-known/"))
        throw new AppError("not_found", "Not found", 404);
      if (url.pathname === "/oauth/token" && method === "POST") {
        try {
          json(res, 200, authorization.exchange(new URLSearchParams((await raw(req)).toString())));
        } catch (error) {
          if (!(error instanceof TokenError)) throw error;
          json(res, 400, { error: error.error, error_description: error.message });
        }
        return;
      }
      if (parts[0] === "mcps") {
        const provider = storage
          .allProviders()
          .find((p) => p.slug === parts[1]);
        if (provider && parts.length === 2) {
          const root = storage.root(provider.id);
          if (!root) throw new AppError("not_found", "Endpoint not found", 404);
          const full = storage.rootGroup(provider);
          const { principal, reach, payload } = await admit(
            () => storage.root(provider.id)?.tokenHash,
            "root",
            (r) => full.members().some((m) => r.profile(m.profile)),
          );
          await toolkits.handle(narrow(full, reach), principal, req, res, payload);
          return;
        }
        const profile =
          provider &&
          storage.allProfiles(provider.id).find((p) => p.slug === parts[2]);
        if (!profile || parts.length !== 3)
          throw new AppError("not_found", "Endpoint not found", 404);
        const { principal, payload } = await admit(
          () => storage.allProfiles(profile.providerId).find((p) => p.id === profile.id)?.tokenHash,
          "profile",
          (r) => r.profile(profile),
        );
        await sessions.handle(profile, principal, req, res, payload);
        return;
      }
      if (parts[0] === "toolkits") {
        const toolkit = storage.allToolkits().find((t) => t.slug === parts[1]);
        if (!toolkit || parts.length !== 2)
          throw new AppError("not_found", "Endpoint not found", 404);
        const full = storage.toolkitGroup(toolkit);
        const { principal, reach, payload } = await admit(
          () => storage.allToolkits().find((t) => t.id === toolkit.id)?.tokenHash,
          "toolkit",
          (r) => full.members().some((m) => r.profile(m.profile)),
        );
        await toolkits.handle(narrow(full, reach), principal, req, res, payload);
        return;
      }
      // Public, so authorization servers can fetch it; only its own origin serves it.
      if (clientId && origin === clientIdOrigin && url.pathname === clientMetadataPath && method === "GET") {
        res.writeHead(200, {
          "content-type": "application/json",
          "cache-control": "public, max-age=300",
          "x-content-type-options": "nosniff",
        });
        res.end(JSON.stringify(clientMetadataDocument(clientId, [base, ...(front?.origins ?? [])])));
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
        const auth = auths.for(origin);
        if (parts[1] === "auth") {
          if (!isPublicAuthRoute(url.pathname))
            throw new AppError("not_found", "Route not found", 404);
          if (url.pathname === "/api/auth/sign-in/email" && !auths.signInAllowed(req, clientAddress(req, !!front)))
            throw new AppError("too_many_requests", "Too many sign-in attempts. Try again in a minute", 429);
          await handleAuth(auth, origin, req, res, method === "POST" ? await raw(req) : undefined, clientAddress(req, !!front));
          return;
        }
        if (url.pathname === "/api/setup") {
          if (method === "GET") {
            json(res, 200, { needed: access.userCount() === 0, local: !front, localUrl: base });
            return;
          }
          if (method === "POST") {
            // Only the loopback origin may claim the first account, so nobody
            // on the network can take over a fresh daemon.
            if (front)
              throw new AppError(
                "setup_local",
                `Create the first account from ${base} on the daemon's machine`,
                403,
              );
            const input = setupInput.parse(await body(req));
            const run = settingUp.then(async () => {
              if (access.userCount() > 0)
                throw new AppError("conflict", "Setup is already done", 409);
              await auth.api.createUser({ body: { ...input, role: "admin" } });
            });
            settingUp = run.catch(() => {});
            await run;
            json(res, 201, {});
            return;
          }
        }
        const headers = requestHeaders(req, clientAddress(req, !!front));
        // A session past its update age is extended; pass the renewed cookie on.
        const { headers: renewed, response: session } = await auth.api.getSession({
          headers,
          returnHeaders: true,
        });
        const cookies = renewed.getSetCookie();
        if (cookies.length) res.setHeader("set-cookie", cookies);
        if (!session)
          throw new AppError("unauthenticated", "Sign in to continue", 401);
        const me = access.user(session.user.id);
        const reach = access.reach(me);
        const admin = me.role === "admin" && !me.banned;
        /** Management of MCPs, toolkits, users and updates is for admins. */
        const requireAdmin = () => {
          if (!admin)
            throw new AppError("forbidden", "Only admins can do this", 403);
        };
        const visibleProvider = (id: string) =>
          reach.provider(id) || storage.allProfiles(id).some((p) => reach.profile(p));
        if (url.pathname === "/api/me" && method === "GET") {
          json(res, 200, { user: access.userView(me) });
          return;
        }
        if (parts[1] === "update") {
          requireAdmin();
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
                .filter((p) => visibleProvider(p.id))
                .map((p) => storage.providerView(p, origin))
                // A member learns nothing about root members outside their grants.
                .map((p) =>
                  p.root && !admin
                    ? {
                        ...p,
                        root: {
                          ...p.root,
                          members: p.root.members.filter((m) => reach.profile({ id: m.profileId, providerId: p.id })),
                        },
                      }
                    : p,
                ),
            });
            return;
          }
          if (method === "POST") {
            requireAdmin();
            json(res, 201, {
              provider: storage.providerView(
                storage.createProvider(providerInput.parse(await body(req))),
                origin,
              ),
            });
            return;
          }
        }
        if (parts[1] === "providers" && parts[2]) {
          const id = parts[2];
          const provider = storage.provider(id);
          if (!visibleProvider(id))
            throw new AppError("not_found", "Provider not found", 404);
          if (parts[3] === "profiles" && parts.length === 4 && method === "GET") {
            json(res, 200, {
              profiles: storage
                .allProfiles(id)
                .filter((p) => reach.profile(p))
                .map((p) => storage.view(p, origin)),
            });
            return;
          }
          requireAdmin();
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
                root: storage.providerView(provider, origin).root,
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
                await toolkits.closePrincipal("endpoint", "token-rotated", id);
                json(res, 200, { accessToken });
                return;
              }
            }
          }
          if (parts[3] === "profiles" && parts.length === 4 && method === "POST") {
            const result = storage.createProfile(
              id,
              profileInput.parse(await body(req)),
            );
            // A new profile changes the root's tools and prefixes.
            await toolkits.closeGroup(id, "members-changed");
            json(res, 201, {
              profile: storage.view(result.profile, origin),
              accessToken: result.accessToken,
            });
            return;
          }
        }
        if (parts[1] === "profiles" && parts[2]) {
          const id = parts[2];
          const p = storage.profile(id);
          if (!reach.profile(p))
            throw new AppError("not_found", "Profile not found", 404);
          if (parts.length === 4 && parts[3] === "tools" && method === "GET") {
            // Connects upstream with stored credentials, so it needs the CSRF marker.
            requireMarker();
            json(res, 200, { tools: await sessions.tools(p) });
            return;
          }
          requireAdmin();
          if (parts.length === 3 && method === "DELETE") {
            storage.deleteProfile(id);
            await closeProfile(id, "profile-deleted");
            json(res, 204);
            return;
          }
          if (parts.length === 3 && method === "PATCH") {
            const patch = profilePatch.parse(await body(req));
            if (!patch.name && !patch.auth) {
              json(res, 200, { profile: storage.view(p, origin) });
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
            json(res, 200, { profile: storage.view(updated, origin) });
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
              await sessions.closePrincipal("endpoint", "token-rotated", id);
              json(res, 200, { accessToken });
              return;
            }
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
            const { clientName } = oauthStartInput.parse(await body(req, {}));
            const authorization = await oauth.start(id, origin, clientName);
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
            json(res, 200, { profile: storage.view(storage.profile(id), origin) });
            return;
          }
        }
        if (url.pathname === "/api/toolkits") {
          if (method === "GET") {
            // Members see a toolkit when they reach one of its members, and only those members.
            json(res, 200, {
              toolkits: storage
                .allToolkits()
                .map((t) => storage.toolkitView(t, origin))
                .map((t) => ({
                  ...t,
                  members: t.members.filter((m) =>
                    reach.profile({ id: m.profileId, providerId: m.providerId }),
                  ),
                }))
                .filter((t) => admin || t.members.length > 0),
            });
            return;
          }
          if (method === "POST") {
            requireAdmin();
            const result = storage.createToolkit(
              toolkitInput.parse(await body(req)),
            );
            json(res, 201, {
              toolkit: storage.toolkitView(result.toolkit, origin),
              accessToken: result.accessToken,
            });
            return;
          }
        }
        if (parts[1] === "toolkits" && parts[2]) {
          requireAdmin();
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
            json(res, 200, { toolkit: storage.toolkitView(updated, origin) });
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
              await toolkits.closePrincipal("endpoint", "token-rotated", id);
              json(res, 200, { accessToken });
              return;
            }
          }
          if (parts.length === 4 && parts[3] === "test" && method === "POST") {
            json(res, 200, await toolkits.test(storage.toolkitGroup(t)));
            return;
          }
        }
        // An MCP client's authorization request, checked and then answered by the signed-in user.
        if (url.pathname === "/api/oauth/authorize") {
          if (method === "GET") {
            const input = authorizeRequest.safeParse(Object.fromEntries(url.searchParams));
            if (!input.success)
              throw new AppError("invalid_request", "The client sent an incomplete authorization request");
            json(res, 200, { client: await authorization.describe(input.data, origin) });
            return;
          }
          if (method === "POST") {
            const input = authorizeDecision.safeParse(await body(req));
            if (!input.success)
              throw new AppError("invalid_request", "The client sent an incomplete authorization request");
            const { approve, ...request } = input.data;
            json(res, 200, { redirect: await authorization.decide(request, origin, me.id, approve) });
            return;
          }
        }
        if (url.pathname === "/api/devices") {
          if (method === "GET") {
            json(res, 200, {
              devices: access.devices(me.id).map((d) => access.deviceView(d)),
            });
            return;
          }
          if (method === "POST") {
            const result = access.createDevice(me.id, deviceInput.parse(await body(req)));
            json(res, 201, {
              device: access.deviceView(result.device),
              accessToken: result.accessToken,
            });
            return;
          }
        }
        if (parts[1] === "devices" && parts[2]) {
          const id = parts[2];
          const d = access.device(id);
          // Admins may change or remove anyone's device; only its owner sees or rotates the token.
          const own = d.userId === me.id;
          if (!own && !admin)
            throw new AppError("not_found", "Device not found", 404);
          if (parts.length === 3 && method === "PATCH") {
            const patch = devicePatch.parse(await body(req));
            const updated = access.updateDevice(id, patch);
            if (patch.access) await closeDevices([id], "access-changed");
            json(res, 200, { device: access.deviceView(updated) });
            return;
          }
          if (parts.length === 3 && method === "DELETE") {
            access.deleteDevice(id);
            await closeDevices([id], "device-deleted");
            json(res, 204);
            return;
          }
          if (parts.length === 4 && parts[3] === "token") {
            if (method === "GET") {
              requireMarker();
              if (!own) throw new AppError("forbidden", "Only the device's owner can view its token", 403);
              json(res, 200, { accessToken: access.revealDeviceToken(id) });
              return;
            }
            if (method === "POST") {
              // Rotation hands out the new token, so it is the owner's; admins revoke by deleting.
              if (!own) throw new AppError("forbidden", "Only the device's owner can rotate its token", 403);
              const accessToken = access.rotateDeviceToken(id);
              await closeDevices([id], "token-rotated");
              json(res, 200, { accessToken });
              return;
            }
          }
        }
        if (url.pathname === "/api/users") {
          requireAdmin();
          if (method === "GET") {
            json(res, 200, { users: access.allUsers().map((u) => access.userView(u)) });
            return;
          }
          if (method === "POST") {
            const input = userInput.parse(await body(req));
            // Checked first, so a bad grant never leaves an account behind.
            if (input.role === "member") access.validate(input.targets);
            const { user } = await auth.api.createUser({
              headers,
              body: { name: input.name, email: input.email, password: input.password, role: input.role },
            });
            if (input.role === "member") {
              try {
                access.setUserTargets(user.id, input.targets);
              } catch (error) {
                // A target deleted meanwhile: undo the account so the same email can be retried.
                await auth.api.removeUser({ headers, body: { userId: user.id } });
                throw error;
              }
            }
            json(res, 201, { user: access.userView(access.user(user.id)) });
            return;
          }
        }
        if (parts[1] === "users" && parts[2] && parts.length === 3) {
          requireAdmin();
          const id = parts[2];
          access.user(id);
          if (method === "PATCH") {
            const patch = userPatch.parse(await body(req));
            await adminChanges(async () => {
              // Read inside the lock, so two demotions cannot both see another admin.
              const user = access.user(id);
              if (patch.role && patch.role !== "admin" && user.role === "admin" && access.adminsBesides(id) === 0)
                throw new AppError("last_admin", "Keep at least one admin", 409);
              const key = (targets: { providerId: string; profileId?: string }[]) =>
                targets.map((t) => `${t.providerId}/${t.profileId ?? ""}`).sort().join(",");
              // Only a real change of reach reconnects devices; a password reset does not.
              const reconnect =
                (patch.role !== undefined && patch.role !== user.role) ||
                (patch.targets !== undefined && key(patch.targets) !== key(access.userTargets(id)));
              try {
                if (patch.targets) access.setUserTargets(id, patch.targets);
                if (patch.role && patch.role !== user.role)
                  await auth.api.setRole({ headers, body: { userId: id, role: patch.role } });
                if (patch.password) {
                  await auth.api.setUserPassword({ headers, body: { userId: id, newPassword: patch.password } });
                  // A reset takes the account back: browsers signed in with the old password are signed out.
                  if (id !== me.id) await auth.api.revokeUserSessions({ headers, body: { userId: id } });
                }
              } finally {
                // Devices read now, after the change, include any made meanwhile; closed even if a later step failed.
                if (reconnect) await closeDevices(access.devices(id).map((d) => d.id), "access-changed");
              }
            });
            json(res, 200, { user: access.userView(access.user(id)) });
            return;
          }
          if (method === "DELETE") {
            if (id === me.id)
              throw new AppError("forbidden", "You cannot remove your own account", 403);
            await adminChanges(async () => {
              const user = access.user(id);
              if (user.role === "admin" && access.adminsBesides(id) === 0)
                throw new AppError("last_admin", "Keep at least one admin", 409);
              const deviceIds = access.devices(id).map((d) => d.id);
              await auth.api.removeUser({ headers, body: { userId: id } });
              await closeDevices(deviceIds, "device-deleted");
            });
            json(res, 204);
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
    /** Binds a listener for the scope's lifetime; returns its port. */
    const listen = async (
      s: typeof server,
      port: number,
      host: string,
      beforeClose?: () => Promise<void>,
    ) => {
      s.requestTimeout = 30_000;
      s.headersTimeout = 15_000;
      await acquire(
        () =>
          new Promise<typeof s>((resolve, reject) => {
            s.once("error", reject);
            s.listen(port, host, () => {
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
    const port = await listen(server, options.port ?? defaultPort, "127.0.0.1", async () => {
      // Together, so neither accepts a session while the other closes.
      await Promise.all([toolkits.dispose(), proxy.dispose()]);
    });
    base = `http://127.0.0.1:${port}`;
    const remote = options.remote;
    const remotePort = remote
      ? await listen(createServer(listener(remote)), remote.port, remote.bind)
      : undefined;
    oauth.resume();
    void updater?.check();
    let closing: Promise<void> | undefined;
    return {
      url: base,
      port,
      remotePort,
      close: () => {
        oauth.stopRefreshing();
        // Shared, so a second caller also waits for the shutdown to finish.
        return (closing ??= Effect.runPromise(Scope.close(scope, Exit.void)));
      },
      sessionCount: () => proxy.sessions.size + toolkits.sessions.size,
    };
  } catch (error) {
    await Effect.runPromise(Scope.close(scope, Exit.void));
    throw error;
  }
}
