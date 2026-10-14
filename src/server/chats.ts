import type { Driver } from "neo4j-driver";

import { getNeo4jDatabase } from "./neo4j/driver.js";

export type ChatMessage = {
  id: string;
  role: "user" | "model";
  text: string;
};

export type StoredChat = {
  id: string;
  title: string;
  updatedAt: string;
  messages: ChatMessage[];
};

export class ChatNotFoundError extends Error {
  constructor(message = "Chat not found.") {
    super(message);
    this.name = "ChatNotFoundError";
  }
}

function parseMessages(raw: unknown): ChatMessage[] {
  if (typeof raw !== "string" || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((m): m is ChatMessage => {
      if (!m || typeof m !== "object") return false;
      const o = m as Record<string, unknown>;
      return (
        typeof o.id === "string" &&
        (o.role === "user" || o.role === "model") &&
        typeof o.text === "string"
      );
    });
  } catch {
    return [];
  }
}

function rowToChat(row: { get: (key: string) => unknown }): StoredChat | null {
  const id = row.get("id");
  const title = row.get("title");
  const updatedAt = row.get("updatedAt");
  if (
    typeof id !== "string" ||
    typeof title !== "string" ||
    typeof updatedAt !== "string"
  ) {
    return null;
  }
  return {
    id,
    title,
    updatedAt,
    messages: parseMessages(row.get("messagesJson")),
  };
}

export function isStoredChat(x: unknown): x is StoredChat {
  if (!x || typeof x !== "object") return false;
  const o = x as Record<string, unknown>;
  if (
    typeof o.id !== "string" ||
    typeof o.title !== "string" ||
    typeof o.updatedAt !== "string" ||
    !Array.isArray(o.messages)
  ) {
    return false;
  }
  return o.messages.every((m) => {
    if (!m || typeof m !== "object") return false;
    const msg = m as Record<string, unknown>;
    return (
      typeof msg.id === "string" &&
      (msg.role === "user" || msg.role === "model") &&
      typeof msg.text === "string"
    );
  });
}

/** All chats owned by a user via `(User)-[:HAS_CHAT]->(Chat)`. */
export async function listChatsForUser(
  driver: Driver,
  userId: string,
): Promise<StoredChat[]> {
  const session = driver.session({ database: getNeo4jDatabase() });
  try {
    const result = await session.executeRead((tx) =>
      tx.run(
        `
        MATCH (u:User { id: $userId })-[:HAS_CHAT]->(c:Chat)
        RETURN c.id AS id,
               c.title AS title,
               c.updatedAt AS updatedAt,
               c.messagesJson AS messagesJson
        ORDER BY c.updatedAt DESC
        `,
        { userId },
      ),
    );
    return result.records
      .map((row) => rowToChat(row))
      .filter((c): c is StoredChat => c !== null);
  } finally {
    await session.close();
  }
}

/** Create or update a chat and ensure `(User)-[:HAS_CHAT]->(Chat)`. */
export async function upsertChatForUser(params: {
  driver: Driver;
  userId: string;
  chat: StoredChat;
}): Promise<StoredChat> {
  const { userId, chat } = params;
  const messagesJson = JSON.stringify(chat.messages);
  const session = params.driver.session({ database: getNeo4jDatabase() });
  try {
    const result = await session.executeWrite((tx) =>
      tx.run(
        `
        MATCH (u:User { id: $userId })
        MERGE (c:Chat { id: $id })
        ON CREATE SET c.createdAt = $updatedAt
        SET c.title = $title,
            c.updatedAt = $updatedAt,
            c.messagesJson = $messagesJson
        MERGE (u)-[:HAS_CHAT]->(c)
        RETURN c.id AS id,
               c.title AS title,
               c.updatedAt AS updatedAt,
               c.messagesJson AS messagesJson
        `,
        {
          userId,
          id: chat.id,
          title: chat.title,
          updatedAt: chat.updatedAt,
          messagesJson,
        },
      ),
    );
    if (result.records.length === 0) {
      throw new Error("User not found.");
    }
    const stored = rowToChat(result.records[0]!);
    if (!stored) {
      throw new Error("Failed to save chat.");
    }
    return stored;
  } finally {
    await session.close();
  }
}

export async function deleteChatForUser(params: {
  driver: Driver;
  userId: string;
  chatId: string;
}): Promise<void> {
  const session = params.driver.session({ database: getNeo4jDatabase() });
  try {
    const result = await session.executeWrite((tx) =>
      tx.run(
        `
        MATCH (u:User { id: $userId })-[:HAS_CHAT]->(c:Chat { id: $chatId })
        DETACH DELETE c
        RETURN $chatId AS id
        `,
        { userId: params.userId, chatId: params.chatId },
      ),
    );
    if (result.records.length === 0) {
      throw new ChatNotFoundError();
    }
  } finally {
    await session.close();
  }
}

export async function deleteAllChatsForUser(
  driver: Driver,
  userId: string,
): Promise<void> {
  const session = driver.session({ database: getNeo4jDatabase() });
  try {
    await session.executeWrite((tx) =>
      tx.run(
        `
        MATCH (u:User { id: $userId })-[:HAS_CHAT]->(c:Chat)
        DETACH DELETE c
        `,
        { userId },
      ),
    );
  } finally {
    await session.close();
  }
}
