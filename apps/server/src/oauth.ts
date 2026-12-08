import {
  auth as sdkAuth,
  extractWWWAuthenticateParams,
  type OAuthClientProvider,
} from "@modelcontextprotocol/sdk/client/auth.js";
import { type OAuthClientInformationMixed } from "@modelcontextprotocol/sdk/shared/auth.js";
import { AppError } from "./model.js";
import { Store, token } from "./store.js";
import { logger, reason } from "./log.js";
const log = logger("oauth");
const auth: typeof sdkAuth = (provider, options) =>
  sdkAuth(provider, {
    scope: provider.clientMetadata.scope,
    ...options,
    fetchFn: (url, init) =>
      fetch(url, { ...init, signal: AbortSignal.timeout(15_000) }),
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
      ...(this.clientId && !settings.clientId ? { clientMetadataUrl: this.clientId } : {}),
      clientMetadata: {
        ...clientFields,
        redirect_uris: [redirectUrl],
        token_endpoint_auth_method: settings.clientSecret
          ? "client_secret_post"
          : "none",
        ...(settings.scopes ? { scope: settings.scopes.join(" ") } : {}),
      },
      state: () => {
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
      },
    };
  }
  /**
   * Begins authorization from `origin`, the UI's origin, so the upstream
   * redirects back to a callback that browser can reach. A client registered
   * by hand keeps the loopback callback, which is what its owner registered.
   */
  async start(id: string, origin = this.base()) {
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
        await auth(
          this.provider(
            id,
            (url) => { authorizationUrl = url; },
            secret.pending.state,
          ),
          { serverUrl: upstream.transport.url, resourceMetadataUrl },
        );
        if (!authorizationUrl)
          throw new Error("Authorization did not produce a redirect");
      } catch (error) {
        log.warn("authorization start failed", {
          profile: this.store.label(p),
          error: reason(error),
        });
        this.store.assertGeneration(id, generation);
        const current = this.store.secret(id);
        if (current.pending?.state === secret.pending.state) {
          delete current.pending;
          current.oauthError = "Authorization failed. Connect again to retry";
          this.store.saveSecret(id, current);
        }
        throw new AppError(
          "oauth_failed",
          "Authorization failed. Connect again to retry",
        );
      }
      log.info("authorization started", { profile: this.store.label(p) });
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
  async ready(id: string, rejectedToken?: string) {
    return this.exclusive(id, async () => {
      const generation = this.store.generation(id);
      const p = this.store.profile(id);
      const s = this.store.secret(id);
      if (p.authType !== "oauth") return;
      if (!s.tokens)
        throw new AppError("needs_auth", "Connect this profile first", 401);
      if (rejectedToken && s.tokens.access_token !== rejectedToken) return;
      if (rejectedToken || (s.expiresAt && s.expiresAt < Date.now() + 30_000)) {
        const upstream = this.store.provider(p.providerId);
        if (upstream.transport.type !== "http")
          throw new Error("Invalid OAuth transport");
        try {
          await auth(this.provider(id), { serverUrl: upstream.transport.url });
          log.info("token refreshed", { profile: this.store.label(p) });
        } catch (error) {
          log.warn("token refresh failed: profile needs reconnect", {
            profile: this.store.label(p),
            error: reason(error),
          });
          this.store.assertGeneration(id, generation);
          this.store.update(id, { status: "needs_auth" });
          throw new AppError("needs_auth", "Reconnect this profile", 401);
        }
      }
    });
  }
}
