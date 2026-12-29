// Typed client for the daemon management API (docs/api.md).
// Every request is same-origin and carries the CSRF marker header.

export type Transport =
  | { type: "http"; url: string }
  | { type: "stdio"; command: string; args: string[]; cwd?: string }

export type TransportType = Transport["type"]

export type ProviderInput = { name: string; slug: string; transport: Transport }
export type Provider = ProviderInput & {
  id: string
  createdAt: string
  /** Present while the provider's root endpoint is enabled. */
  root?: ProviderRoot
}

/** One endpoint serving every profile of a provider; tools carry a profile prefix when there are several. */
export type ProviderRoot = {
  endpoint: string
  tokenIssuedAt: string
  createdAt: string
  members: { profileId: string; prefix: string }[]
}

export type AuthInput =
  | { type: "none" }
  | { type: "bearer"; token: string }
  | { type: "headers"; headers: Record<string, string> }
  | { type: "env"; env: Record<string, string> }
  | { type: "oauth"; clientId?: string; clientSecret?: string; scopes?: string[] }

export type AuthType = AuthInput["type"]

/** Auth types the daemon can infer by probing an HTTP upstream. */
export type DiscoveredAuth = Extract<AuthType, "none" | "bearer" | "oauth">

export type ProfileInput = { name: string; slug: string; auth: AuthInput }
export type ProfilePatch = { name?: string; auth?: AuthInput }

export type Profile = {
  id: string
  providerId: string
  name: string
  slug: string
  authType: AuthType
  status: "ready" | "needs_auth" | "error"
  oauthStatus?: "idle" | "pending" | "error"
  endpoint: string
  createdAt: string
  /** Absent for profiles created before tokens were stored for reveal. */
  tokenIssuedAt?: string
  lastError?: string
}

export type Health = { status: "ok"; version: string; platform: string }

export const UPDATE_CHANNELS = ["stable", "nightly"] as const
export type UpdateChannel = (typeof UPDATE_CHANNELS)[number]

/** The daemon's release, its channel and the last update check. */
export type UpdateStatus = {
  /** Absent for a development build. */
  version?: string
  commit?: string
  /** Tracked files differ from the checked-out commit. */
  modified: boolean
  /** Development builds other than a clean main are never offered updates. */
  updatable: boolean
  channel: UpdateChannel
  available?: { version: string; url: string }
  checkedAt?: string
  checkError?: string
  applying: boolean
  applyError?: string
}

/** Several profiles behind one endpoint; tools carry each member's prefix. */
export type Toolkit = {
  id: string
  name: string
  slug: string
  endpoint: string
  tokenIssuedAt: string
  createdAt: string
  members: ToolkitMember[]
}
export type ToolkitMember = { profileId: string; providerId: string; prefix: string }
export type ToolkitInput = { name: string; slug: string; profileIds: string[] }
export type ToolkitPatch = { name?: string; profileIds?: string[] }

/** Profiles, toolkits, provider roots (by provider id) and devices each issue a downstream token. */
export type TokenOwner = { kind: "profile" | "toolkit" | "root" | "device"; id: string }

/** A whole MCP (no profileId, including profiles added later) or one of its profiles. */
export type AccessTarget = { providerId: string; profileId?: string }

export const ROLES = ["admin", "member"] as const
/** Admins manage everything; members use the MCPs their targets grant. */
export type Role = (typeof ROLES)[number]

export type User = {
  id: string
  name: string
  email: string
  role: Role
  /** A member's grants; empty for admins, who reach everything. */
  targets: AccessTarget[]
  /** How many devices the user has. */
  devices: number
  createdAt: string
}
export type UserInput = { name: string; email: string; password: string; role: Role; targets: AccessTarget[] }
export type UserPatch = { role?: Role; password?: string; targets?: AccessTarget[] }

/** A device reaches what its owner reaches, or only its targets within that. */
export type DeviceAccess = { mode: "owner" } | { mode: "rules"; targets: AccessTarget[] }

/** An MCP client's own token, usable on every endpoint its access allows. */
export type Device = {
  id: string
  name: string
  userId: string
  owner: { name: string; email: string }
  access: DeviceAccess
  tokenIssuedAt: string
  createdAt: string
}
export type DeviceInput = { name: string; access: DeviceAccess }
export type DevicePatch = { name?: string; access?: DeviceAccess }

/** An MCP client asking to sign in; `clientHost` is the trustworthy part, its name is self-declared. */
export type AuthorizationClient = { clientId: string; clientName: string; clientHost: string; redirectUri: string }

/** Whether the daemon still needs its first account, and where it can be made. */
export type SetupState = { needed: boolean; local: boolean; localUrl: string }
export type SetupInput = { name: string; email: string; password: string }

/** JSON Schema object as the upstream sent it; unvalidated, so read it defensively. */
export type JsonSchema = { [key: string]: unknown }

/** A tool as advertised by the upstream's tools/list. */
export type Tool = {
  name: string
  title?: string
  description?: string
  inputSchema: JsonSchema
  outputSchema?: JsonSchema
  annotations?: { title?: string; readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean }
}

export type TestResult = {
  ok: boolean
  message: string
  capabilities?: Record<string, unknown>
  /** Present on success; empty when the upstream has no tools capability. */
  tools?: Tool[]
}

/** Failure from the daemon, or from reaching it at all (`status` 0). */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = "ApiError"
  }
}

function isErrorBody(body: unknown): body is { error: { code: string; message: string } } {
  if (typeof body !== "object" || body === null || !("error" in body)) return false
  const { error } = body
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    "message" in error &&
    typeof error.code === "string" &&
    typeof error.message === "string"
  )
}

/** Better Auth's own error shape, from `/api/auth/*` routes. */
function isAuthErrorBody(body: unknown): body is { code: string; message?: string } {
  return typeof body === "object" && body !== null && "code" in body && typeof body.code === "string"
}

/** Better Auth's messages, shortened to the product's voice where it matters. */
function authMessage(body: { code: string; message?: string }) {
  if (body.code === "INVALID_EMAIL_OR_PASSWORD") return "Wrong email or password."
  if (body.code === "INVALID_PASSWORD") return "Current password is wrong."
  return body.message ?? "Request failed."
}

/**
 * Sends one management request. The response type is declared per endpoint
 * below; `undefined` covers 204 responses.
 */
export async function request<T>(
  method: "GET" | "POST" | "PATCH" | "DELETE",
  path: string,
  body?: unknown,
  fetcher: typeof fetch = fetch,
): Promise<T> {
  const headers: Record<string, string> = { "X-Mcproxy-Request": "1" }
  if (body !== undefined) headers["Content-Type"] = "application/json"

  let response: Response
  try {
    response = await fetcher(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: "same-origin",
    })
  } catch {
    throw new ApiError(0, "unreachable", "Cannot reach the mcproxy daemon.")
  }

  if (response.status === 204) return undefined as T

  const parsed: unknown = await response.json().catch(() => undefined)
  if (!response.ok) {
    if (isErrorBody(parsed)) {
      throw new ApiError(response.status, parsed.error.code, parsed.error.message)
    }
    if (isAuthErrorBody(parsed)) {
      throw new ApiError(response.status, parsed.code.toLowerCase(), authMessage(parsed))
    }
    // Vite's dev proxy answers 5xx without a JSON body when the daemon is down.
    throw response.status >= 500
      ? new ApiError(response.status, "unreachable", "Cannot reach the mcproxy daemon.")
      : new ApiError(response.status, "http_error", `Request failed with HTTP ${response.status}.`)
  }
  if (parsed === undefined) {
    throw new ApiError(response.status, "invalid_response", "The daemon returned an unreadable response.")
  }
  return parsed as T
}

const id = encodeURIComponent

const tokenPath = ({ kind, id: ownerId }: TokenOwner) =>
  kind === "root" ? `/api/providers/${id(ownerId)}/root/token` : `/api/${kind}s/${id(ownerId)}/token`

export const api = {
  health: () => request<Health>("GET", "/api/health"),

  setup: () => request<SetupState>("GET", "/api/setup"),
  /** Creates the first account, an admin; only the loopback origin may. */
  createOwner: (input: SetupInput) => request<Record<string, never>>("POST", "/api/setup", input),
  /** Better Auth's email sign-in; sets the session cookie. */
  signIn: (email: string, password: string) =>
    request<unknown>("POST", "/api/auth/sign-in/email", { email, password }),
  signOut: () => request<unknown>("POST", "/api/auth/sign-out", {}),
  changePassword: (currentPassword: string, newPassword: string) =>
    request<unknown>("POST", "/api/auth/change-password", { currentPassword, newPassword }),
  me: () => request<{ user: User }>("GET", "/api/me"),

  listUsers: () => request<{ users: User[] }>("GET", "/api/users"),
  createUser: (input: UserInput) => request<{ user: User }>("POST", "/api/users", input),
  updateUser: (userId: string, patch: UserPatch) =>
    request<{ user: User }>("PATCH", `/api/users/${id(userId)}`, patch),
  deleteUser: (userId: string) => request<undefined>("DELETE", `/api/users/${id(userId)}`),

  /** Checks an MCP client's OAuth request, given as the query it sent to /oauth/authorize. */
  describeAuthorization: (params: Record<string, string>) =>
    request<{ client: AuthorizationClient }>("GET", `/api/oauth/authorize?${new URLSearchParams(params)}`),
  /** Answers it; returns the client URL to send the browser to. */
  decideAuthorization: (params: Record<string, string>, approve: boolean) =>
    request<{ redirect: string }>("POST", "/api/oauth/authorize", { ...params, approve }),

  listDevices: () => request<{ devices: Device[] }>("GET", "/api/devices"),
  createDevice: (input: DeviceInput) =>
    request<{ device: Device; accessToken: string }>("POST", "/api/devices", input),
  updateDevice: (deviceId: string, patch: DevicePatch) =>
    request<{ device: Device }>("PATCH", `/api/devices/${id(deviceId)}`, patch),
  deleteDevice: (deviceId: string) => request<undefined>("DELETE", `/api/devices/${id(deviceId)}`),

  update: () => request<UpdateStatus>("GET", "/api/update"),
  setUpdateChannel: (channel: UpdateChannel) =>
    request<UpdateStatus>("PATCH", "/api/update", { channel }),
  checkUpdate: () => request<UpdateStatus>("POST", "/api/update/check"),
  /** Returns at once; the daemon builds, then restarts itself. */
  applyUpdate: () => request<UpdateStatus>("POST", "/api/update/apply"),

  listProviders: () => request<{ providers: Provider[] }>("GET", "/api/providers"),
  createProvider: (input: ProviderInput) =>
    request<{ provider: Provider }>("POST", "/api/providers", input),
  deleteProvider: (providerId: string) =>
    request<undefined>("DELETE", `/api/providers/${id(providerId)}`),
  /** Probes an HTTP provider without credentials; null when it cannot tell. */
  discoverAuth: (providerId: string) =>
    request<{ authType: DiscoveredAuth | null }>("POST", `/api/providers/${id(providerId)}/discover-auth`),
  enableRoot: (providerId: string) =>
    request<{ root: ProviderRoot; accessToken: string }>("POST", `/api/providers/${id(providerId)}/root`),
  disableRoot: (providerId: string) =>
    request<undefined>("DELETE", `/api/providers/${id(providerId)}/root`),

  listProfiles: (providerId: string) =>
    request<{ profiles: Profile[] }>("GET", `/api/providers/${id(providerId)}/profiles`),
  createProfile: (providerId: string, input: ProfileInput) =>
    request<{ profile: Profile; accessToken: string }>(
      "POST",
      `/api/providers/${id(providerId)}/profiles`,
      input,
    ),
  updateProfile: (profileId: string, patch: ProfilePatch) =>
    request<{ profile: Profile }>("PATCH", `/api/profiles/${id(profileId)}`, patch),
  deleteProfile: (profileId: string) =>
    request<undefined>("DELETE", `/api/profiles/${id(profileId)}`),
  rotateToken: (owner: TokenOwner) => request<{ accessToken: string }>("POST", tokenPath(owner)),
  revealToken: (owner: TokenOwner) => request<{ accessToken: string }>("GET", tokenPath(owner)),
  /** `clientName` registers under another client's name, for servers that refuse mcproxy. */
  startOAuth: (profileId: string, clientName?: string) =>
    request<{ authorizationUrl: string }>("POST", `/api/profiles/${id(profileId)}/oauth/start`, { clientName }),
  /** Finishes a pending authorization with a callback URL the user pasted. */
  completeOAuth: (profileId: string, url: string) =>
    request<{ profile: Profile }>("POST", `/api/profiles/${id(profileId)}/oauth/callback`, { url }),
  testProfile: (profileId: string) =>
    request<TestResult>("POST", `/api/profiles/${id(profileId)}/test`),
  /** Connects upstream to list tools; slow, so callers fetch on demand. */
  listTools: (profileId: string) =>
    request<{ tools: Tool[] }>("GET", `/api/profiles/${id(profileId)}/tools`),

  listToolkits: () => request<{ toolkits: Toolkit[] }>("GET", "/api/toolkits"),
  createToolkit: (input: ToolkitInput) =>
    request<{ toolkit: Toolkit; accessToken: string }>("POST", "/api/toolkits", input),
  updateToolkit: (toolkitId: string, patch: ToolkitPatch) =>
    request<{ toolkit: Toolkit }>("PATCH", `/api/toolkits/${id(toolkitId)}`, patch),
  deleteToolkit: (toolkitId: string) =>
    request<undefined>("DELETE", `/api/toolkits/${id(toolkitId)}`),
}

/** Human readable message for any thrown value. */
export function errorMessage(error: unknown): string {
  if (error instanceof ApiError) return error.message
  if (error instanceof Error) return error.message
  return "Unexpected error."
}

/** Absolute endpoint URL, tolerating a path-only value from the daemon. */
export function absoluteEndpoint(endpoint: string): string {
  return new URL(endpoint, window.location.origin).toString()
}
