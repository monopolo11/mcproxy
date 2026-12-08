import { createHash } from "node:crypto";
import { lookup } from "node:dns";
import { request } from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { Readable } from "node:stream";
import { z } from "zod";
import type { Access } from "./access.js";
import { AppError } from "./model.js";
import { hash, token } from "./store.js";
import { logger } from "./log.js";
const log = logger("oauth");

/**
 * OAuth for MCP clients, the downstream side (MCP authorization 2025-11-25).
 * Each origin is its own issuer. Clients identify by a client ID metadata
 * document URL (draft-ietf-oauth-client-id-metadata-document); there is no
 * registration. An approved authorization becomes a device of the signed-in
 * user, so the token reaches what they reach and they manage it under Devices.
 */

/** RFC 8414 metadata for the issuer `origin`. */
export const authorizationServerMetadata = (origin: string) => ({
  issuer: origin,
  authorization_endpoint: `${origin}/oauth/authorize`,
  token_endpoint: `${origin}/oauth/token`,
  response_types_supported: ["code"],
  grant_types_supported: ["authorization_code"],
  code_challenge_methods_supported: ["S256"],
  token_endpoint_auth_methods_supported: ["none"],
  client_id_metadata_document_supported: true,
  authorization_response_iss_parameter_supported: true,
});

/** RFC 9728 metadata for the MCP endpoint at `path` on `origin`. */
export const protectedResourceMetadata = (origin: string, path: string) => ({
  resource: origin + path,
  authorization_servers: [origin],
  bearer_methods_supported: ["header"],
  resource_name: "mcproxy",
});

/** Where a 401 from `path` points clients to start authorization. */
export const resourceChallenge = (origin: string, path: string) =>
  `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource${path}"`;

/** Authorization request parameters, as the client put them on `/oauth/authorize`. */
export const authorizeRequest = z.object({
  response_type: z.literal("code"),
  client_id: z.string().max(2048),
  redirect_uri: z.string().max(2048),
  code_challenge: z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/),
  code_challenge_method: z.literal("S256"),
  state: z.string().max(2048).optional(),
  resource: z.string().max(2048).optional(),
  scope: z.string().max(2048).optional(),
});
export const authorizeDecision = authorizeRequest.extend({ approve: z.boolean() });
type AuthorizeRequest = z.infer<typeof authorizeRequest>;

/** Fields the daemon reads from a client's metadata document; the rest is ignored. */
const clientDocument = z.object({
  client_id: z.string(),
  client_name: z.string().trim().min(1).max(160).optional(),
  redirect_uris: z.array(z.string()).min(1),
  // Only public clients: a document cannot carry a secret, and other methods are not implemented.
  token_endpoint_auth_method: z.literal("none").optional(),
  client_secret: z.never().optional(),
});

/** An RFC 6749 token endpoint error, answered as `{ error, error_description }`. */
export class TokenError extends Error {
  constructor(
    readonly error: "invalid_request" | "invalid_grant" | "unsupported_grant_type",
    description: string,
  ) {
    super(description);
  }
}

const invalidClient = (message: string) => new AppError("invalid_client", message);
const loopbackHosts = new Set(["localhost", "127.0.0.1", "[::1]"]);
const isLoopback = (url: URL) => url.protocol === "http:" && loopbackHosts.has(url.hostname);
/** Schemes that run or embed content instead of navigating to the client. */
const unsafeSchemes = new Set(["javascript:", "data:", "vbscript:", "file:", "blob:", "about:"]);
/** Document size limit; the draft suggests about 5 KB, this leaves room. */
const maxDocument = 16 * 1024;

/** A client ID must be an https URL with a path and nothing the URL parser would rewrite. */
function clientIdUrl(value: string) {
  const url = URL.canParse(value) ? new URL(value) : undefined;
  if (
    !url ||
    url.protocol !== "https:" ||
    url.href !== value ||
    url.pathname === "/" ||
    url.username ||
    url.password ||
    value.includes("#")
  )
    throw invalidClient("The client ID must be an https URL of a client metadata document");
  return url;
}

/**
 * `requested` must be one of the document's redirect URIs. A loopback
 * redirect matches on any port (RFC 8252), since native clients pick a free
 * one at runtime.
 */
function redirectAllowed(registered: readonly string[], requested: URL) {
  if (registered.includes(requested.href)) return true;
  if (!isLoopback(requested)) return false;
  return registered.some((value) => {
    const r = URL.canParse(value) ? new URL(value) : undefined;
    return (
      !!r &&
      isLoopback(r) &&
      r.hostname === requested.hostname &&
      r.pathname === requested.pathname &&
      r.search === requested.search
    );
  });
}

/** The response body as text, refusing more than `limit` bytes. */
async function readLimited(response: Response, limit: number) {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > limit) {
      await reader.cancel();
      throw invalidClient("The client's metadata document is too large");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Addresses a client metadata document may not live at: this machine and private networks. */
const internal = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 3],
] as const)
  internal.addSubnet(network, prefix, "ipv4");
// IPv4-mapped IPv6 addresses already match the IPv4 rules above.
for (const [network, prefix] of [["::", 127], ["64:ff9b::", 96], ["64:ff9b:1::", 48], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8]] as const)
  internal.addSubnet(network, prefix, "ipv6");
const isInternal = (address: string) => internal.check(address, isIP(address) === 6 ? "ipv6" : "ipv4");
const refused = () => Object.assign(new Error("Refusing an internal address"), { code: "EINTERNAL" });
/** Resolves like `dns.lookup`, failing when any address is internal; the socket connects to what it returns. */
const publicLookup: LookupFunction = (hostname, options, callback) =>
  lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error, "");
    if (!addresses.length || addresses.some((a) => isInternal(a.address))) return callback(refused(), "");
    if (options.all) callback(null, addresses);
    else callback(null, addresses[0]!.address, addresses[0]!.family);
  });

/**
 * GETs a client metadata document from the public internet only (the draft's
 * SSRF advice): no redirects, and loopback, private and link-local addresses
 * are refused at connect time, so DNS cannot be rebound between check and use.
 */
export function publicFetch(url: URL): Promise<Response> {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) && isInternal(host)) return Promise.reject(refused());
  return new Promise((resolve, reject) => {
    const req = request(
      url,
      { headers: { Accept: "application/json" }, lookup: publicLookup, signal: AbortSignal.timeout(5_000) },
      (res) => {
        // Only a 200 is a document; other statuses (204, 304, redirects) cannot carry one.
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(`HTTP ${res.statusCode}`));
        }
        resolve(new Response(Readable.toWeb(res) as ReadableStream));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

interface Grant {
  userId: string;
  clientId: string;
  clientName: string;
  redirectUri: string;
  challenge: string;
  expiresAt: number;
}

/** Validates authorization requests, issues codes, and exchanges them for device tokens. */
export class AuthorizationServer {
  /** Pending codes by hash; single use, kept in memory, so a restart drops them. */
  private readonly codes = new Map<string, Grant>();
  constructor(
    private readonly access: Access,
    /** Fetches client metadata documents; tests pass a fake. */
    private readonly fetchDocument: (url: URL) => Promise<Response> = publicFetch,
  ) {}

  /**
   * Checks a request against its client's metadata document, fetched now.
   * Every failure here is shown to the user, never sent to the redirect URI,
   * since that URI is not trusted until the document lists it.
   */
  async describe(input: AuthorizeRequest, origin: string) {
    const clientId = clientIdUrl(input.client_id);
    const redirect = URL.canParse(input.redirect_uri) ? new URL(input.redirect_uri) : undefined;
    if (
      !redirect ||
      unsafeSchemes.has(redirect.protocol) ||
      (redirect.protocol === "http:" && !isLoopback(redirect)) ||
      input.redirect_uri.includes("#")
    )
      throw new AppError("invalid_redirect", "The client's redirect URI is not allowed");
    if (input.resource && (!URL.canParse(input.resource) || new URL(input.resource).origin !== origin))
      throw new AppError("invalid_target", "The client asked for a resource this daemon does not serve");
    const document = await this.document(clientId);
    if (!redirectAllowed(document.redirect_uris, redirect))
      throw new AppError("invalid_redirect", "The redirect URI is not in the client's metadata document");
    return {
      clientId: clientId.href,
      clientName: document.client_name ?? clientId.host,
      clientHost: clientId.host,
      redirectUri: input.redirect_uri,
    };
  }

  /**
   * The user's answer, as the URL to send the browser back to the client:
   * a code on approval, `access_denied` otherwise.
   */
  async decide(input: AuthorizeRequest, origin: string, userId: string, approve: boolean) {
    const client = await this.describe(input, origin);
    const back = new URL(client.redirectUri);
    if (approve) {
      const now = Date.now();
      for (const [key, grant] of this.codes) if (grant.expiresAt <= now) this.codes.delete(key);
      const code = token();
      this.codes.set(hash(code), {
        userId,
        clientId: client.clientId,
        clientName: client.clientName,
        redirectUri: client.redirectUri,
        challenge: input.code_challenge,
        expiresAt: now + 5 * 60_000,
      });
      back.searchParams.set("code", code);
    } else back.searchParams.set("error", "access_denied");
    if (input.state !== undefined) back.searchParams.set("state", input.state);
    back.searchParams.set("iss", origin);
    return back.href;
  }

  /** Token endpoint: one code, once, for a new device token. */
  exchange(form: URLSearchParams) {
    if (form.get("grant_type") !== "authorization_code")
      throw new TokenError("unsupported_grant_type", "Only authorization_code is supported");
    const code = form.get("code");
    const verifier = form.get("code_verifier");
    if (!code || !verifier) throw new TokenError("invalid_request", "code and code_verifier are required");
    const key = hash(code);
    const grant = this.codes.get(key);
    this.codes.delete(key);
    if (
      !grant ||
      grant.expiresAt <= Date.now() ||
      form.get("client_id") !== grant.clientId ||
      form.get("redirect_uri") !== grant.redirectUri ||
      createHash("sha256").update(verifier).digest("base64url") !== grant.challenge
    )
      throw new TokenError("invalid_grant", "The authorization code is invalid or expired");
    const user = this.access.allUsers().find((u) => u.id === grant.userId);
    if (!user || user.banned) throw new TokenError("invalid_grant", "The authorizing user is gone");
    const { device, accessToken } = this.access.createDevice(user.id, {
      name: grant.clientName,
      access: { mode: "owner" },
    });
    log.info("client authorized", { client: new URL(grant.clientId).host, device: device.id });
    return { access_token: accessToken, token_type: "Bearer" };
  }

  private async document(clientId: URL) {
    let response: Response;
    try {
      response = await this.fetchDocument(clientId);
    } catch {
      throw invalidClient("Could not fetch the client's metadata document");
    }
    if (response.status !== 200) {
      await response.body?.cancel();
      throw invalidClient("Could not fetch the client's metadata document");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readLimited(response, maxDocument));
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw invalidClient("The client's metadata document is not JSON");
    }
    const document = clientDocument.safeParse(parsed);
    if (!document.success || document.data.client_id !== clientId.href)
      throw invalidClient("The client's metadata document is invalid");
    return document.data;
  }
}
