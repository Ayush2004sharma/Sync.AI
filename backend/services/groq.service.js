// services/groq.service.js — Groq Cloud (OpenAI-compatible, gsk_ keys)
import OpenAI from "openai";
import removeMarkdown from "remove-markdown";
import Project from "../models/project.model.js";

const PRIMARY_MODEL = process.env.GROQ_MODEL || "openai/gpt-oss-120b";
const FALLBACK_MODEL = process.env.GROQ_FALLBACK_MODEL || "openai/gpt-oss-20b";
const CODE_MODEL = process.env.GROQ_CODE_MODEL || PRIMARY_MODEL;

function getClient() {
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) {
    throw new Error("GROQ_API_KEY is required when AI_PROVIDER=groq");
  }

  return new OpenAI({
    apiKey,
    baseURL: process.env.GROQ_BASE_URL || "https://api.groq.com/openai/v1",
  });
}

function getModelCandidates(preferredModel) {
  return [...new Set([preferredModel, PRIMARY_MODEL, FALLBACK_MODEL].filter(Boolean))];
}

function isTransientError(err) {
  const status = err?.status ?? err?.statusCode ?? err?.response?.status;
  return status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

async function callWithRetry(fn, retries = 2) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (isTransientError(err) && attempt < retries) {
        await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** attempt));
        continue;
      }
      throw err;
    }
  }
}

async function chatWithFallback({ messages, preferredModel = PRIMARY_MODEL, temperature, maxTokens, jsonMode }) {
  const client = getClient();
  let lastError;

  for (const model of getModelCandidates(preferredModel)) {
    try {
      const completion = await callWithRetry(() =>
        client.chat.completions.create({
          model,
          messages,
          temperature,
          // gpt-oss models spend tokens on `reasoning` first — keep a floor
          max_tokens: Math.max(maxTokens ?? 1024, 256),
          ...(jsonMode ? { response_format: { type: "json_object" } } : {}),
        })
      );

      const msg = completion.choices?.[0]?.message;
      const content = (msg?.content || "").trim();
      if (content) return content;
      // Fallback if the model only filled reasoning (rare with enough max_tokens)
      return (msg?.reasoning || "").trim();
    } catch (err) {
      lastError = err;
      console.warn(`Groq model ${model} failed:`, err?.message || err);
    }
  }

  throw lastError;
}

function toOpenAIHistory(history = []) {
  return history
    .map((msg) => {
      const role = msg.role === "model" || msg.role === "assistant" ? "assistant" : "user";
      const content =
        typeof msg.content === "string"
          ? msg.content
          : Array.isArray(msg.parts)
            ? msg.parts.map((p) => p?.text || "").join("")
            : "";
      if (!content) return null;
      return { role, content };
    })
    .filter(Boolean);
}

export const generateGroqResponse = async (message) => {
  if (!message) throw new Error("Prompt is required");

  const instruction = `You are an AI Assistant experienced in React Development.
GUIDELINES:
- Tell the user what you are building
- Keep the response under 15 lines
- Skip code examples and commentary`;

  const text = await chatWithFallback({
    messages: [
      { role: "system", content: instruction },
      { role: "user", content: message },
    ],
    temperature: 0.7,
  });

  return text.trim();
};

export const generateProjectName = async (message) => {
  const prompt = `Provide exactly one concise project name based on this message. Return only the name without quotes, punctuation, or any extra text.
Message:
"${message}"
Project name:`;

  let baseName = "Untitled Project";

  try {
    const rawText = await chatWithFallback({
      messages: [{ role: "user", content: prompt }],
      temperature: 0.75,
      maxTokens: 256,
    });

    const cleaned = removeMarkdown(rawText || "")
      .replace(/^["']+|["']+$/g, "")
      .replace(/[:.!,]+$/g, "")
      .trim();

    if (cleaned) {
      baseName = cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
    }
  } catch (err) {
    console.warn("Falling back to default project name:", err?.message || err);
    const fallback = (message || "").replace(/\s+/g, " ").trim().slice(0, 30);
    if (fallback) {
      baseName = fallback.charAt(0).toUpperCase() + fallback.slice(1);
    }
  }

  let finalName = baseName;
  let count = 1;

  while (await Project.findOne({ name: finalName })) {
    finalName = `${baseName} (${count})`;
    count++;
  }

  return finalName;
};

function extractJsonBlock(text) {
  const fencedMatch = text.match(/```(?:json)?\s*(\{[\s\S]*?\})\s*```/i);
  if (fencedMatch?.[1]) return fencedMatch[1];

  const firstBrace = text.indexOf("{");
  const lastBrace = text.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    return text.slice(firstBrace, lastBrace + 1);
  }

  return null;
}

export const generateProjectCodeStructure = async (message, history = []) => {
  const messages = [
    {
      role: "system",
      content:
        "You generate complete React projects. Respond with valid JSON only that includes a top-level `files` object mapping paths to file contents or `{ code: string }` objects.",
    },
    ...toOpenAIHistory(history),
  ];

  const last = messages[messages.length - 1];
  if (!last || last.role !== "user" || last.content !== message) {
    messages.push({ role: "user", content: message });
  }

  const text = await chatWithFallback({
    messages,
    preferredModel: CODE_MODEL,
    temperature: 0.4,
    maxTokens: 16384,
    jsonMode: true,
  });

  const rawJson = extractJsonBlock(text) || text;
  if (!rawJson) {
    console.error("No JSON block found in Groq response:\n", text);
    throw new Error("No valid JSON found in Groq response");
  }

  try {
    const cleanJson = rawJson
      .replace(/\u0000/g, "")
      .replace(/[“”]/g, '"')
      .replace(/,\s*([}\]])/g, "$1")
      .trim();

    const parsed = JSON.parse(cleanJson);

    if (!parsed || typeof parsed !== "object" || !parsed.files || typeof parsed.files !== "object") {
      throw new Error("Invalid Groq response: missing 'files' object.");
    }

    return parsed.files;
  } catch (err) {
    console.error("Failed to parse JSON:\n", rawJson);
    throw new Error("Groq response JSON is invalid");
  }
};
