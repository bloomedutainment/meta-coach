import { randomBytes, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

import type { Driver } from "neo4j-driver";

import { getNeo4jDatabase } from "./neo4j/driver.js";

const scryptAsync = promisify(scrypt);

export type UserPublic = {
  id: string;
  email: string;
  name: string;
  createdAt: string;
};

/** Public user plus a session token used to scope chat APIs. */
export type AuthSession = UserPublic & {
  sessionToken: string;
};

export class UserConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UserConflictError";
  }
}

export class UserNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UserNotFoundError";
  }
}

export class InvalidCredentialsError extends Error {
  constructor(message = "Invalid email or password.") {
    super(message);
    this.name = "InvalidCredentialsError";
  }
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

function recordToUser(row: {
  get: (key: string) => unknown;
}): UserPublic | null {
  const id = row.get("id");
  const email = row.get("email");
  const name = row.get("name");
  const createdAt = row.get("createdAt");
  if (
    typeof id !== "string" ||
    typeof email !== "string" ||
    typeof name !== "string" ||
    typeof createdAt !== "string"
  ) {
    return null;
  }
  return { id, email, name, createdAt };
}

function recordToAuthSession(row: {
  get: (key: string) => unknown;
}): AuthSession | null {
  const user = recordToUser(row);
  const sessionToken = row.get("sessionToken");
  if (!user || typeof sessionToken !== "string" || !sessionToken) {
    return null;
  }
  return { ...user, sessionToken };
}

async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16).toString("hex");
  const derived = (await scryptAsync(password, salt, 64)) as Buffer;
  return `${salt}:${derived.toString("hex")}`;
}

/** Verifies a password against a stored `salt:hash` value (for future login). */
export async function verifyPassword(
  password: string,
  passwordHash: string,
): Promise<boolean> {
  const [salt, storedHex] = passwordHash.split(":");
  if (!salt || !storedHex) return false;
  const derived = (await scryptAsync(password, salt, 64)) as Buffer;
  const stored = Buffer.from(storedHex, "hex");
  if (stored.length !== derived.length) return false;
  return timingSafeEqual(stored, derived);
}

export async function createUser(params: {
  driver: Driver;
  email: string;
  name: string;
  password: string;
}): Promise<AuthSession> {
  const email = normalizeEmail(params.email);
  const name = params.name.trim();
  if (!email || !email.includes("@")) {
    throw new Error("A valid email is required.");
  }
  if (!name) {
    throw new Error("Name is required.");
  }
  if (params.password.length < 8) {
    throw new Error("Password must be at least 8 characters.");
  }

  const id = randomUUID();
  const sessionToken = randomUUID();
  const passwordHash = await hashPassword(params.password);
  const createdAt = new Date().toISOString();

  const session = params.driver.session({ database: getNeo4jDatabase() });
  try {
    const result = await session.executeWrite((tx) =>
      tx.run(
        `
        CREATE (u:User {
          id: $id,
          email: $email,
          name: $name,
          passwordHash: $passwordHash,
          sessionToken: $sessionToken,
          createdAt: $createdAt
        })
        RETURN u.id AS id,
               u.email AS email,
               u.name AS name,
               u.createdAt AS createdAt,
               u.sessionToken AS sessionToken
        `,
        { id, email, name, passwordHash, sessionToken, createdAt },
      ),
    );
    const user = result.records[0]
      ? recordToAuthSession(result.records[0])
      : null;
    if (!user) {
      throw new Error("Failed to create user.");
    }
    return user;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/already exists|ConstraintValidationFailed|unique/i.test(message)) {
      throw new UserConflictError("A user with this email already exists.");
    }
    throw err;
  } finally {
    await session.close();
  }
}

export async function listUsers(driver: Driver): Promise<UserPublic[]> {
  const session = driver.session({ database: getNeo4jDatabase() });
  try {
    const result = await session.executeRead((tx) =>
      tx.run(
        `
        MATCH (u:User)
        RETURN u.id AS id, u.email AS email, u.name AS name, u.createdAt AS createdAt
        ORDER BY u.createdAt DESC
        `,
      ),
    );
    return result.records
      .map((row) => recordToUser(row))
      .filter((u): u is UserPublic => u !== null);
  } finally {
    await session.close();
  }
}

export async function getUserById(
  driver: Driver,
  id: string,
): Promise<UserPublic | null> {
  const session = driver.session({ database: getNeo4jDatabase() });
  try {
    const result = await session.executeRead((tx) =>
      tx.run(
        `
        MATCH (u:User { id: $id })
        RETURN u.id AS id, u.email AS email, u.name AS name, u.createdAt AS createdAt
        `,
        { id },
      ),
    );
    const row = result.records[0];
    return row ? recordToUser(row) : null;
  } finally {
    await session.close();
  }
}

export async function loginUser(params: {
  driver: Driver;
  email: string;
  password: string;
}): Promise<AuthSession> {
  const email = normalizeEmail(params.email);
  if (!email || !params.password) {
    throw new InvalidCredentialsError();
  }

  const session = params.driver.session({ database: getNeo4jDatabase() });
  try {
    const found = await session.executeRead((tx) =>
      tx.run(
        `
        MATCH (u:User { email: $email })
        RETURN u.id AS id,
               u.email AS email,
               u.name AS name,
               u.createdAt AS createdAt,
               u.passwordHash AS passwordHash
        `,
        { email },
      ),
    );
    const row = found.records[0];
    if (!row) {
      throw new InvalidCredentialsError();
    }
    const passwordHash = row.get("passwordHash");
    if (typeof passwordHash !== "string") {
      throw new InvalidCredentialsError();
    }
    const ok = await verifyPassword(params.password, passwordHash);
    if (!ok) {
      throw new InvalidCredentialsError();
    }

    const sessionToken = randomUUID();
    const updated = await session.executeWrite((tx) =>
      tx.run(
        `
        MATCH (u:User { email: $email })
        SET u.sessionToken = $sessionToken
        RETURN u.id AS id,
               u.email AS email,
               u.name AS name,
               u.createdAt AS createdAt,
               u.sessionToken AS sessionToken
        `,
        { email, sessionToken },
      ),
    );
    const user = updated.records[0]
      ? recordToAuthSession(updated.records[0])
      : null;
    if (!user) {
      throw new InvalidCredentialsError();
    }
    return user;
  } finally {
    await session.close();
  }
}

export async function getUserBySessionToken(
  driver: Driver,
  sessionToken: string,
): Promise<UserPublic | null> {
  const token = sessionToken.trim();
  if (!token) return null;
  const session = driver.session({ database: getNeo4jDatabase() });
  try {
    const result = await session.executeRead((tx) =>
      tx.run(
        `
        MATCH (u:User { sessionToken: $sessionToken })
        RETURN u.id AS id, u.email AS email, u.name AS name, u.createdAt AS createdAt
        `,
        { sessionToken: token },
      ),
    );
    const row = result.records[0];
    return row ? recordToUser(row) : null;
  } finally {
    await session.close();
  }
}

export async function clearSessionToken(
  driver: Driver,
  sessionToken: string,
): Promise<void> {
  const token = sessionToken.trim();
  if (!token) return;
  const session = driver.session({ database: getNeo4jDatabase() });
  try {
    await session.executeWrite((tx) =>
      tx.run(
        `
        MATCH (u:User { sessionToken: $sessionToken })
        REMOVE u.sessionToken
        `,
        { sessionToken: token },
      ),
    );
  } finally {
    await session.close();
  }
}

export async function deleteUser(driver: Driver, id: string): Promise<void> {
  const session = driver.session({ database: getNeo4jDatabase() });
  try {
    const result = await session.executeWrite((tx) =>
      tx.run(
        `
        MATCH (u:User { id: $id })
        OPTIONAL MATCH (u)-[:HAS_CHAT]->(c:Chat)
        DETACH DELETE c, u
        RETURN $id AS id
        `,
        { id },
      ),
    );
    if (result.records.length === 0) {
      throw new UserNotFoundError("User not found.");
    }
  } finally {
    await session.close();
  }
}
