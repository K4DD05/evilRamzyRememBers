/**
 * Minimal Gemini client for one job: turn a question typed in a group into a
 * JSON search filter. The archive is never sent to Gemini; only the question
 * and today's date are.
 */
import { config } from './config.js';
import { logger } from './logger.js';

const API_ROOT = 'https://generativelanguage.googleapis.com/v1beta/models';

async function callModel(model, body) {
  let resp;
  try {
    resp = await fetch(`${API_ROOT}/${encodeURIComponent(model)}:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': config.gemini.apiKey },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(config.gemini.timeoutMs),
    });
  } catch (err) {
    return { error: err.name === 'TimeoutError' ? 'timeout' : err.cause?.code ?? err.message };
  }
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) return { error: data?.error?.message ?? `HTTP ${resp.status}`, status: resp.status };
  return { data };
}

/** Ask for JSON matching `schema`. Returns the parsed object or null; never throws. */
export async function askJson(prompt, schema) {
  if (!config.gemini.apiKey) return null;
  const body = {
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: { temperature: 0, maxOutputTokens: 400, responseMimeType: 'application/json', responseSchema: schema },
  };
  const models = [...new Set([config.gemini.model, config.gemini.fallbackModel].filter(Boolean))];
  for (const model of models) {
    const { data, error } = await callModel(model, body);
    if (!data) {
      logger.warn({ model, error }, 'gemini request failed');
      continue;
    }
    try {
      return JSON.parse((data.candidates?.[0]?.content?.parts ?? []).map((p) => p.text ?? '').join(''));
    } catch {
      logger.warn({ model }, 'gemini returned unparseable JSON');
    }
  }
  return null;
}
