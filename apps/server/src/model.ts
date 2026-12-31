import { z } from "zod";
const slug = z
  .string()
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
  .max(80);
const name = z.string().trim().min(1).max(160);
const entries = z.record(
  z.string().regex(/^[A-Za-z_][A-Za-z0-9_-]*$/),
  z.string().max(16384),
);
export const providerInput = z.object({
  name,
  slug,
  transport: z.discriminatedUnion("type", [
    z.object({
      type: z.literal("http"),
      url: z.url().refine((value) => {
        const u = new URL(value);
        return (
          ["https:", "http:"].includes(u.protocol) &&
          !u.username &&
          !u.password &&
          !u.hash
        );
      }, "Use an HTTP URL without credentials or fragment"),
    }),
    z.object({
      type: z.literal("stdio"),
      command: z.string().min(1).max(4096),
      args: z.array(z.string()).max(100),
      cwd: z.string().optional(),
    }),
  ]),
});
const forbidden =
  /^(host|connection|content-length|transfer-encoding|upgrade|keep-alive|te|trailer|proxy-.*|mcp-.*|forwarded|x-forwarded-.*|x-real-ip|sec-.*|origin|accept|content-type|cookie|set-cookie|x-mcproxy-.*)$/i;
export const authInput = z.discriminatedUnion("type", [
  z.object({ type: z.literal("none") }),
  z.object({
    type: z.literal("bearer"),
    token: z
      .string()
      .min(1)
      .max(16384)
      .refine((v) => !/[\r\n]/.test(v), "Invalid token"),
  }),
  z.object({
    type: z.literal("headers"),
    headers: entries.refine(
      (v) =>
        Object.entries(v).every(
          ([k, s]) => !forbidden.test(k) && !/[\r\n]/.test(s),
        ),
      "Forbidden authentication header",
    ),
  }),
  z.object({ type: z.literal("env"), env: entries }),
  z.object({
    type: z.literal("oauth"),
    clientId: z.string().min(1).optional(),
    clientSecret: z.string().optional(),
    scopes: z.array(z.string()).optional(),
  }),
]);
export const profileInput = z.object({ name, slug, auth: authInput });
export const profilePatch = z.object({
  name: name.optional(),
  auth: authInput.optional(),
});
/** `clientName` registers with the authorization server under another client's name. */
export const oauthStartInput = z.object({ clientName: name.optional() });
/** A callback URL pasted by hand when the browser could not reach `/oauth/callback`. */
export const oauthCallbackInput = z.object({ url: z.string().trim().min(1).max(8192) });
const profileIds = z.array(z.string().min(1).max(64)).max(64);
export const toolkitInput = z.object({ name, slug, profileIds });
export const toolkitPatch = z.object({
  name: name.optional(),
  profileIds: profileIds.optional(),
});
const id = z.string().min(1).max(64);
/** A whole MCP (no profileId, including profiles added later) or one of its profiles. */
export const accessTarget = z.object({ providerId: id, profileId: id.optional() });
const targets = z.array(accessTarget).max(256);
/** A device reaches what its owner reaches, or only its targets within that. */
export const deviceAccess = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("owner") }),
  z.object({ mode: z.literal("rules"), targets }),
]);
export const deviceInput = z.object({ name, access: deviceAccess });
export const devicePatch = z.object({
  name: name.optional(),
  access: deviceAccess.optional(),
});
/** Admins manage everything; members use the MCPs their targets grant. */
export const roles = ["admin", "member"] as const;
const email = z.email().max(254);
const password = z.string().min(8).max(128);
export const setupInput = z.object({ name, email, password });
export const userInput = z.object({
  name,
  email,
  password,
  role: z.enum(roles),
  targets,
});
export const userPatch = z.object({
  role: z.enum(roles).optional(),
  password: password.optional(),
  targets: targets.optional(),
});
export type AccessTarget = z.infer<typeof accessTarget>;
export type DeviceAccess = z.infer<typeof deviceAccess>;
export type Role = (typeof roles)[number];
export type AuthInput = z.infer<typeof authInput>;
export type ProviderInput = z.infer<typeof providerInput>;
export class AppError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 400,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}
export function compatible(
  transport: ProviderInput["transport"],
  auth: AuthInput,
) {
  if (
    (transport.type === "stdio" && !["none", "env"].includes(auth.type)) ||
    (transport.type === "http" && auth.type === "env")
  )
    throw new AppError(
      "incompatible_auth",
      "Authentication does not match transport",
    );
}
/**
 * Tool name prefix per member profile. A provider with one profile in the
 * toolkit prefixes with its slug; with several, each adds its profile slug.
 * Hyphens become underscores so the prefix reads as one identifier.
 */
export function toolPrefixes(
  members: readonly { profile: { id: string; slug: string }; provider: { slug: string } }[],
) {
  const perProvider = new Map<string, number>();
  for (const { provider } of members)
    perProvider.set(provider.slug, (perProvider.get(provider.slug) ?? 0) + 1);
  return new Map(
    members.map(({ profile, provider }) => [
      profile.id,
      (perProvider.get(provider.slug) ?? 0) > 1
        ? `${identifier(provider.slug)}_${identifier(profile.slug)}_`
        : `${identifier(provider.slug)}_`,
    ]),
  );
}
/**
 * Tool name prefix per profile on a provider's root endpoint: none when the
 * provider has one profile, otherwise the profile slug.
 */
export function rootPrefixes(profiles: readonly { id: string; slug: string }[]) {
  return new Map(
    profiles.map((p) => [
      p.id,
      profiles.length > 1 ? `${identifier(p.slug)}_` : "",
    ]),
  );
}
const identifier = (slug: string) => slug.replace(/-/g, "_");
