// services/ai.service.js — provider switch: groq | grok | gemini
import * as gemini from "./gemini.service.js";
import * as grok from "./grok.service.js";
import * as groq from "./groq.service.js";

function getProvider() {
  const provider = (process.env.AI_PROVIDER || "groq").toLowerCase().trim();
  if (provider === "gemini" || provider === "google") return "gemini";
  if (provider === "grok" || provider === "xai") return "grok";
  return "groq";
}

function getAdapter() {
  const provider = getProvider();
  if (provider === "gemini") return gemini;
  if (provider === "grok") return grok;
  return groq;
}

/** Short chat reply describing what will be built */
export async function generateChatResponse(message) {
  const provider = getProvider();
  if (provider === "gemini") return gemini.generateGeminiResponse(message);
  if (provider === "grok") return grok.generateGrokResponse(message);
  return groq.generateGroqResponse(message);
}

/** @deprecated Prefer generateChatResponse — kept for existing imports */
export const generateGeminiResponse = generateChatResponse;

export async function generateProjectName(message) {
  return getAdapter().generateProjectName(message);
}

/**
 * @param {string} message
 * @param {Array<{ role: string, content?: string, parts?: Array<{ text?: string }> }>} history
 */
export async function generateProjectCodeStructure(message, history = []) {
  return getAdapter().generateProjectCodeStructure(message, history);
}

export function getActiveAIProvider() {
  return getProvider();
}
