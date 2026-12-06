import type { AccessTarget, Device, Profile, Provider, Toolkit, User } from "./api"
import { clientServerName } from "./clients"

// The daemon's reach rules (apps/server/src/access.ts), mirrored so pages can
// show what a device reaches without asking the daemon for every endpoint.

/** What a user or device may use. */
export type Reach = {
  profile: (profile: Pick<Profile, "id" | "providerId">) => boolean
  /** Every profile of the MCP, including ones added later. */
  provider: (providerId: string) => boolean
}

const everything: Reach = { profile: () => true, provider: () => true }

export function reachOf(targets: readonly AccessTarget[]): Reach {
  const whole = new Set(targets.filter((t) => !t.profileId).map((t) => t.providerId))
  const single = new Set(targets.flatMap((t) => (t.profileId ? [t.profileId] : [])))
  return {
    profile: (p) => whole.has(p.providerId) || single.has(p.id),
    provider: (id) => whole.has(id),
  }
}

/** Admins reach everything, members their targets. */
export const userReach = (user: Pick<User, "role" | "targets">): Reach =>
  user.role === "admin" ? everything : reachOf(user.targets)

/** The owner's reach, narrowed to the device's targets in rules mode. */
export function deviceReach(owner: Reach, device: Pick<Device, "access">): Reach {
  if (device.access.mode === "owner") return owner
  const own = reachOf(device.access.targets)
  return {
    profile: (p) => owner.profile(p) && own.profile(p),
    provider: (id) => owner.provider(id) && own.provider(id),
  }
}

/** An MCP endpoint a device token opens, with the name clients register it under. */
export type Endpoint = {
  key: string
  kind: "profile" | "root" | "toolkit"
  label: string
  name: string
  endpoint: string
  /** For a toolkit the device only partly reaches, how much: "1 of 2 profiles". */
  detail?: string
}

/** Rules mode with nothing chosen: a device that could open no endpoint. */
export const reachesNothing = (access: Device["access"]) => access.mode === "rules" && access.targets.length === 0

/**
 * Endpoints `reach` opens among those the signed-in user can see: profiles it
 * reaches, enabled roots and toolkits serving at least one such profile.
 */
export function reachableEndpoints(
  reach: Reach,
  providers: readonly Provider[],
  profiles: ReadonlyMap<string, readonly Profile[]>,
  toolkits: readonly Toolkit[],
): Endpoint[] {
  const out: Endpoint[] = []
  for (const provider of providers) {
    const reached = (profiles.get(provider.id) ?? []).filter((p) => reach.profile(p))
    if (provider.root && reached.length > 0)
      out.push({
        key: `root:${provider.id}`,
        kind: "root",
        label: provider.name,
        name: provider.slug,
        endpoint: provider.root.endpoint,
      })
    for (const profile of reached)
      out.push({
        key: `profile:${profile.id}`,
        kind: "profile",
        label: `${provider.name} / ${profile.name}`,
        name: clientServerName(provider.slug, profile.slug),
        endpoint: profile.endpoint,
      })
  }
  for (const toolkit of toolkits) {
    const reached = toolkit.members.filter((m) => reach.profile({ id: m.profileId, providerId: m.providerId }))
    if (reached.length > 0)
      out.push({
        key: `toolkit:${toolkit.id}`,
        kind: "toolkit",
        label: toolkit.name,
        name: toolkit.slug,
        endpoint: toolkit.endpoint,
        ...(reached.length < toolkit.members.length
          ? { detail: `${reached.length} of ${toolkit.members.length} profiles` }
          : {}),
      })
  }
  return out
}

/** Short description of a target list: "All MCPs", "Linear, Notion / Work", "Nothing". */
export function describeTargets(
  targets: readonly AccessTarget[] | "all",
  providers: readonly Provider[],
  profiles: ReadonlyMap<string, readonly Profile[]>,
): string {
  if (targets === "all") return "All MCPs"
  if (targets.length === 0) return "Nothing"
  return targets
    .map((t) => {
      const provider = providers.find((p) => p.id === t.providerId)
      if (!t.profileId) return provider?.name ?? "Unknown MCP"
      const profile = profiles.get(t.providerId)?.find((p) => p.id === t.profileId)
      return `${provider?.name ?? "Unknown"} / ${profile?.name ?? "Unknown"}`
    })
    .join(", ")
}
