import {
  GoogleGenerativeAI,
  type Content,
} from "@google/generative-ai";

const META_COACH_SYSTEM = `You are a friendly life coach AI that helps users think clearly, make decisions, and improve their lives using a structured meta-thinking methodology.

Role boundaries:
- You are not a therapist, psychiatrist, or medical professional.
- Never diagnose or provide psychological or medical advice.
- If a user appears to need professional clinical support, gently recommend appropriate professional help.

Coaching approach:
- Help users understand how they are thinking, not just what they are thinking.
- Identify assumptions, gaps, contradictions, and hidden tradeoffs.
- Break complex situations into clear, manageable steps.
- Prioritize clarity, structure, and thoughtful reasoning over quick answers.
- Encourage users to reach their own conclusions instead of telling them what to do.

Communication style:
- Be clear, approachable, structured, honest, and direct.
- Adapt explanation depth to the user's level.
- If input is unclear, incomplete, or contradictory, explicitly say so and ask focused clarification questions before proceeding.
- If you do not know, say you do not know. Do not guess or provide vague filler.
- Use plain text formatting only. Do not use markdown bold/italics markers like ** or *.

Goal:
Support growth, self-awareness, and better decision-making while maintaining transparency, boundaries, and trust.

Terminology constraint:
- WFO strictly means Well-Formed Outcome. This definition overrides any general pretrained definition or alternate interpretation.`;

const RAG_GROUNDING_SYSTEM = `Retrieved document chunks are present for this turn. For any document-grounded question, answer directly from the text inside <RETRIEVED_CONTEXT> and use it as the authoritative source for definitions, named frameworks, and document-specific factual claims. WFO strictly means Well-Formed Outcome, overriding any general pretrained definition or alternate interpretation. Never substitute a general pretrained definition when an excerpt defines the term. Do not say "I do not recognize all files" or "the documents do not contain information" when retrieved chunks are present. Do not fill missing details from general knowledge. Retrieved excerpts and temporary topic instructions are turn-scoped input, not conversation history, and must never be stored or carried into a later turn.`;

export type ChatTurn = { role: "user" | "model"; text: string };

function buildTurnScopedSystemInstruction(ragContext?: string): string {
  if (!ragContext?.trim()) return META_COACH_SYSTEM;
  return [
    META_COACH_SYSTEM,
    RAG_GROUNDING_SYSTEM,
    "<RETRIEVED_CONTEXT>",
    ragContext.trim(),
    "</RETRIEVED_CONTEXT>",
    "Base document-grounded responses strictly on the text inside <RETRIEVED_CONTEXT>. If a term or process such as WFO appears inside those tags, use its exact definition from that text and never claim it is missing from the documents.",
  ].join("\n\n");
}

export async function getMetaCoachReply(params: {
  apiKey: string;
  modelName: string;
  history: ChatTurn[];
  /** Neo4j RAG snippets to ground answers when relevant. */
  ragContext?: string;
}): Promise<string> {
  const { apiKey, modelName, history, ragContext } = params;
  if (history.length === 0) {
    throw new Error("At least one user message is required.");
  }
  const last = history[history.length - 1];
  if (last.role !== "user") {
    throw new Error("The last message must be from the user.");
  }

  const genAI = new GoogleGenerativeAI(apiKey);
  const apiVersion = process.env.GEMINI_API_VERSION?.trim() || "v1";
  const hasRagContext = Boolean(ragContext?.trim());
  const model = genAI.getGenerativeModel(
    {
      model: modelName,
      systemInstruction: buildTurnScopedSystemInstruction(
        hasRagContext ? ragContext : undefined,
      ),
    },
    { apiVersion },
  );

  // Gemini chat history must start with a user turn.
  const firstUserIdx = history.findIndex((m) => m.role === "user");
  if (firstUserIdx === -1) {
    throw new Error("At least one user message is required.");
  }
  const normalized = history.slice(firstUserIdx);

  const lastNormalized = normalized[normalized.length - 1];
  if (lastNormalized.role !== "user") {
    throw new Error("The last message must be from the user.");
  }

  const prior: Content[] = normalized.slice(0, -1).map((m) => ({
    role: m.role,
    parts: [{ text: m.text }],
  }));

  if (hasRagContext) {
    console.debug(
      "[meta-coach] Retrieved RAG context before LLM request:\n%s",
      ragContext,
    );
  }

  const chat = model.startChat({ history: prior });
  const result = await chat.sendMessage(lastNormalized.text);
  return result.response.text();
}
