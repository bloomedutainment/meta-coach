import "dotenv/config";

import { mkdir, readdir, readFile } from "node:fs/promises";
import path from "node:path";

import express from "express";
import type { Driver } from "neo4j-driver";
import ViteExpress from "vite-express";

import { getMetaCoachReply, type ChatTurn } from "./metaCoach.js";
import { createNeo4jDriverFromEnv } from "./neo4j/driver.js";
import { ensureKnowledgeSchema } from "./neo4j/schema.js";
import { extractTextFromPdfBuffer } from "./pdfText.js";
import {
  ingestKnowledgeText,
  replaceKnowledgeSource,
  retrieveRagContext,
  type RagCitation,
} from "./rag.js";

const app = express();
app.use(express.json({ limit: "512kb" }));

let neo4jDriver: Driver | null = null;
let neo4jRagReady = false;

function pdfLibraryDir(): string {
  return path.resolve(process.cwd(), process.env.PDF_LIBRARY_DIR?.trim() || "data/pdfs");
}

type FileIngestResult =
  | { filename: string; ok: true; chunkCount: number }
  | { filename: string; ok: false; error: string };

function isPdf(file: string): boolean {
  return file.toLowerCase().endsWith(".pdf");
}

async function syncPdfLibrary(): Promise<{
  filesProcessed: number;
  succeeded: number;
  results: FileIngestResult[];
}> {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey?.trim()) {
    throw new Error("Missing GEMINI_API_KEY.");
  }
  if (!neo4jRagReady || !neo4jDriver) {
    throw new Error(
      "Neo4j RAG is not available. Configure the database in .env and restart the server.",
    );
  }

  const dir = pdfLibraryDir();
  await mkdir(dir, { recursive: true });
  const entries = await readdir(dir, { withFileTypes: true });
  const pdfFiles = entries
    .filter((e) => e.isFile() && isPdf(e.name))
    .map((e) => e.name)
    .sort();

  const embeddingModel = process.env.GEMINI_EMBEDDING_MODEL?.trim();
  const results: FileIngestResult[] = [];
  for (const filename of pdfFiles) {
    const full = path.join(dir, filename);
    const sourceSlug = (filename.replace(/\.[^/.]+$/, "") || filename).replace(/[\\/]/g, "_");
    try {
      const buffer = await readFile(full);
      const text = await extractTextFromPdfBuffer(buffer);
      if (!text) {
        results.push({
          filename,
          ok: false,
          error: "No extractable text (scanned PDFs need OCR).",
        });
        continue;
      }
      const { chunkCount } = await replaceKnowledgeSource({
        driver: neo4jDriver,
        apiKey,
        embeddingModel,
        text,
        sourceId: `pdf:${sourceSlug}`,
      });
      results.push({ filename, ok: true, chunkCount });
    } catch (e) {
      results.push({
        filename,
        ok: false,
        error: e instanceof Error ? e.message : "Failed to ingest this PDF.",
      });
    }
  }
  return {
    filesProcessed: results.length,
    succeeded: results.filter((r) => r.ok).length,
    results,
  };
}

app.get("/hello", (_, res) => {
  res.send("Hello Vite + React + TypeScript!");
});

app.get("/api/ready", (_req, res) => {
  const gemini = process.env.GEMINI_API_KEY?.trim() ? "configured" : "missing";
  const neo4jEnvPresent = Boolean(
    process.env.NEO4J_URI?.trim() &&
      process.env.NEO4J_USER?.trim() &&
      process.env.NEO4J_PASSWORD !== undefined &&
      process.env.NEO4J_PASSWORD !== "",
  );
  res.json({
    geminiApiKey: gemini,
    neo4jRagReady,
    neo4jEnvPresent,
    canChat: gemini === "configured",
    canIngestPdfs: gemini === "configured" && neo4jRagReady,
    pdfLibraryDir: pdfLibraryDir(),
  });
});

function isChatTurn(x: unknown): x is ChatTurn {
  if (!x || typeof x !== "object") return false;
  const o = x as Record<string, unknown>;
  return (
    (o.role === "user" || o.role === "model") &&
    typeof o.text === "string"
  );
}

function isIngestBody(
  x: unknown,
): x is { text: string; sourceId?: string } {
  if (!x || typeof x !== "object") return false;
  const o = x as Record<string, unknown>;
  if (typeof o.text !== "string" || !o.text.trim()) return false;
  if (o.sourceId !== undefined && typeof o.sourceId !== "string") {
    return false;
  }
  return true;
}

app.post("/api/chat", async (req, res) => {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey?.trim()) {
    res.status(503).json({
      error:
        "Missing GEMINI_API_KEY. Add it to a .env file in the project root or set the environment variable.",
    });
    return;
  }

  const { history } = req.body as { history?: unknown };
  if (!Array.isArray(history) || history.length === 0) {
    res.status(400).json({ error: "Send a non-empty history array." });
    return;
  }
  if (history.length > 40) {
    res.status(400).json({ error: "Too many turns; start a new thread." });
    return;
  }
  if (!history.every(isChatTurn)) {
    res.status(400).json({
      error: 'Each turn needs { role: "user" | "model", text: string }.',
    });
    return;
  }
  const last = history[history.length - 1];
  if (last.role !== "user") {
    res.status(400).json({ error: "The last turn must be from the user." });
    return;
  }
  for (const turn of history) {
    if (turn.text.length > 12_000) {
      res.status(400).json({ error: "A message is too long." });
      return;
    }
  }

  const modelName =
    process.env.GEMINI_MODEL?.trim() || "gemini-2.0-flash";
  const embeddingModel = process.env.GEMINI_EMBEDDING_MODEL?.trim();
  const ragTopK = Math.min(
    20,
    Math.max(1, Number(process.env.RAG_TOP_K) || 5),
  );

  let ragContext: string | undefined;
  let citations: RagCitation[] = [];
  if (neo4jRagReady && neo4jDriver) {
    try {
      const retrieval = await retrieveRagContext({
        driver: neo4jDriver,
        apiKey,
        embeddingModel,
        query: last.text,
        topK: ragTopK,
      });
      if (retrieval.context.trim()) {
        ragContext = retrieval.context;
        citations = retrieval.citations;
      }
    } catch (e) {
      console.warn("[meta-coach] RAG retrieval skipped:", e);
    }
  }

  try {
    const reply = await getMetaCoachReply({
      apiKey,
      modelName,
      history,
      ragContext,
    });
    res.json({
      reply,
      rag: {
        used: Boolean(ragContext?.trim()),
        citations,
      },
    });
  } catch (err) {
    console.error(err);
    const message =
      err instanceof Error ? err.message : "Gemini request failed.";
    res.status(500).json({ error: message });
  }
});

app.post("/api/ingest", async (req, res) => {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey?.trim()) {
    res.status(503).json({ error: "Missing GEMINI_API_KEY." });
    return;
  }
  if (!neo4jRagReady || !neo4jDriver) {
    res.status(503).json({
      error:
        "Neo4j RAG is not available. Set NEO4J_URI, NEO4J_USER, NEO4J_PASSWORD and ensure the DB supports vector indexes (Neo4j 5.13+).",
    });
    return;
  }

  if (!isIngestBody(req.body)) {
    res.status(400).json({
      error: 'Body must be JSON: { "text": string, "sourceId"?: string }.',
    });
    return;
  }

  const { text, sourceId } = req.body;
  const embeddingModel = process.env.GEMINI_EMBEDDING_MODEL?.trim();

  try {
    const { chunkCount } = await ingestKnowledgeText({
      driver: neo4jDriver,
      apiKey,
      embeddingModel,
      text,
      sourceId,
    });
    res.json({ ok: true, chunkCount });
  } catch (err) {
    console.error(err);
    const message =
      err instanceof Error ? err.message : "Ingest failed.";
    res.status(500).json({ error: message });
  }
});

app.post("/api/ingest/library", async (_req, res) => {
  try {
    const data = await syncPdfLibrary();
    res.json({
      ok: data.succeeded === data.filesProcessed,
      ...data,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Library sync failed.";
    res.status(500).json({ error: message });
  }
});

async function main() {
  await mkdir(pdfLibraryDir(), { recursive: true });

  neo4jDriver = createNeo4jDriverFromEnv();
  if (neo4jDriver) {
    try {
      await neo4jDriver.verifyConnectivity();
      await ensureKnowledgeSchema(neo4jDriver);
      neo4jRagReady = true;
      console.log("[meta-coach] Neo4j RAG ready (vector index + constraints).");
    } catch (e) {
      console.error("[meta-coach] Neo4j setup failed; RAG and ingest disabled.", e);
      await neo4jDriver.close().catch(() => {});
      neo4jDriver = null;
    }
  } else {
    console.log(
      "[meta-coach] Neo4j not configured; chat runs without retrieval.",
    );
  }

  if (neo4jRagReady) {
    try {
      const data = await syncPdfLibrary();
      console.log(
        `[meta-coach] Auto-synced PDF library: ${data.succeeded}/${data.filesProcessed} file(s).`,
      );
    } catch (e) {
      console.error("[meta-coach] Automatic PDF library sync failed.", e);
    }
  }

  ViteExpress.listen(app, 3001, () =>
    console.log("Server is listening on port 3001..."),
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
