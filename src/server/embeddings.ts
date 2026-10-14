import {
  GoogleGenerativeAI,
  type TaskType,
} from "@google/generative-ai";

/** Default matches Neo4j vector index (768 dims). `text-embedding-004` is deprecated on v1beta — use this. */
const DEFAULT_EMBEDDING_MODEL = "gemini-embedding-001";

export async function embedText(params: {
  apiKey: string;
  model?: string;
  text: string;
  taskType?: TaskType;
}): Promise<number[]> {
  const modelName = params.model?.trim() || DEFAULT_EMBEDDING_MODEL;
  const genAI = new GoogleGenerativeAI(params.apiKey);
  const apiVersion = process.env.GEMINI_API_VERSION?.trim() || "v1";
  const model = genAI.getGenerativeModel(
    { model: modelName },
    { apiVersion },
  );
  const use768 =
    modelName === DEFAULT_EMBEDDING_MODEL ||
    modelName.startsWith("gemini-embedding");
  const res = await model.embedContent({
    content: { parts: [{ text: params.text }] },
    ...(params.taskType !== undefined ? { taskType: params.taskType } : {}),
    ...(use768 ? { outputDimensionality: 768 } : {}),
  } as Parameters<typeof model.embedContent>[0]);
  return Array.from(res.embedding.values);
}
