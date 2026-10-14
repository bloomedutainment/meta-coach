import "dotenv/config";

import { mkdir, readdir, readFile } from "node:fs/promises";
import path from "node:path";

import express from "express";
import type { Driver } from "neo4j-driver";
import ViteExpress from "vite-express";

import { getMetaCoachReply, type ChatTurn } from "./metaCoach.js";
import { createNeo4jDriverFromEnv } from "./neo4j/driver.js";
import {
  ensureChatSchema,
  ensureKnowledgeSchema,
  ensureUserSchema,
} from "./neo4j/schema.js";
import { extractTextFromPdfBuffer } from "./pdfText.js";
import {
  ingestKnowledgeText,
  replaceKnowledgeSource,
  retrieveRagContext,
  type RagCitation,
} from "./rag.js";
import {
  ChatNotFoundError,
  deleteAllChatsForUser,
  deleteChatForUser,
  isStoredChat,
  listChatsForUser,
  upsertChatForUser,
} from "./chats.js";
import {
  clearSessionToken,
  createUser,
  deleteUser,
  getUserById,
  getUserBySessionToken,
  listUsers,
  loginUser,
  InvalidCredentialsError,
  UserConflictError,
  UserNotFoundError,
  type UserPublic,
} from "./users.js";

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
    canManageUsers: neo4jRagReady,
    pdfLibraryDir: pdfLibraryDir(),
  });
});

app.get("/api/models", async (_req, res) => {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    res.status(503).json({ error: "Missing GEMINI_API_KEY." });
    return;
  }

  try {
    const response = await fetch("https://generativelanguage.googleapis.com/v1/models", {
      headers: { "x-goog-api-key": apiKey },
    });
    const payload = await response.json();

    if (!response.ok) {
      res.status(response.status).json({
        error:
          payload.error?.message ||
          `Failed to list Gemini models. HTTP ${response.status}`,
        details: payload,
      });
      return;
    }

    res.json(payload);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Failed to list Gemini models.";
    res.status(500).json({ error: message });
  }
});

function isCreateUserBody(
  x: unknown,
): x is { email: string; name: string; password: string } {
  if (!x || typeof x !== "object") return false;
  const o = x as Record<string, unknown>;
  return (
    typeof o.email === "string" &&
    typeof o.name === "string" &&
    typeof o.password === "string"
  );
}

function isLoginBody(
  x: unknown,
): x is { email: string; password: string } {
  if (!x || typeof x !== "object") return false;
  const o = x as Record<string, unknown>;
  return typeof o.email === "string" && typeof o.password === "string";
}

function bearerToken(req: { headers: { authorization?: string } }): string | null {
  const header = req.headers.authorization?.trim();
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header);
  return match?.[1]?.trim() || null;
}

async function requireAuthUser(
  req: { headers: { authorization?: string } },
  res: express.Response,
): Promise<UserPublic | null> {
  if (!neo4jRagReady || !neo4jDriver) {
    res.status(503).json({
      error:
        "Neo4j is not available. Set NEO4J_URI, NEO4J_USER, NEO4J_PASSWORD and restart the server.",
    });
    return null;
  }
  const token = bearerToken(req);
  if (!token) {
    res.status(401).json({
      error: "Missing Authorization Bearer session token. Sign in again.",
    });
    return null;
  }
  const user = await getUserBySessionToken(neo4jDriver, token);
  if (!user) {
    res.status(401).json({ error: "Invalid or expired session. Sign in again." });
    return null;
  }
  return user;
}

app.post("/api/auth/login", async (req, res) => {
  if (!neo4jRagReady || !neo4jDriver) {
    res.status(503).json({
      error:
        "Neo4j is not available. Set NEO4J_URI, NEO4J_USER, NEO4J_PASSWORD and restart the server.",
    });
    return;
  }
  if (!isLoginBody(req.body)) {
    res.status(400).json({
      error: 'Body must be JSON: { "email": string, "password": string }.',
    });
    return;
  }

  try {
    const user = await loginUser({
      driver: neo4jDriver,
      email: req.body.email,
      password: req.body.password,
    });
    res.json({ user });
  } catch (err) {
    if (err instanceof InvalidCredentialsError) {
      res.status(401).json({ error: err.message });
      return;
    }
    console.error(err);
    const message = err instanceof Error ? err.message : "Login failed.";
    res.status(500).json({ error: message });
  }
});

app.post("/api/auth/register", async (req, res) => {
  if (!neo4jRagReady || !neo4jDriver) {
    res.status(503).json({
      error:
        "Neo4j is not available. Set NEO4J_URI, NEO4J_USER, NEO4J_PASSWORD and restart the server.",
    });
    return;
  }
  if (!isCreateUserBody(req.body)) {
    res.status(400).json({
      error:
        'Body must be JSON: { "email": string, "name": string, "password": string }.',
    });
    return;
  }

  try {
    const user = await createUser({
      driver: neo4jDriver,
      email: req.body.email,
      name: req.body.name,
      password: req.body.password,
    });
    res.status(201).json({ user });
  } catch (err) {
    if (err instanceof UserConflictError) {
      res.status(409).json({ error: err.message });
      return;
    }
    const message =
      err instanceof Error ? err.message : "Failed to create account.";
    if (/email|name|password/i.test(message)) {
      res.status(400).json({ error: message });
      return;
    }
    console.error(err);
    res.status(500).json({ error: message });
  }
});

app.post("/api/auth/logout", async (req, res) => {
  if (!neo4jRagReady || !neo4jDriver) {
    res.status(204).send();
    return;
  }
  const token = bearerToken(req);
  if (token) {
    try {
      await clearSessionToken(neo4jDriver, token);
    } catch (err) {
      console.warn("[meta-coach] logout session clear failed:", err);
    }
  }
  res.status(204).send();
});

app.get("/api/chats", async (req, res) => {
  const user = await requireAuthUser(req, res);
  if (!user || !neo4jDriver) return;
  try {
    const chats = await listChatsForUser(neo4jDriver, user.id);
    res.json({ chats });
  } catch (err) {
    console.error(err);
    const message = err instanceof Error ? err.message : "Failed to list chats.";
    res.status(500).json({ error: message });
  }
});

app.put("/api/chats/:chatId", async (req, res) => {
  const user = await requireAuthUser(req, res);
  if (!user || !neo4jDriver) return;

  const body = req.body as { chat?: unknown };
  if (!isStoredChat(body.chat) || body.chat.id !== req.params.chatId) {
    res.status(400).json({
      error:
        'Body must be JSON: { "chat": { id, title, updatedAt, messages } } with id matching the URL.',
    });
    return;
  }

  try {
    const chat = await upsertChatForUser({
      driver: neo4jDriver,
      userId: user.id,
      chat: body.chat,
    });
    res.json({ chat });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Failed to save chat.";
    if (message === "User not found.") {
      res.status(404).json({ error: message });
      return;
    }
    console.error(err);
    res.status(500).json({ error: message });
  }
});

app.delete("/api/chats/:chatId", async (req, res) => {
  const user = await requireAuthUser(req, res);
  if (!user || !neo4jDriver) return;
  try {
    await deleteChatForUser({
      driver: neo4jDriver,
      userId: user.id,
      chatId: req.params.chatId,
    });
    res.status(204).send();
  } catch (err) {
    if (err instanceof ChatNotFoundError) {
      res.status(404).json({ error: err.message });
      return;
    }
    console.error(err);
    const message =
      err instanceof Error ? err.message : "Failed to delete chat.";
    res.status(500).json({ error: message });
  }
});

app.delete("/api/chats", async (req, res) => {
  const user = await requireAuthUser(req, res);
  if (!user || !neo4jDriver) return;
  try {
    await deleteAllChatsForUser(neo4jDriver, user.id);
    res.status(204).send();
  } catch (err) {
    console.error(err);
    const message =
      err instanceof Error ? err.message : "Failed to clear chats.";
    res.status(500).json({ error: message });
  }
});

app.post("/api/users", async (req, res) => {
  if (!neo4jRagReady || !neo4jDriver) {
    res.status(503).json({
      error:
        "Neo4j is not available. Set NEO4J_URI, NEO4J_USER, NEO4J_PASSWORD and restart the server.",
    });
    return;
  }
  if (!isCreateUserBody(req.body)) {
    res.status(400).json({
      error:
        'Body must be JSON: { "email": string, "name": string, "password": string }.',
    });
    return;
  }

  try {
    const user = await createUser({
      driver: neo4jDriver,
      email: req.body.email,
      name: req.body.name,
      password: req.body.password,
    });
    res.status(201).json({ user });
  } catch (err) {
    if (err instanceof UserConflictError) {
      res.status(409).json({ error: err.message });
      return;
    }
    const message = err instanceof Error ? err.message : "Failed to create user.";
    if (/email|name|password/i.test(message)) {
      res.status(400).json({ error: message });
      return;
    }
    console.error(err);
    res.status(500).json({ error: message });
  }
});

app.get("/api/users", async (_req, res) => {
  if (!neo4jRagReady || !neo4jDriver) {
    res.status(503).json({
      error:
        "Neo4j is not available. Set NEO4J_URI, NEO4J_USER, NEO4J_PASSWORD and restart the server.",
    });
    return;
  }
  try {
    const users = await listUsers(neo4jDriver);
    res.json({ users });
  } catch (err) {
    console.error(err);
    const message = err instanceof Error ? err.message : "Failed to list users.";
    res.status(500).json({ error: message });
  }
});

app.get("/api/users/:id", async (req, res) => {
  if (!neo4jRagReady || !neo4jDriver) {
    res.status(503).json({
      error:
        "Neo4j is not available. Set NEO4J_URI, NEO4J_USER, NEO4J_PASSWORD and restart the server.",
    });
    return;
  }
  try {
    const user = await getUserById(neo4jDriver, req.params.id);
    if (!user) {
      res.status(404).json({ error: "User not found." });
      return;
    }
    res.json({ user });
  } catch (err) {
    console.error(err);
    const message = err instanceof Error ? err.message : "Failed to get user.";
    res.status(500).json({ error: message });
  }
});

app.delete("/api/users/:id", async (req, res) => {
  if (!neo4jRagReady || !neo4jDriver) {
    res.status(503).json({
      error:
        "Neo4j is not available. Set NEO4J_URI, NEO4J_USER, NEO4J_PASSWORD and restart the server.",
    });
    return;
  }
  try {
    await deleteUser(neo4jDriver, req.params.id);
    res.status(204).send();
  } catch (err) {
    if (err instanceof UserNotFoundError) {
      res.status(404).json({ error: err.message });
      return;
    }
    console.error(err);
    const message =
      err instanceof Error ? err.message : "Failed to delete user.";
    res.status(500).json({ error: message });
  }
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
    process.env.GEMINI_MODEL?.trim() || "gemini-3.1-flash-lite";
  const embeddingModel = process.env.GEMINI_EMBEDDING_MODEL?.trim();
  const ragTopK = 5;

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
      console.log("Total documents found in DB:", retrieval.totalDocuments);
      console.log("Query sent to Vector DB:", last.text);
      console.log("Retrieved chunk count:", retrieval.chunks.length);
      if (retrieval.context.trim()) {
        ragContext = retrieval.context;
        citations = retrieval.citations;
        console.log(
          "[meta-coach] Retrieved context chunks before Gemini request:",
          retrieval.chunks,
        );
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
      await ensureUserSchema(neo4jDriver);
      await ensureChatSchema(neo4jDriver);
      neo4jRagReady = true;
      console.log(
        "[meta-coach] Neo4j ready (RAG + User + Chat constraints).",
      );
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
