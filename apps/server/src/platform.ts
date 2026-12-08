import { homedir } from "node:os";
import { join } from "node:path";
import { randomBytes, createCipheriv, createDecipheriv } from "node:crypto";
import { mkdir, readFile, writeFile, chmod, lstat } from "node:fs/promises";
export interface CredentialStore {
  loadKey(stateDir: string): Promise<Buffer>;
}
export interface Platform {
  stateDirectory(): string;
  credentials: CredentialStore;
}
export const fileCredentials: CredentialStore = {
  async loadKey(dir) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await chmod(dir, 0o700);
    const path = join(dir, "master.key");
    try {
      await writeFile(path, randomBytes(32), { mode: 0o600, flag: "wx" });
    } catch (e) {
      if (!(e instanceof Error && "code" in e && e.code === "EEXIST")) throw e;
    }
    const stat = await lstat(path);
    if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0)
      throw new Error("Key file must be an owner-only regular file");
    const key = await readFile(path);
    if (key.length !== 32) throw new Error("Invalid encryption key");
    return key;
  },
};
export const defaultPort = 7433;
/** Default port of the listener that serves the configured remote origins. */
export const defaultRemotePort = 7434;
function parsePort(value: string | undefined, fallback: number, name: string) {
  if (!value) return fallback;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error(`${name} must be between 1 and 65535`);
  return port;
}
/** The daemon's port: PORT when set, else the default. Throws on an invalid value. */
export function portFromEnv(value = process.env.PORT): number {
  return parsePort(value, defaultPort, "PORT");
}
/**
 * Origins beyond the daemon's own loopback one: a LAN address, a tailnet name
 * behind `tailscale serve`, a custom domain behind a reverse proxy. They share
 * one listener, separate from the loopback one, so a request's Host can only
 * pick among these and never claims the loopback origin.
 */
export interface Remote {
  /** Bare origins, e.g. `http://192.168.1.20:7434` or `https://box.example.ts.net`. */
  origins: string[];
  /** Address the listener binds: `127.0.0.1` behind a proxy, `0.0.0.0` for the LAN. */
  bind: string;
  port: number;
  /**
   * An https origin from `origins` that publishes mcproxy's OAuth client ID
   * metadata document. Upstream authorization servers must be able to fetch it.
   */
  clientIdOrigin?: string;
}
/**
 * The remote listener from MCPROXY_ORIGINS (comma separated), MCPROXY_BIND and
 * MCPROXY_REMOTE_PORT, or undefined when no origin is set. The older
 * MCPROXY_TAILNET_ORIGIN and MCPROXY_TAILNET_PORT still count as one origin
 * and the port. MCPROXY_CLIENT_ID_ORIGIN names the origin that publishes the
 * client ID metadata document. Throws on an origin that is not a bare http(s)
 * origin, a repeated host, an invalid port, or a client ID origin that is not
 * one of the listed https origins.
 */
export function remoteFromEnv(env: Record<string, string | undefined> = process.env): Remote | undefined {
  const listed = [env.MCPROXY_ORIGINS, env.MCPROXY_TAILNET_ORIGIN]
    .flatMap((value) => value?.split(",") ?? [])
    .map((value) => value.trim())
    .filter(Boolean);
  if (!listed.length) {
    if (env.MCPROXY_CLIENT_ID_ORIGIN?.trim())
      throw new Error("MCPROXY_CLIENT_ID_ORIGIN must be one of the https origins in MCPROXY_ORIGINS");
    return undefined;
  }
  const origins = listed.map((value) => {
    const url = URL.canParse(value) ? new URL(value) : undefined;
    if (
      !url ||
      !["http:", "https:"].includes(url.protocol) ||
      url.origin !== value.replace(/\/$/, "")
    )
      throw new Error(
        `MCPROXY_ORIGINS entries must be bare http(s) origins, e.g. https://box.example.ts.net (got ${value})`,
      );
    return url.origin;
  });
  const hosts = origins.map((origin) => new URL(origin).host);
  if (new Set(hosts).size !== hosts.length)
    throw new Error("MCPROXY_ORIGINS lists the same host twice");
  const clientIdOrigin = env.MCPROXY_CLIENT_ID_ORIGIN?.trim().replace(/\/$/, "") || undefined;
  if (clientIdOrigin && (!origins.includes(clientIdOrigin) || !clientIdOrigin.startsWith("https://")))
    throw new Error(
      `MCPROXY_CLIENT_ID_ORIGIN must be one of the https origins in MCPROXY_ORIGINS (got ${clientIdOrigin})`,
    );
  return {
    origins,
    ...(clientIdOrigin ? { clientIdOrigin } : {}),
    bind: env.MCPROXY_BIND || "127.0.0.1",
    port: parsePort(
      env.MCPROXY_REMOTE_PORT || env.MCPROXY_TAILNET_PORT,
      defaultRemotePort,
      "MCPROXY_REMOTE_PORT",
    ),
  };
}
export const localPlatform: Platform = {
  stateDirectory: () =>
    process.platform === "darwin"
      ? join(homedir(), "Library", "Application Support", "mcproxy")
      : process.platform === "win32"
        ? join(process.env.LOCALAPPDATA ?? homedir(), "mcproxy")
        : join(
            process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state"),
            "mcproxy",
          ),
  credentials: fileCredentials,
};
export class Vault {
  constructor(private readonly key: Buffer) {}
  seal(value: unknown) {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    const ciphertext = Buffer.concat([
      cipher.update(JSON.stringify(value)),
      cipher.final(),
    ]);
    return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString(
      "base64",
    );
  }
  open<T>(value: string): T {
    const data = Buffer.from(value, "base64");
    const cipher = createDecipheriv(
      "aes-256-gcm",
      this.key,
      data.subarray(0, 12),
    );
    cipher.setAuthTag(data.subarray(12, 28));
    return JSON.parse(
      Buffer.concat([
        cipher.update(data.subarray(28)),
        cipher.final(),
      ]).toString(),
    ) as T;
  }
}
