import { randomUUID } from "node:crypto";

import { TaskType } from "@google/generative-ai";
import neo4j, { type Driver } from "neo4j-driver";

import { embedText } from "./embeddings.js";
import { getNeo4jDatabase } from "./neo4j/driver.js";
import { VECTOR_INDEX } from "./neo4j/schema.js";

export type RagCitation = {
  sourceId: string;
  excerpt: string;
  score: number;
};

function chunkText(text: string, maxChars: number): string[] {
  const t = text.trim();
  if (!t) return [];
  const out: string[] = [];
  for (let i = 0; i < t.length; i += maxChars) {
    out.push(t.slice(i, i + maxChars));
  }
  return out;
}

export async function retrieveRagContext(params: {
  driver: Driver;
  apiKey: string;
  embeddingModel?: string;
  query: string;
  topK?: number;
}): Promise<{ context: string; citations: RagCitation[] }> {
  const topK = Math.min(20, Math.max(1, params.topK ?? 5));
  const q = params.query.trim();
  if (!q) return { context: "", citations: [] };

  const vector = await embedText({
    apiKey: params.apiKey,
    model: params.embeddingModel,
    text: q,
    taskType: TaskType.RETRIEVAL_QUERY,
  });

  const session = params.driver.session({ database: getNeo4jDatabase() });
  try {
    const result = await session.run(
      `
      CALL db.index.vector.queryNodes('${VECTOR_INDEX}', $topK, $vector)
      YIELD node AS c, score
      RETURN c.text AS text, c.sourceId AS sourceId, score AS score
      `,
      { topK: neo4j.int(topK), vector },
    );

    const parts: string[] = [];
    const citations: RagCitation[] = [];
    for (const row of result.records) {
      const text = row.get("text");
      const sourceId = row.get("sourceId");
      const scoreRaw = row.get("score");
      if (typeof text === "string" && text.trim()) {
        const clean = text.trim();
        parts.push(clean);
        citations.push({
          sourceId:
            typeof sourceId === "string" && sourceId.trim()
              ? sourceId.trim()
              : "unknown-source",
          excerpt: clean.slice(0, 280),
          score: typeof scoreRaw === "number" ? scoreRaw : Number(scoreRaw) || 0,
        });
      }
    }
    return {
      context: parts.join("\n\n---\n\n"),
      citations,
    };
  } finally {
    await session.close();
  }
}

export async function ingestKnowledgeText(params: {
  driver: Driver;
  apiKey: string;
  embeddingModel?: string;
  text: string;
  sourceId?: string | null;
  maxChunkChars?: number;
}): Promise<{ chunkCount: number }> {
  const maxChunk = params.maxChunkChars ?? 2000;
  const pieces = chunkText(params.text, maxChunk);
  if (pieces.length === 0) {
    return { chunkCount: 0 };
  }

  const session = params.driver.session({ database: getNeo4jDatabase() });
  try {
    let count = 0;
    for (const text of pieces) {
      const id = randomUUID();
      const embedding = await embedText({
        apiKey: params.apiKey,
        model: params.embeddingModel,
        text,
        taskType: TaskType.RETRIEVAL_DOCUMENT,
      });
      await session.executeWrite((tx) =>
        tx.run(
          `
          MERGE (c:KnowledgeChunk { id: $id })
          SET c.text = $text,
              c.embedding = $embedding,
              c.sourceId = $sourceId,
              c.updatedAt = datetime()
          `,
          {
            id,
            text,
            embedding,
            sourceId: params.sourceId ?? null,
          },
        ),
      );
      count += 1;
    }
    return { chunkCount: count };
  } finally {
    await session.close();
  }
}

export async function replaceKnowledgeSource(params: {
  driver: Driver;
  apiKey: string;
  embeddingModel?: string;
  text: string;
  sourceId: string;
  maxChunkChars?: number;
}): Promise<{ chunkCount: number }> {
  const session = params.driver.session({ database: getNeo4jDatabase() });
  try {
    await session.executeWrite((tx) =>
      tx.run(
        `
        MATCH (c:KnowledgeChunk { sourceId: $sourceId })
        DETACH DELETE c
        `,
        { sourceId: params.sourceId },
      ),
    );
  } finally {
    await session.close();
  }

  return ingestKnowledgeText({
    driver: params.driver,
    apiKey: params.apiKey,
    embeddingModel: params.embeddingModel,
    text: params.text,
    sourceId: params.sourceId,
    maxChunkChars: params.maxChunkChars,
  });
}
