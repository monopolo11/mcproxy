import { hkdfSync } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type Database from "better-sqlite3";
import { betterAuth, type BetterAuthOptions } from "better-auth";
import { admin } from "better-auth/plugins";
import { adminAc, userAc } from "better-auth/plugins/admin/access";

/** Signs Better Auth cookies; derived from the vault key so there is nothing new to configure. */
export const authSecret = (key: Buffer) =>
  Buffer.from(hkdfSync("sha256", key, Buffer.alloc(0), "mcproxy better-auth secret", 32)).toString("hex");

type Limiter = NonNullable<NonNullable<BetterAuthOptions["rateLimit"]>["customStorage"]>;
/**
 * Fixed-window request counts for one daemon, shared by all its origins so a
 * different Host does not buy a fresh sign-in budget. Better Auth's own memory
 * store is process-wide, which would also couple daemons embedded in one process.
 */
function limiter(): Limiter {
  const windows = new Map<string, { start: number; count: number }>();
  return {
    consume: async (key, { window, max }) => {
      const now = Date.now();
      if (windows.size > 10_000)
        for (const [k, w] of windows) if (now - w.start >= window * 1000) windows.delete(k);
      const current = windows.get(key);
      if (!current || now - current.start >= window * 1000) {
        windows.set(key, { start: now, count: 1 });
        return { allowed: true, retryAfter: null };
      }
      if (current.count >= max)
        return { allowed: false, retryAfter: Math.ceil((current.start + window * 1000 - now) / 1000) };
      current.count++;
      return { allowed: true, retryAfter: null };
    },
  };
}

/**
 * Better Auth for one origin. Each origin gets its own instance with a static
 * base URL, so cookies are `__Secure-` on https origins and plain on http
 * ones, and Better Auth's origin check trusts exactly that origin (plus the
 * local development UI on the loopback one).
 */
function createAuth(sqlite: Database.Database, secret: string, origin: string, trusted: string[], limits: Limiter) {
  return betterAuth({
    appName: "mcproxy",
    baseURL: origin,
    basePath: "/api/auth",
    secret,
    database: sqlite,
    trustedOrigins: trusted,
    // Accounts are made by the owner at setup and by admins afterwards.
    emailAndPassword: { enabled: true, disableSignUp: true, minPasswordLength: 8, maxPasswordLength: 128 },
    plugins: [
      admin({
        defaultRole: "member",
        adminRoles: ["admin"],
        roles: { admin: adminAc, member: userAc },
      }),
    ],
    rateLimit: {
      enabled: true,
      window: 60,
      max: 100,
      customRules: { "/sign-in/email": { window: 60, max: 10 } },
      customStorage: limits,
    },
    advanced: {
      // `requestHeaders` puts the socket address here; client-sent forwarding headers are dropped.
      ipAddress: { ipAddressHeaders: ["x-mcproxy-client-ip"] },
      // Browsers share cookies across ports of one host, so the port keeps two
      // daemons, or another Better Auth app on localhost, from signing each other out.
      cookiePrefix: `mcproxy${new URL(origin).port ? `-${new URL(origin).port}` : ""}`,
    },
    telemetry: { enabled: false },
  });
}
export type Auth = ReturnType<typeof createAuth>;

/** Better Auth routes the browser may call; the rest (sign-up, admin, account linking) stay server-side. */
const publicRoutes = new Set(["/sign-in/email", "/sign-out", "/get-session", "/change-password"]);
export const isPublicAuthRoute = (path: string) => publicRoutes.has(path.replace(/^\/api\/auth/, ""));

/** One Better Auth instance per origin, made on first use. */
export class Auths {
  private readonly byOrigin = new Map<string, Auth>();
  private readonly limits = limiter();
  constructor(
    private readonly sqlite: Database.Database,
    private readonly secret: string,
    /** Extra origins trusted by the instance for `origin`, e.g. the Vite dev server. */
    private readonly trusted: (origin: string) => string[],
  ) {}
  for(origin: string) {
    let auth = this.byOrigin.get(origin);
    if (!auth) {
      auth = createAuth(this.sqlite, this.secret, origin, this.trusted(origin), this.limits);
      this.byOrigin.set(origin, auth);
    }
    return auth;
  }
}

/** Node request headers as Fetch headers, without forwarding headers a client could forge. */
export function requestHeaders(req: IncomingMessage) {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined || /^(x-forwarded-|forwarded$|x-real-ip$|x-mcproxy-client-ip$)/i.test(name)) continue;
    for (const item of Array.isArray(value) ? value : [value]) headers.append(name, item);
  }
  headers.set("x-mcproxy-client-ip", req.socket.remoteAddress ?? "unknown");
  return headers;
}

/** Runs a Better Auth route for `origin` and writes its response. */
export async function handleAuth(auth: Auth, origin: string, req: IncomingMessage, res: ServerResponse, body: Buffer | undefined) {
  const response = await auth.handler(
    new Request(origin + (req.url ?? "/"), {
      method: req.method,
      headers: requestHeaders(req),
      ...(body && req.method !== "GET" && req.method !== "HEAD" ? { body: new Uint8Array(body) } : {}),
    }),
  );
  const headers: Record<string, string | string[]> = {};
  response.headers.forEach((value, name) => {
    if (name !== "set-cookie") headers[name] = value;
  });
  const cookies = response.headers.getSetCookie();
  if (cookies.length) headers["set-cookie"] = cookies;
  headers["cache-control"] = "no-store";
  res.writeHead(response.status, headers);
  res.end(Buffer.from(await response.arrayBuffer()));
}
