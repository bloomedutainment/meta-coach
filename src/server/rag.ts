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

const DEFAULT_CHUNK_SIZE = 1000;
const DEFAULT_CHUNK_OVERLAP = 250;

class RecursiveCharacterTextSplitter {
  constructor(
    private readonly chunkSize = DEFAULT_CHUNK_SIZE,
    private readonly chunkOverlap = DEFAULT_CHUNK_OVERLAP,
  ) {
    if (chunkOverlap >= chunkSize) {
      throw new Error("Chunk overlap must be smaller than chunk size.");
    }
  }

  splitText(text: string): string[] {
    const normalized = text.trim();
    if (!normalized) return [];
    return this.splitRecursively(normalized, 0);
  }

  private splitRecursively(value: string, separatorIndex: number): string[] {
    if (value.length <= this.chunkSize) return [value];
    const separators = ["\n\n", "\n", ". ", " ", ""];
    const separator = separators[separatorIndex]!;
    if (!separator) {
      return Array.from(
        { length: Math.ceil(value.length / this.chunkSize) },
        (_, index) => value.slice(index * this.chunkSize, (index + 1) * this.chunkSize),
      );
    }

    const pieces = value.split(separator).filter(Boolean);
    if (pieces.length <= 1) {
      return this.splitRecursively(value, separatorIndex + 1);
    }

    const baseChunks: string[] = [];
    let current = "";
    for (const piece of pieces) {
      const candidate = current ? `${current}${separator}${piece}` : piece;
      if (candidate.length <= this.chunkSize) {
        current = candidate;
        continue;
      }
      if (current) baseChunks.push(current);
      current = piece.length <= this.chunkSize
        ? piece
        : this.splitRecursively(piece, separatorIndex + 1).join(separator);
    }
    if (current) baseChunks.push(current);

    const chunks: string[] = [];
    let merged = "";
    for (const baseChunk of baseChunks.flatMap((chunk) =>
      chunk.length <= this.chunkSize
        ? [chunk]
        : this.splitRecursively(chunk, separatorIndex + 1),
    )) {
      const candidate = merged ? `${merged}\n${baseChunk}` : baseChunk;
      if (merged && candidate.length > this.chunkSize) {
        chunks.push(merged);
        merged = `${merged.slice(-this.chunkOverlap)}\n${baseChunk}`;
      } else {
        merged = candidate;
      }
    }
    if (merged) chunks.push(merged);
    return chunks;
  }
}

function splitKnowledgeText(text: string): string[] {
  return new RecursiveCharacterTextSplitter().splitText(text);
}

/*
 * Keep this validation close to the splitter so custom callers cannot create
 * chunks with an overlap that would prevent forward progress.
 */
function validateChunkSettings(chunkSize: number, chunkOverlap: number): void {
  if (chunkOverlap >= chunkSize) {
    throw new Error("Chunk overlap must be smaller than chunk size.");
  }
}

function keywordTokens(query: string): string[] {
  return [...new Set(
    query.toLowerCase().match(/[a-z0-9][a-z0-9_-]{1,}/g) ?? [],
  )];
}

function expandWfo(query: string): string {
  return query.replace(
    /\bWFO\b(?!\s*\(Well-Formed Outcome\))/gi,
    "WFO (Well-Formed Outcome)",
  );
}

export async function retrieveRagContext(params: {
  driver: Driver;
  apiKey: string;
  embeddingModel?: string;
  query: string;
  topK?: number;
  sourceId?: string;
}): Promise<{
  context: string;
  chunks: string[];
  citations: RagCitation[];
  totalDocuments: number;
}> {
  const topK = params.topK ?? 5;
  const q = expandWfo(params.query.trim());
  if (!q) return { context: "", chunks: [], citations: [], totalDocuments: 0 };
  const keywords = keywordTokens(q);

  const vector = await embedText({
    apiKey: params.apiKey,
    model: params.embeddingModel,
    text: q,
    taskType: TaskType.RETRIEVAL_QUERY,
  });

  const session = params.driver.session({ database: getNeo4jDatabase() });
  try {
    const metadataFilter = params.sourceId ? "AND c.sourceId = $sourceId" : "";
    const searchParams = {
      topK: neo4j.int(topK * 2),
      vector,
      keywords,
      ...(params.sourceId ? { sourceId: params.sourceId } : {}),
    };
    const runSearch = async (filter: string) => {
      const vectorResult = await session.run(
        `
        CALL db.index.vector.queryNodes('${VECTOR_INDEX}', $topK, $vector)
        YIELD node AS c, score
        WHERE true ${filter}
        RETURN c.text AS text, c.sourceId AS sourceId, score AS score
        `,
        searchParams,
      );
      const keywordResult = keywords.length === 0
        ? { records: [] }
        : await session.run(
          `
          MATCH (c:KnowledgeChunk)
          WHERE any(keyword IN $keywords WHERE toLower(c.text) CONTAINS keyword)
            ${filter}
          WITH c,
               reduce(matches = 0, keyword IN $keywords |
                 matches + CASE WHEN toLower(c.text) CONTAINS keyword THEN 1 ELSE 0 END
               ) AS keywordScore
          RETURN c.text AS text, c.sourceId AS sourceId, keywordScore AS score
          ORDER BY keywordScore DESC
          LIMIT $topK
          `,
          searchParams,
        );
      return [...vectorResult.records, ...keywordResult.records];
    };

    let records = await runSearch(metadataFilter);
    if (records.length === 0 && metadataFilter) {
      records = await runSearch("");
    }
    const totalDocumentsResult = await session.run(
      "MATCH (c:KnowledgeChunk) RETURN count(c) AS count",
    );
    const totalDocuments = Number(totalDocumentsResult.records[0]?.get("count") ?? 0);

    const candidates = new Map<string, { sourceId: string; score: number }>();
    for (const row of records) {
      const text = row.get("text");
      if (typeof text !== "string" || !text.trim()) continue;
      const sourceId = row.get("sourceId");
      const scoreRaw = row.get("score");
      const key = text.trim();
      const score = typeof scoreRaw === "number" ? scoreRaw : Number(scoreRaw) || 0;
      const existing = candidates.get(key);
      candidates.set(key, {
        sourceId: typeof sourceId === "string" && sourceId.trim() ? sourceId.trim() : "unknown-source",
        score: (existing?.score ?? 0) + score,
      });
    }

    const selected = [...candidates.entries()]
      .sort((a, b) => b[1].score - a[1].score)
      .slice(0, topK);
    const parts: string[] = [];
    const citations: RagCitation[] = [];
    for (const [text, candidate] of selected) {
      parts.push(text);
      citations.push({
        sourceId: candidate.sourceId,
        excerpt: text.slice(0, 280),
        score: candidate.score,
      });
    }
    return {
      context: parts.join("\n\n---\n\n"),
      chunks: parts,
      citations,
      totalDocuments,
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
  const maxChunk = params.maxChunkChars ?? DEFAULT_CHUNK_SIZE;
  validateChunkSettings(maxChunk, DEFAULT_CHUNK_OVERLAP);
  const pieces = params.maxChunkChars
    ? new RecursiveCharacterTextSplitter(maxChunk, DEFAULT_CHUNK_OVERLAP).splitText(params.text)
    : splitKnowledgeText(params.text);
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
