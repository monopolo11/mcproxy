import {
  auth as sdkAuth,
  extractWWWAuthenticateParams,
  type OAuthClientProvider,
} from "@modelcontextprotocol/sdk/client/auth.js";
import { type OAuthClientInformationMixed } from "@modelcontextprotocol/sdk/shared/auth.js";
import { AppError } from "./model.js";
import { Store, token, type Secret } from "./store.js";
import { logger, reason } from "./log.js";
const log = logger("oauth");
const refreshMargin = 5 * 60_000;
const minRefreshDelay = 60_000;
/** The authorization server refused to register this client, e.g. it only accepts approved names. */
class ClientRejected extends AppError {
  constructor(
    readonly clientName: string,
    readonly upstreamStatus: number,
  ) {
    super(
      "client_rejected",
      `The authorization server refused to register "${clientName}" (HTTP ${upstreamStatus}). It may only accept approved clients`,
    );
  }
}
/** The authorization server refused to register this callback URL, e.g. it only accepts loopback ones. */
class CallbackRejected extends AppError {
  constructor() {
    super("invalid_redirect_uri", "The authorization server refused mcproxy's callback URL");
  }
}
const auth: typeof sdkAuth = (provider, options) =>
  sdkAuth(provider, {
    scope: provider.clientMetadata.scope,
    ...options,
    fetchFn: async (url, init) => {
      const response = await fetch(url, { ...init, signal: AbortSignal.timeout(15_000) });
      if ([400, 401, 403].includes(response.status)) {
        // The SDK reports a refused registration like any other server error.
        const discovery = await provider.discoveryState?.();
        // Same fallback as the SDK when the server publishes no metadata.
        const endpoint =
          discovery &&
          (discovery.authorizationServerMetadata?.registration_endpoint ??
            new URL("/register", discovery.authorizationServerUrl));
        if (endpoint && new URL(endpoint).href === String(url)) {
          const body: unknown = await response.clone().json().catch(() => undefined);
          if (typeof body === "object" && body && "error" in body && body.error === "invalid_redirect_uri")
            throw new CallbackRejected();
          if (response.status !== 400)
            throw new ClientRejected(provider.clientMetadata.client_name ?? "", response.status);
        }
      }
      return response;
    },
  });
/** Where an origin set as MCPROXY_CLIENT_ID_ORIGIN publishes the document below. */
export const clientMetadataPath = "/oauth/client-metadata.json";
/** Registration fields shared by dynamic registration and the metadata document. */
const clientFields = {
  client_name: "mcproxy",
  grant_types: ["authorization_code", "refresh_token"],
  response_types: ["code"],
};
/**
 * mcproxy's OAuth client ID metadata document
 * (draft-ietf-oauth-client-id-metadata-document): `clientId` is the URL it is
 * served from. It lists the callback of every origin, since a flow returns to
 * the origin it started from. A public client: no secret, no client auth.
 */
export const clientMetadataDocument = (clientId: string, origins: string[]) => ({
  client_id: clientId,
  ...clientFields,
  redirect_uris: origins.map((origin) => `${origin}/oauth/callback`),
  token_endpoint_auth_method: "none",
});
export class OAuth {
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private stopping = false;
  /**
   * `clientId` is the metadata document's URL. When set, an authorization
   * server that advertises `client_id_metadata_document_supported` gets it as
   * the client ID instead of a dynamic registration.
   */
  constructor(
    private readonly store: Store,
    private readonly base: () => string,
    private readonly clientId?: string,
  ) {}
  /** Restore idle grants only after the daemon owns its listening ports. */
  resume() {
    for (const provider of this.store.allProviders()) {
      for (const profile of this.store.allProfiles(provider.id)) {
        if (profile.authType !== "oauth") continue;
        try {
          this.schedule(profile.id, this.store.secret(profile.id), 0);
        } catch (error) {
          log.warn("cannot restore refresh", {
            profile: this.store.label(profile),
            error: reason(error),
          });
        }
      }
    }
  }
  cancelRefresh(id: string) {
    clearTimeout(this.timers.get(id));
    this.timers.delete(id);
  }
  stopRefreshing() {
    this.stopping = true;
    for (const id of this.timers.keys()) this.cancelRefresh(id);
  }
  async dispose() {
    this.stopRefreshing();
    // Let an issuer's rotated refresh token reach disk before the store closes.
    await Promise.allSettled(this.locks.values());
  }
  private schedule(id: string, secret: Secret, minimum = minRefreshDelay) {
    this.cancelRefresh(id);
    if (this.stopping || !secret.tokens?.refresh_token || !secret.expiresAt) return;
    // Use the issued lifetime so restarting never moves a short grant's deadline.
    const lifetime = secret.tokens.expires_in;
    const margin = lifetime ? Math.min(refreshMargin, (lifetime * 1000) / 2) : refreshMargin;
    const delay = Math.max(minimum, secret.expiresAt - Date.now() - margin);
    // Node turns delays beyond its signed 32-bit limit into a 1ms timeout.
    const timer = setTimeout(() => {
      void this.refresh(id, undefined, timer).catch((error) => {
        log.warn("background refresh failed", { error: reason(error) });
      });
    }, Math.min(delay, 2_147_483_647));
    timer.unref();
    this.timers.set(id, timer);
  }
  async exclusive<T>(id: string, run: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(id) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(run);
    this.locks.set(id, next);
    try {
      return await next;
    } finally {
      if (this.locks.get(id) === next) this.locks.delete(id);
    }
  }
  provider(
    id: string,
    onRedirect?: (url: string) => void,
    flowState?: string,
    clientName?: string,
  ): OAuthClientProvider {
    const generation = this.store.generation(id);
    const read = () => {
      this.store.assertGeneration(id, generation);
      const secret = this.store.secret(id);
      if (flowState && secret.pending?.state !== flowState)
        throw new AppError("oauth_state", "Invalid authorization state");
      return secret;
    };
    const change = (update: Partial<ReturnType<typeof read>>) => {
      const current = read();
      if (flowState && current.pending) {
        const { client, discovery, tokens, expiresAt, ...rest } = update;
        // Stage a complete credential set without disturbing a working connection.
        this.store.saveSecret(id, {
          ...current,
          ...rest,
          pending: {
            ...current.pending,
            ...rest.pending,
            ...(client ? { client } : {}),
            ...(discovery ? { discovery } : {}),
            ...(tokens ? { tokens, tokenExpiresAt: expiresAt } : {}),
          },
        });
      } else this.store.saveSecret(id, { ...current, ...update });
    };
    const secret = read();
    if (secret.auth.type !== "oauth")
      throw new AppError("invalid_auth", "Profile does not use OAuth");
    const settings = secret.auth;
    // A flow returns to the origin it started from; refresh needs no redirect.
    const redirectUrl =
      (flowState && secret.pending?.redirectUri) || `${this.base()}/oauth/callback`;
    return {
      redirectUrl,
      // A client registered by hand always wins, so the URL only replaces registration.
      ...(this.clientId && !settings.clientId && !clientName ? { clientMetadataUrl: this.clientId } : {}),
      clientMetadata: {
        ...clientFields,
        ...(clientName ? { client_name: clientName } : {}),
        redirect_uris: [redirectUrl],
        token_endpoint_auth_method: settings.clientSecret
          ? "client_secret_post"
          : "none",
        ...(settings.scopes ? { scope: settings.scopes.join(" ") } : {}),
      },
      state: () => {
        // The SDK falls back to interactive auth on network errors. A refresh
        // must never use a pending reconnect's state or replace its verifier.
        if (!flowState)
          throw new AppError("refresh_failed", "Token refresh failed", 503);
        const p = read().pending;
        if (!p) throw new AppError("oauth_state", "No pending authorization");
        return p.state;
      },
      clientInformation: () =>
        (flowState ? read().pending?.client : read().client) ??
        (settings.clientId
          ? ({
              client_id: settings.clientId,
              ...(settings.clientSecret
                ? { client_secret: settings.clientSecret }
                : {}),
            } satisfies OAuthClientInformationMixed)
          : undefined),
      saveClientInformation: (client) => change({ client }),
      tokens: () => (flowState ? undefined : read().tokens),
      saveTokens: (tokens) => {
        const old = flowState ? undefined : read().tokens;
        change({
          tokens: {
            ...tokens,
            ...(!tokens.refresh_token && old?.refresh_token
              ? { refresh_token: old.refresh_token }
              : {}),
          },
          expiresAt:
            typeof tokens.expires_in === "number"
              ? Date.now() + tokens.expires_in * 1000
              : undefined,
        });
        if (!flowState) this.store.update(id, { status: "ready" });
      },
      redirectToAuthorization: (url) => {
        if (!onRedirect)
          throw new AppError("needs_auth", "Reconnect this profile", 401);
        onRedirect(url.toString());
      },
      saveCodeVerifier: (verifier) => {
        const pending = read().pending;
        if (!pending)
          throw new AppError("oauth_state", "No pending authorization");
        change({ pending: { ...pending, verifier } });
      },
      codeVerifier: () => {
        const verifier = read().pending?.verifier;
        if (!verifier)
          throw new AppError("oauth_state", "Missing PKCE verifier");
        return verifier;
      },
      discoveryState: () =>
        flowState ? read().pending?.discovery : read().discovery,
      saveDiscoveryState: (discovery) => change({ discovery }),
      invalidateCredentials: (scope) => {
        const s = read();
        if (flowState) {
          const pending = s.pending!;
          if (scope === "all" || scope === "tokens") delete pending.tokens;
          if (scope === "all" || scope === "client") delete pending.client;
          if (scope === "all" || scope === "discovery") delete pending.discovery;
          if (scope === "all" || scope === "verifier") delete pending.verifier;
          this.store.saveSecret(id, s);
          return;
        }
        if (scope === "all" || scope === "tokens") {
          delete s.tokens;
          delete s.expiresAt;
        }
        if (scope === "all" || scope === "client") delete s.client;
        if (scope === "all" || scope === "discovery") delete s.discovery;
        this.store.saveSecret(id, s);
        // Stop the SDK from registering a new client after a rejected grant.
        throw new AppError("needs_auth", "Reconnect this profile", 401);
      },
    };
  }
  /**
   * Begins authorization from `origin`, the UI's origin, so the upstream
   * redirects back to a callback that browser can reach. A client registered
   * by hand keeps the loopback callback, which is what its owner registered.
   * So does a server that refuses this origin's callback; a browser that
   * cannot reach loopback finishes by pasting the callback URL.
   * `clientName` registers this attempt under another client's name, for
   * servers that refuse mcproxy; it is not remembered for the next one.
   */
  async start(id: string, origin = this.base(), clientName?: string) {
    return this.exclusive(id, async () => {
      const p = this.store.profile(id);
      const upstream = this.store.provider(p.providerId);
      if (upstream.transport.type !== "http" || p.authType !== "oauth")
        throw new AppError(
          "invalid_auth",
          "OAuth requires an HTTP OAuth profile",
        );
      const generation = this.store.generation(id);
      const secret = this.store.secret(id);
      delete secret.oauthError;
      const fixedClient = secret.auth.type === "oauth" && secret.auth.clientId;
      secret.pending = {
        state: token(),
        expiresAt: Date.now() + 10 * 60_000,
        redirectUri: `${fixedClient ? this.base() : origin}/oauth/callback`,
      };
      this.store.saveSecret(id, secret);
      let authorizationUrl: string | undefined;
      try {
        const response = await fetch(upstream.transport.url, {
          headers: { Accept: "application/json, text/event-stream" },
          signal: AbortSignal.timeout(15_000),
        });
        const { resourceMetadataUrl } = extractWWWAuthenticateParams(response);
        await response.body?.cancel();
        const { state, redirectUri } = secret.pending;
        const serverUrl = upstream.transport.url;
        const attempt = () =>
          auth(
            this.provider(id, (url) => { authorizationUrl = url; }, state, clientName),
            { serverUrl, resourceMetadataUrl },
          );
        const loopback = `${this.base()}/oauth/callback`;
        await attempt().catch((error) => {
          if (!(error instanceof CallbackRejected) || redirectUri === loopback) throw error;
          log.warn("callback refused, retrying with loopback", {
            profile: this.store.label(p),
            error: reason(error),
          });
          this.store.assertGeneration(id, generation);
          const current = this.store.secret(id);
          if (current.pending?.state !== state) throw error;
          current.pending.redirectUri = loopback;
          this.store.saveSecret(id, current);
          return attempt();
        });
        if (!authorizationUrl)
          throw new Error("Authorization did not produce a redirect");
      } catch (error) {
        const rejected = error instanceof ClientRejected ? error : undefined;
        const failure =
          rejected ??
          (error instanceof CallbackRejected ? error : undefined) ??
          new AppError("oauth_failed", "Authorization failed. Connect again to retry");
        log.warn("authorization start failed", {
          profile: this.store.label(p),
          error: reason(error),
          status: rejected?.upstreamStatus,
          client: rejected?.clientName,
        });
        this.store.assertGeneration(id, generation);
        const current = this.store.secret(id);
        if (current.pending?.state === secret.pending.state) {
          delete current.pending;
          current.oauthError = failure.message;
          this.store.saveSecret(id, current);
        }
        throw failure;
      }
      log.info("authorization started", { profile: this.store.label(p), client: clientName });
      return { authorizationUrl };
    });
  }
  async callback(state: string, code: string | null, denied?: string | null) {
    const found = this.store
      .allProviders()
      .flatMap((p) => this.store.allProfiles(p.id))
      .find((p) => this.store.secret(p.id).pending?.state === state);
    if (!found)
      throw new AppError("oauth_state", "Invalid authorization state");
    return this.exclusive(found.id, async () => {
      const secret = this.store.secret(found.id);
      if (
        !secret.pending ||
        secret.pending.state !== state ||
        secret.pending.expiresAt <= Date.now()
      ) {
        if (secret.pending?.state === state) {
          delete secret.pending;
          secret.oauthError = "Authorization expired. Connect again to retry";
          this.store.saveSecret(found.id, secret);
          log.warn("authorization expired", { profile: this.store.label(found) });
        }
        throw new AppError("oauth_state", "Expired authorization state");
      }
      if (denied) {
        log.warn("authorization denied", {
          profile: this.store.label(found),
          error: denied === "access_denied" ? denied : "other",
        });
        delete secret.pending;
        secret.oauthError = denied === "access_denied"
          ? "Authorization was denied. Connect again to retry"
          : "Authorization failed. Connect again to retry";
        this.store.saveSecret(found.id, secret);
        throw new AppError(
          "oauth_denied",
          denied === "access_denied"
            ? "Authorization was denied. Connect again to retry"
            : "Authorization failed. Connect again to retry",
        );
      }
      if (!code)
        throw new AppError("oauth_state", "Missing authorization code");
      const generation = this.store.generation(found.id);
      const upstream = this.store.provider(found.providerId);
      if (upstream.transport.type !== "http")
        throw new AppError("invalid_auth", "OAuth requires HTTP");
      try {
        const result = await auth(this.provider(found.id, undefined, state), {
          serverUrl: upstream.transport.url,
          authorizationCode: code,
        });
        if (result !== "AUTHORIZED")
          throw new Error("Authorization incomplete");
        this.store.assertGeneration(found.id, generation);
        const current = this.store.secret(found.id);
        const pending = current.pending;
        if (!pending?.tokens) throw new Error("Missing exchanged tokens");
        current.tokens = pending.tokens;
        current.expiresAt = pending.tokenExpiresAt;
        current.client = pending.client;
        current.discovery = pending.discovery;
        delete current.oauthError;
        this.store.saveSecret(found.id, current);
        this.store.update(found.id, { status: "ready" });
        this.schedule(found.id, current);
        log.info("authorized", { profile: this.store.label(found) });
        return found.id;
      } catch (error) {
        log.warn("authorization exchange failed", {
          profile: this.store.label(found),
          error: reason(error),
        });
        this.store.assertGeneration(found.id, generation);
        const current = this.store.secret(found.id);
        current.oauthError = "Authorization failed. Connect again to retry";
        this.store.saveSecret(found.id, current);
        throw new AppError("oauth_failed", current.oauthError);
      } finally {
        this.store.assertGeneration(found.id, generation);
        const current = this.store.secret(found.id);
        delete current.pending;
        this.store.saveSecret(found.id, current);
      }
    });
  }
  ready(id: string, rejectedToken?: string) {
    return this.refresh(id, rejectedToken);
  }
  private refresh(id: string, rejectedToken?: string, timer?: NodeJS.Timeout) {
    return this.exclusive(id, async () => {
      // Requests that end sessions during shutdown use the stored token as it is.
      if (this.stopping) return;
      // A foreground refresh or reconnect may have replaced this timer in the queue.
      if (timer && this.timers.get(id) !== timer) return;
      const generation = this.store.generation(id);
      const p = this.store.profile(id);
      if (p.authType !== "oauth") return;
      const s = this.store.secret(id);
      if (!s.tokens)
        throw new AppError("needs_auth", "Connect this profile first", 401);
      if (rejectedToken && s.tokens.access_token !== rejectedToken) return;
      const margin = timer ? refreshMargin : s.tokens.refresh_token ? 30_000 : 0;
      if (!rejectedToken && (!s.expiresAt || s.expiresAt > Date.now() + margin)) {
        if (timer) this.schedule(id, s);
        return;
      }
      if (!s.tokens.refresh_token) {
        this.store.update(id, { status: "needs_auth" });
        throw new AppError("needs_auth", "Reconnect this profile", 401);
      }
      const upstream = this.store.provider(p.providerId);
      if (upstream.transport.type !== "http")
        throw new Error("Invalid OAuth transport");
      try {
        await auth(this.provider(id), { serverUrl: upstream.transport.url });
        log.info("token refreshed", { profile: this.store.label(p) });
      } catch (error) {
        this.store.assertGeneration(id, generation);
        const current = this.store.secret(id);
        this.schedule(id, current);
        log.warn("token refresh failed", {
          profile: this.store.label(p),
          error: reason(error),
        });
        if (!current.tokens?.refresh_token) {
          this.store.update(id, { status: "needs_auth" });
          if (timer) return;
          throw new AppError("needs_auth", "Reconnect this profile", 401);
        }
        if (timer || (!rejectedToken && s.expiresAt && s.expiresAt > Date.now())) return;
        throw new AppError("refresh_failed", "Token refresh failed", 503);
      }
      this.schedule(id, this.store.secret(id));
    });
  }
}
