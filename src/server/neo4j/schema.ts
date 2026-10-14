import type { Driver } from "neo4j-driver";

import { getNeo4jDatabase } from "./driver.js";

/** Must match Gemini `text-embedding-004` output size. */
export const KNOWLEDGE_EMBEDDING_DIMENSIONS = 768;

const VECTOR_INDEX = "knowledge_chunk_embeddings";

export async function ensureKnowledgeSchema(driver: Driver): Promise<void> {
  const database = getNeo4jDatabase();
  const session = driver.session({ database });
  try {
    await session.executeWrite((tx) =>
      tx.run(`
        CREATE CONSTRAINT knowledge_chunk_id_unique IF NOT EXISTS
        FOR (c:KnowledgeChunk) REQUIRE c.id IS UNIQUE
      `),
    );
    await session.executeWrite((tx) =>
      tx.run(`
        CREATE VECTOR INDEX ${VECTOR_INDEX} IF NOT EXISTS
        FOR (c:KnowledgeChunk) ON (c.embedding)
        OPTIONS {
          indexConfig: {
            \`vector.dimensions\`: ${KNOWLEDGE_EMBEDDING_DIMENSIONS},
            \`vector.similarity_function\`: 'cosine'
          }
        }
      `),
    );
  } finally {
    await session.close();
  }
}

/** Unique id + email constraints for application `:User` nodes. */
export async function ensureUserSchema(driver: Driver): Promise<void> {
  const database = getNeo4jDatabase();
  const session = driver.session({ database });
  try {
    await session.executeWrite((tx) =>
      tx.run(`
        CREATE CONSTRAINT user_id_unique IF NOT EXISTS
        FOR (u:User) REQUIRE u.id IS UNIQUE
      `),
    );
    await session.executeWrite((tx) =>
      tx.run(`
        CREATE CONSTRAINT user_email_unique IF NOT EXISTS
        FOR (u:User) REQUIRE u.email IS UNIQUE
      `),
    );
  } finally {
    await session.close();
  }
}

/** Unique id for chat threads owned by users via `:HAS_CHAT`. */
export async function ensureChatSchema(driver: Driver): Promise<void> {
  const database = getNeo4jDatabase();
  const session = driver.session({ database });
  try {
    await session.executeWrite((tx) =>
      tx.run(`
        CREATE CONSTRAINT chat_id_unique IF NOT EXISTS
        FOR (c:Chat) REQUIRE c.id IS UNIQUE
      `),
    );
  } finally {
    await session.close();
  }
}

export { VECTOR_INDEX };
