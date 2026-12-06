import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import {
  AppError,
  type AccessTarget,
  type DeviceAccess,
  type Role,
} from "./model.js";
import { hash, profiles, providers, token, type Store } from "./store.js";

/** Better Auth's user table, read here for roles; Better Auth owns its writes. */
export const users = sqliteTable("user", {
  id: text().primaryKey(),
  name: text().notNull(),
  email: text().notNull(),
  role: text(),
  banned: integer({ mode: "boolean" }),
  createdAt: integer({ mode: "timestamp_ms" }).notNull(),
});
export const devices = sqliteTable("devices", {
  id: text().primaryKey(),
  userId: text().notNull(),
  name: text().notNull(),
  tokenHash: text().notNull(),
  tokenSealed: text().notNull(),
  tokenIssuedAt: text().notNull(),
  access: text().$type<DeviceAccess["mode"]>().notNull(),
  createdAt: text().notNull(),
});
const userAccess = sqliteTable("user_access", {
  userId: text().notNull(),
  providerId: text().notNull(),
  profileId: text(),
});
const deviceAccess = sqliteTable("device_access", {
  deviceId: text().notNull(),
  providerId: text().notNull(),
  profileId: text(),
});
export type User = typeof users.$inferSelect;
export type Device = typeof devices.$inferSelect;

/** What a user or device may use: whole MCPs, single profiles, or everything. */
export interface Reach {
  profile(p: { id: string; providerId: string }): boolean;
  /** Every profile of the MCP, including ones added later. */
  provider(providerId: string): boolean;
}
const everything: Reach = { profile: () => true, provider: () => true };
const nothing: Reach = { profile: () => false, provider: () => false };
function reachOf(targets: readonly AccessTarget[]): Reach {
  const whole = new Set(targets.filter((t) => !t.profileId).map((t) => t.providerId));
  const single = new Set(targets.flatMap((t) => (t.profileId ? [t.profileId] : [])));
  return {
    profile: (p) => whole.has(p.providerId) || single.has(p.id),
    provider: (id) => whole.has(id),
  };
}
const both = (a: Reach, b: Reach): Reach => ({
  profile: (p) => a.profile(p) && b.profile(p),
  provider: (id) => a.provider(id) && b.provider(id),
});
/** Whether `reach` covers a whole target. */
export const covers = (reach: Reach, t: AccessTarget) =>
  t.profileId
    ? reach.profile({ id: t.profileId, providerId: t.providerId })
    : reach.provider(t.providerId);

/** One row per target, without duplicates. */
const unique = (targets: readonly AccessTarget[]) => [
  ...new Map(
    targets.map((t) => [`${t.providerId}/${t.profileId ?? ""}`, t]),
  ).values(),
];
const asTarget = (row: { providerId: string; profileId: string | null }): AccessTarget =>
  row.profileId ? { providerId: row.providerId, profileId: row.profileId } : { providerId: row.providerId };

/**
 * Users' roles and grants, and devices: per-user MCP client tokens whose
 * reach is their owner's, optionally narrowed to their own targets.
 */
export class Access {
  constructor(private readonly store: Store) {}
  private get db() {
    return this.store.db;
  }
  allUsers() {
    return this.db.select().from(users).all();
  }
  user(id: string) {
    const u = this.db.select().from(users).where(eq(users.id, id)).get();
    if (!u) throw new AppError("not_found", "User not found", 404);
    return u;
  }
  userCount() {
    return this.allUsers().length;
  }
  /** Admins left when `except` stops being one. */
  adminsBesides(except: string) {
    return this.allUsers().filter((u) => u.role === "admin" && !u.banned && u.id !== except).length;
  }
  userTargets(userId: string) {
    return this.db.select().from(userAccess).where(eq(userAccess.userId, userId)).all().map(asTarget);
  }
  setUserTargets(userId: string, targets: readonly AccessTarget[]) {
    this.validate(targets);
    this.store.sqlite.transaction(() => {
      this.db.delete(userAccess).where(eq(userAccess.userId, userId)).run();
      const rows = unique(targets).map((t) => ({ userId, providerId: t.providerId, profileId: t.profileId ?? null }));
      if (rows.length) this.db.insert(userAccess).values(rows).run();
    })();
  }
  /** Admins reach everything, members their grants, banned users nothing. */
  reach(user: Pick<User, "id" | "role" | "banned">): Reach {
    if (user.banned) return nothing;
    if ((user.role as Role | null) === "admin") return everything;
    return reachOf(this.userTargets(user.id));
  }
  /** The owner's reach, narrowed to the device's targets in `rules` mode. */
  deviceReach(device: Device): Reach {
    const owner = this.reach(this.user(device.userId));
    return device.access === "owner" ? owner : both(owner, reachOf(this.deviceTargets(device.id)));
  }
  /** Targets must name an existing MCP, and a profile of that MCP. */
  validate(targets: readonly AccessTarget[]) {
    for (const t of targets) {
      const found = t.profileId
        ? this.db
            .select({ id: profiles.id })
            .from(profiles)
            .where(and(eq(profiles.id, t.profileId), eq(profiles.providerId, t.providerId)))
            .get()
        : this.db.select({ id: providers.id }).from(providers).where(eq(providers.id, t.providerId)).get();
      if (!found) throw new AppError("invalid_target", "MCP or profile not found");
    }
  }
  devices(userId?: string) {
    const query = this.db.select().from(devices);
    return (userId ? query.where(eq(devices.userId, userId)) : query).all();
  }
  device(id: string) {
    const d = this.db.select().from(devices).where(eq(devices.id, id)).get();
    if (!d) throw new AppError("not_found", "Device not found", 404);
    return d;
  }
  /** The device a bearer token belongs to, if any. */
  deviceByToken(supplied: string) {
    return this.db.select().from(devices).where(eq(devices.tokenHash, hash(supplied))).get();
  }
  deviceTargets(id: string) {
    return this.db.select().from(deviceAccess).where(eq(deviceAccess.deviceId, id)).all().map(asTarget);
  }
  private setDeviceAccess(id: string, access: DeviceAccess) {
    this.db.update(devices).set({ access: access.mode }).where(eq(devices.id, id)).run();
    this.db.delete(deviceAccess).where(eq(deviceAccess.deviceId, id)).run();
    if (access.mode === "rules") {
      const rows = unique(access.targets).map((t) => ({ deviceId: id, providerId: t.providerId, profileId: t.profileId ?? null }));
      if (rows.length) this.db.insert(deviceAccess).values(rows).run();
    }
  }
  /**
   * Devices may only name targets their owner reaches, so a member cannot
   * widen a device past their own grants.
   */
  private checkWithin(userId: string, access: DeviceAccess) {
    if (access.mode === "owner") return;
    this.validate(access.targets);
    const owner = this.reach(this.user(userId));
    if (!access.targets.every((t) => covers(owner, t)))
      throw new AppError("forbidden_target", "A device can only reach what its owner can", 403);
  }
  createDevice(userId: string, input: { name: string; access: DeviceAccess }) {
    this.checkWithin(userId, input.access);
    const accessToken = token();
    const d: Device = {
      id: randomUUID(),
      userId,
      name: input.name,
      tokenHash: hash(accessToken),
      tokenSealed: this.store.vault.seal(accessToken),
      tokenIssuedAt: new Date().toISOString(),
      access: input.access.mode,
      createdAt: new Date().toISOString(),
    };
    this.store.sqlite.transaction(() => {
      this.db.insert(devices).values(d).run();
      this.setDeviceAccess(d.id, input.access);
    })();
    return { device: d, accessToken };
  }
  updateDevice(id: string, patch: { name?: string; access?: DeviceAccess }) {
    const d = this.device(id);
    if (patch.access) this.checkWithin(d.userId, patch.access);
    this.store.sqlite.transaction(() => {
      if (patch.name) this.db.update(devices).set({ name: patch.name }).where(eq(devices.id, id)).run();
      if (patch.access) this.setDeviceAccess(id, patch.access);
    })();
    return this.device(id);
  }
  deleteDevice(id: string) {
    this.device(id);
    this.db.delete(devices).where(eq(devices.id, id)).run();
  }
  rotateDeviceToken(id: string) {
    this.device(id);
    const accessToken = token();
    this.db
      .update(devices)
      .set({
        tokenHash: hash(accessToken),
        tokenSealed: this.store.vault.seal(accessToken),
        tokenIssuedAt: new Date().toISOString(),
      })
      .where(eq(devices.id, id))
      .run();
    return accessToken;
  }
  revealDeviceToken(id: string) {
    return this.store.vault.open<string>(this.device(id).tokenSealed);
  }
  /** A device without token material; targets only in `rules` mode. */
  deviceView(d: Device) {
    const owner = this.user(d.userId);
    return {
      id: d.id,
      name: d.name,
      userId: d.userId,
      owner: { name: owner.name, email: owner.email },
      access:
        d.access === "owner"
          ? ({ mode: "owner" } as const)
          : ({ mode: "rules", targets: this.deviceTargets(d.id) } as const),
      tokenIssuedAt: d.tokenIssuedAt,
      createdAt: d.createdAt,
    };
  }
  userView(u: User) {
    return {
      id: u.id,
      name: u.name,
      email: u.email,
      role: (u.role === "admin" ? "admin" : "member") satisfies Role,
      targets: u.role === "admin" ? [] : this.userTargets(u.id),
      devices: this.devices(u.id).length,
      createdAt: u.createdAt.toISOString(),
    };
  }
}
