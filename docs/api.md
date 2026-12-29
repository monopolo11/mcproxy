# mcproxy management API

The daemon UI talks to this API. Server defaults to `127.0.0.1:7433`; the development UI runs on `127.0.0.1:5173` and proxies `/api`, `/oauth`, `/mcps` and `/toolkits` to the daemon.

JSON request and response bodies. Errors are `{ error: { code: string, message: string } }`, except Better Auth's own routes under `/api/auth`, which answer `{ code, message }`. All management fetches send `X-Mcproxy-Request: 1`. Server validates Host and browser Origin: the loopback listener accepts only its own origin and the exact local development UI origin, and the remote listener accepts each configured origin (`MCPROXY_ORIGINS`, see the README's Remote access) only with its own Host. No wildcard CORS. State-changing routes require the custom header. Do not return stored upstream secrets.

Every route below needs a signed-in session except `GET /api/health`, `/api/setup` and the Better Auth routes; without one it answers 401 `unauthenticated`. Admin-only routes answer 403 `forbidden` to members, and resources outside a member's grants answer 404.

Types used below:

```ts
type ProviderInput = {
  name: string;
  slug: string;
  transport: { type: "http"; url: string }
    | { type: "stdio"; command: string; args: string[]; cwd?: string };
};
type Provider = ProviderInput & { id: string; createdAt: string; root?: ProviderRoot };
type ProviderRoot = {
  endpoint: string; tokenIssuedAt: string; createdAt: string;
  members: { profileId: string; prefix: string }[];
};
type AuthInput = { type: "none" }
  | { type: "bearer"; token: string }
  | { type: "headers"; headers: Record<string, string> }
  | { type: "env"; env: Record<string, string> }
  | { type: "oauth"; clientId?: string; clientSecret?: string; scopes?: string[] };
type ProfileInput = { name: string; slug: string; auth: AuthInput };
type Profile = {
  id: string;
  providerId: string;
  name: string;
  slug: string;
  authType: AuthInput["type"];
  status: "ready" | "needs_auth" | "error";
  oauthStatus?: "idle" | "pending" | "error";
  endpoint: string;
  createdAt: string;
  lastError?: string;
};
```

Accounts, roles and devices:

```ts
type Role = "admin" | "member";
/** A whole MCP (no profileId, including profiles added later) or one of its profiles. */
type AccessTarget = { providerId: string; profileId?: string };
type User = {
  id: string; name: string; email: string; role: Role;
  targets: AccessTarget[];   // a member's grants; empty for admins, who reach everything
  devices: number; createdAt: string;
};
type DeviceAccess = { mode: "owner" } | { mode: "rules"; targets: AccessTarget[] };
type Device = {
  id: string; name: string; userId: string; owner: { name: string; email: string };
  access: DeviceAccess; tokenIssuedAt: string; createdAt: string;
};
```

- `GET /api/setup` returns `{ needed: boolean, local: boolean, localUrl: string }`: whether the daemon has no account yet, whether this origin is the loopback one, and the loopback URL.
- `POST /api/setup` takes `{ name, email, password }` and creates the first account as an admin, 201. Only on the loopback origin (403 `setup_local` elsewhere) and only while no account exists (409).
- Better Auth routes open to the browser: `POST /api/auth/sign-in/email` `{ email, password }` sets the session cookie, `POST /api/auth/sign-out`, `GET /api/auth/get-session`, `POST /api/auth/change-password` `{ currentPassword, newPassword }`. Every other Better Auth route, sign-up included, answers 404. Sign-in is limited to 10 attempts a minute per client address.
- `GET /api/me` returns `{ user: User }` for the session.
- Admin only: `GET /api/users` returns `{ users: User[] }`. `POST /api/users` takes `{ name, email, password, role, targets }` and returns `{ user }` with 201. `PATCH /api/users/:id` takes `{ role?, password?, targets? }`; demoting the last admin answers 409 `last_admin`. `DELETE /api/users/:id` removes the account, its sessions and devices, 204; not for yourself or the last admin. Role and grant changes close the user's device sessions.
- `GET /api/devices` returns the session user's `{ devices: Device[] }`. `POST /api/devices` takes `{ name, access }` and returns `{ device, accessToken }` with 201; targets beyond the owner's reach answer 403 `forbidden_target`. `PATCH /api/devices/:id` takes `{ name?, access? }`, `DELETE` returns 204; an access change or deletion closes the device's sessions. `GET`/`POST /api/devices/:id/token` reveal (owner only) or rotate its token. Admins may change, rotate or delete any device.
- `GET /api/oauth/authorize?<query>` takes an MCP client's authorization request exactly as the client sent it to `/oauth/authorize`, fetches its client ID metadata document and returns `{ client: { clientId, clientName, clientHost, redirectUri } }`. Failures (`invalid_request`, `invalid_client`, `invalid_redirect`, `invalid_target`) are shown, never sent to the redirect URI. `POST /api/oauth/authorize` takes the same parameters plus `approve: boolean` and returns `{ redirect }`, the client URL with a code (or `error=access_denied`), `state` and `iss`.

OAuth endpoints for MCP clients, outside `/api` and without a session: `GET /.well-known/oauth-authorization-server`, `GET /.well-known/oauth-protected-resource[/<endpoint path>]`, and `POST /oauth/token` (form encoded, `authorization_code` with PKCE only), which returns `{ access_token, token_type: "Bearer" }` for a new device of the approving user, or an RFC 6749 `{ error, error_description }`. `/oauth/authorize` is a web UI route.

A device token authenticates on `/mcps/:provider/:profile`, on an enabled `/mcps/:provider` root and on `/toolkits/:slug` whenever the device reaches the profile, or at least one member; otherwise 403. Roots and toolkits then serve only the members it reaches, with the prefixes of the full endpoint. A session opened with one token rejects requests carrying another (404 `invalid_session`).

Members see only providers and profiles they reach, and toolkits with at least one such member (listing only those members); they may list a profile's tools. Everything else that changes providers, profiles, roots, toolkits or updates, reads endpoint tokens or tests connections is admin only. Endpoints in responses use the origin of the request.

- `GET /api/health` returns `{ status: "ok", version: string, platform: string }`. `version` is the release at HEAD, or `"development"`.
- `GET /api/providers` returns `{ providers: Provider[] }`.
- `POST /api/providers` takes `ProviderInput`, returns `{ provider: Provider }` with status 201.
- `DELETE /api/providers/:id` deletes its profiles and closes sessions, returns 204.
- `POST /api/providers/:id/discover-auth` probes an HTTP provider with an unauthenticated `initialize` and returns `{ authType: "none" | "bearer" | "oauth" | null }`. Success means `none`; a 401 or 403 means `oauth` when protected resource or authorization server metadata is found, otherwise `bearer`; anything else, or an unreachable upstream, is `null`. Stdio providers return 400.
- `POST /api/providers/:id/root` enables the provider's root endpoint at `/mcps/:provider` and returns `{ root: ProviderRoot, accessToken: string }` with status 201; 409 when already enabled. `DELETE` disables it, closes its sessions and returns 204. `GET`/`POST /api/providers/:id/root/token` reveal or rotate its token like profile tokens. Root tools are the union of every profile's tools, unprefixed while the provider has one profile and `profile_` once it has several; creating or deleting a profile closes root sessions.
- `GET /api/providers/:id/profiles` returns `{ profiles: Profile[] }`.
- `POST /api/providers/:id/profiles` takes `ProfileInput`, returns `{ profile: Profile, accessToken: string }` with status 201. Show the access token once, store only its hash.
- `PATCH /api/profiles/:id` takes `{ name?: string, auth?: AuthInput }`, returns `{ profile: Profile }`. Profile URL remains stable.
- `DELETE /api/profiles/:id` returns 204 and closes sessions.
- `POST /api/profiles/:id/token` rotates the downstream token, returns `{ accessToken: string }`. Immediately invalidate the old token and existing sessions.
- `POST /api/profiles/:id/oauth/start` takes an optional `{ clientName?: string }` and returns `{ authorizationUrl: string }`. When the authorization server answers dynamic registration with 401 or 403, it fails with `client_rejected`; `clientName` then retries under another client's name, for that attempt only. The redirect returns to the requesting origin's `/oauth/callback`, except for a configured `clientId`, or a server that refuses that callback at registration (`invalid_redirect_uri`), which use the loopback callback. UI opens the URL after the response. The daemon handles discovery, PKCE, callback, encrypted token storage, and refresh. Client identity is, in order: a configured `clientId`, the client ID metadata document URL when `MCPROXY_CLIENT_ID_ORIGIN` is set and the authorization server advertises `client_id_metadata_document_supported`, otherwise dynamic registration. `GET /oauth/client-metadata.json` on the client ID origin serves that document without authentication. Callback is `GET /oauth/callback`; return a minimal completion page, and UI polls profile state while authorization is pending.
- `POST /api/profiles/:id/oauth/callback` with `{ url: string }` finishes a pending authorization from a pasted callback URL (or its query string), for when the browser cannot reach `/oauth/callback`, such as authorizing on another device. The URL's `state` must match this profile's pending authorization. Returns `{ profile }`; failures update `oauthStatus` like the redirect callback.

OAuth authorization state is separate from connection readiness. A reconnect preserves usable current credentials and sessions while a new exchange is pending. Successful exchange replaces the credentials and closes existing sessions. Denial, failure, or expiration appears through `oauthStatus: "error"` and a safe `lastError`; it does not discard the current credentials. An unauthenticated resource probe discovers challenge-provided metadata before well-known fallback. Refresh stays bound to the saved issuer.
- `POST /api/profiles/:id/test` returns `{ ok: boolean, message: string, capabilities?: Record<string, unknown> }`. Test connection and initialization only, without invoking tools.

Toolkits group profiles behind `/toolkits/:slug` with one bearer token:

```ts
type ToolkitInput = { name: string; slug: string; profileIds: string[] };
type Toolkit = {
  id: string; name: string; slug: string; endpoint: string;
  tokenIssuedAt: string; createdAt: string;
  members: { profileId: string; providerId: string; prefix: string }[];
};
```

- `GET /api/toolkits` returns `{ toolkits: Toolkit[] }`; `POST /api/toolkits` returns `{ toolkit, accessToken }` with 201.
- `PATCH /api/toolkits/:id` takes `{ name?, profileIds? }`; `DELETE` returns 204. Both close affected sessions.
- `GET`/`POST /api/toolkits/:id/token` reveal or rotate the token like profile tokens.
- `POST /api/toolkits/:id/test` returns `{ members: { profileId, ok, message, tools: string[] }[] }` with prefixed names.

Member tools are exposed as `<prefix><name>`: `provider_` when the provider has one profile in the toolkit, `provider_profile_` when it has several, hyphens replaced by underscores. Only tools are merged.

Updates move the daemon's own checkout between release tags:

```ts
type UpdateStatus = {
  version?: string; commit?: string; modified: boolean; updatable: boolean;
  channel: "stable" | "nightly";
  available?: { version: string; url: string };
  checkedAt?: string; checkError?: string;
  applying: boolean; applyError?: string;
};
```

- `GET /api/update` returns `UpdateStatus` from the last check.
- `PATCH /api/update` takes `{ channel }` and returns `UpdateStatus`.
- `POST /api/update/check` checks GitHub now and returns `UpdateStatus`.
- `POST /api/update/apply` returns `UpdateStatus` with 202 and `applying: true`, then builds the release and restarts the daemon; 409 when nothing is available or an update is running.

Validate slugs, uniqueness, body sizes, transport/auth compatibility, and forbidden hop-by-hop/custom routing headers. Protect credentials and refresh tokens at rest. Redact tokens from all logs and errors. Bind sessions to both provider and profile; authenticate every downstream HTTP request, including GET and DELETE. Prevent sharing upstream sessions or stdio processes across profiles or downstream clients unless correctness is proven. Dispose child processes and streams on termination.

