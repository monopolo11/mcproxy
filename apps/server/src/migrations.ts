// Each migration runs once inside a SQLite transaction before the listener opens.
export const migrations = [
  {
    version: 1,
    sql: `
    CREATE TABLE providers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      slug TEXT NOT NULL UNIQUE,
      transport TEXT NOT NULL,
      createdAt TEXT NOT NULL
    );
    CREATE TABLE profiles (
      id TEXT PRIMARY KEY,
      providerId TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      slug TEXT NOT NULL,
      authType TEXT NOT NULL,
      secret TEXT NOT NULL,
      tokenHash TEXT NOT NULL,
      status TEXT NOT NULL,
      createdAt TEXT NOT NULL
    );
    CREATE UNIQUE INDEX profiles_provider_slug ON profiles(providerId, slug);
  `,
  },
  {
    // Downstream tokens become revealable: the value is sealed with the vault
    // next to its hash. Profiles created before this stay hash-only until rotated.
    version: 2,
    sql: `
    ALTER TABLE profiles ADD COLUMN tokenSealed TEXT;
    ALTER TABLE profiles ADD COLUMN tokenIssuedAt TEXT;
  `,
  },
  {
    // Toolkits expose several profiles behind one endpoint and token. Members
    // follow their profile: deleting a profile removes it from every toolkit.
    version: 3,
    sql: `
    CREATE TABLE toolkits (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      slug TEXT NOT NULL UNIQUE,
      tokenHash TEXT NOT NULL,
      tokenSealed TEXT NOT NULL,
      tokenIssuedAt TEXT NOT NULL,
      createdAt TEXT NOT NULL
    );
    CREATE TABLE toolkit_members (
      toolkitId TEXT NOT NULL REFERENCES toolkits(id) ON DELETE CASCADE,
      profileId TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
      PRIMARY KEY (toolkitId, profileId)
    );
  `,
  },
  {
    // Daemon preferences set through the management API, such as the update channel.
    version: 4,
    sql: `
    CREATE TABLE settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `,
  },
  {
    // A provider's root endpoint serves all its profiles behind one token.
    // A row exists only while the root is enabled.
    version: 5,
    sql: `
    CREATE TABLE provider_roots (
      providerId TEXT PRIMARY KEY REFERENCES providers(id) ON DELETE CASCADE,
      tokenHash TEXT NOT NULL,
      tokenSealed TEXT NOT NULL,
      tokenIssuedAt TEXT NOT NULL,
      createdAt TEXT NOT NULL
    );
  `,
  },
  {
    // Sign-in for the management UI. The first four tables are Better Auth's
    // schema with its admin plugin (role, ban, impersonation columns), as its
    // getMigrations compiles them for SQLite; Better Auth validates them at
    // startup. Devices are per-user MCP client tokens. Access rows grant a
    // member, or narrow a device, to a whole MCP (null profileId) or one profile.
    version: 6,
    sql: `
    CREATE TABLE "user" ("id" text not null primary key, "name" text not null, "email" text not null unique, "emailVerified" integer not null, "image" text, "createdAt" date not null, "updatedAt" date not null, "role" text, "banned" integer, "banReason" text, "banExpires" date);
    CREATE TABLE "session" ("id" text not null primary key, "expiresAt" date not null, "token" text not null unique, "createdAt" date not null, "updatedAt" date not null, "ipAddress" text, "userAgent" text, "userId" text not null references "user" ("id") on delete cascade, "impersonatedBy" text);
    CREATE TABLE "account" ("id" text not null primary key, "accountId" text not null, "providerId" text not null, "userId" text not null references "user" ("id") on delete cascade, "accessToken" text, "refreshToken" text, "idToken" text, "accessTokenExpiresAt" date, "refreshTokenExpiresAt" date, "scope" text, "password" text, "createdAt" date not null, "updatedAt" date not null);
    CREATE TABLE "verification" ("id" text not null primary key, "identifier" text not null, "value" text not null, "expiresAt" date not null, "createdAt" date not null, "updatedAt" date not null);
    CREATE INDEX "session_userId_idx" on "session" ("userId");
    CREATE INDEX "account_userId_idx" on "account" ("userId");
    CREATE INDEX "verification_identifier_idx" on "verification" ("identifier");
    CREATE TABLE devices (
      id TEXT PRIMARY KEY,
      userId TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      tokenHash TEXT NOT NULL UNIQUE,
      tokenSealed TEXT NOT NULL,
      tokenIssuedAt TEXT NOT NULL,
      access TEXT NOT NULL,
      createdAt TEXT NOT NULL
    );
    CREATE INDEX devices_user ON devices(userId);
    CREATE TABLE user_access (
      userId TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
      providerId TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
      profileId TEXT REFERENCES profiles(id) ON DELETE CASCADE
    );
    CREATE INDEX user_access_user ON user_access(userId);
    CREATE TABLE device_access (
      deviceId TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
      providerId TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
      profileId TEXT REFERENCES profiles(id) ON DELETE CASCADE
    );
    CREATE INDEX device_access_device ON device_access(deviceId);
  `,
  },
] as const;
