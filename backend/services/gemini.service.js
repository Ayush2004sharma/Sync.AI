// services/gemini.service.js
import removeMarkdown from "remove-markdown";
import { GoogleGenerativeAI } from "@google/generative-ai";
import Project from "../models/project.model.js";

const PRIMARY_MODEL = process.env.GEMINI_MODEL || "gemini-2.0-flash";
const FALLBACK_MODEL = process.env.GEMINI_FALLBACK_MODEL || "gemini-1.5-flash";
const CODE_MODEL = process.env.GEMINI_CODE_MODEL || PRIMARY_MODEL;

function getGenAI() {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY is required when AI_PROVIDER=gemini");
  }
  return new GoogleGenerativeAI(apiKey);
}

function getModelCandidates(preferredModel) {
  return [...new Set([preferredModel, PRIMARY_MODEL, FALLBACK_MODEL])];
}

function isTransientError(err) {
  const status = err?.status ?? err?.statusCode;
  return status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

async function callWithRetry(fn, retries = 2) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (isTransientError(err) && attempt < retries) {
        const delay = 500 * 2 ** attempt;
        await new Promise((resolve) => setTimeout(resolve, delay));
        continue;
      }
      throw err;
    }
  }
}

async function generateTextWithFallback(buildConfig, promptOrHistoryFn, preferredModel = PRIMARY_MODEL) {
  let lastError;

  for (const modelName of getModelCandidates(preferredModel)) {
    try {
      const model = getGenAI().getGenerativeModel(buildConfig(modelName));
      return await callWithRetry(() => promptOrHistoryFn(model));
    } catch (err) {
      lastError = err;
      console.warn(`Model ${modelName} failed:`, err?.message || err);
    }
  }

  throw lastError;
}

export const generateGeminiResponse = async (message) => {
  if (!message) throw new Error("Prompt is required");

  const instruction = `You are an AI Assistant experienced in React Development.
GUIDELINES:
- Tell the user what you are building
- Keep the response under 15 lines
- Skip code examples and commentary`;

  const text = await generateTextWithFallback(
    (modelName) => ({
      model: modelName,
      generationConfig: {
        responseMimeType: "text/plain",
      },
    }),
    async (model) => {
      const result = await model.generateContent(`${instruction}\n\nUser: ${message}`);
      const response = await result.response;
      return response.text();
    }
  );

  return text.trim();
};

export const generateProjectName = async (message) => {
  const prompt = `Provide exactly one concise project name based on this message. Return only the name without quotes, punctuation, or any extra text.
Message:
"${message}"
Project name:`;

  let baseName = "Untitled Project";

  try {
    const rawText = await generateTextWithFallback(
      (modelName) => ({
        model: modelName,
        generationConfig: {
          maxOutputTokens: 32,
          temperature: 0.75,
        },
      }),
      async (model) => {
        const result = await model.generateContent(prompt);
        const response = await result.response;
        return response.text();
      }
    );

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

function toGeminiHistory(history = []) {
  return history
    .map((msg) => {
      const role = msg.role === "assistant" || msg.role === "model" ? "model" : "user";
      const text =
        typeof msg.content === "string"
          ? msg.content
          : Array.isArray(msg.parts)
            ? msg.parts.map((p) => p?.text || "").join("")
            : "";
      if (!text) return null;
      return { role, parts: [{ text }] };
    })
    .filter(Boolean);
}

export const generateProjectCodeStructure = async (message, history = []) => {
  const geminiHistory = toGeminiHistory(history).filter((msg) => msg.role !== "user" || msg.parts?.[0]?.text !== message);

  const text = await generateTextWithFallback(
    (modelName) => ({
      model: modelName,
      generationConfig: {
        responseMimeType: "application/json",
        temperature: 0.4,
        maxOutputTokens: 8192,
      },
    }),
    async (model) => {
      const chat = model.startChat({ history: geminiHistory });
      const result = await chat.sendMessage(message);
      const response = await result.response;
      return response.text();
    },
    CODE_MODEL
  );

  const rawJson = extractJsonBlock(text);
  if (!rawJson) {
    console.error("No JSON block found in Gemini response:\n", text);
    throw new Error("No valid JSON found in Gemini response");
  }

  try {
    const cleanJson = rawJson
      .replace(/\u0000/g, "")
      .replace(/[“”]/g, '"')
      .replace(/,\s*([}\]])/g, "$1")
      .trim();

    const parsed = JSON.parse(cleanJson);

    if (!parsed || typeof parsed !== "object" || !parsed.files || typeof parsed.files !== "object") {
      throw new Error("Invalid Gemini response: missing 'files' object.");
    }

    return parsed.files;
  } catch (err) {
    console.error("Failed to parse JSON:\n", rawJson);
    throw new Error("Gemini response JSON is invalid");
  }
};