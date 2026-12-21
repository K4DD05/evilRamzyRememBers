/**
 * Minimal AI client for one job: turn a question typed in a group into a JSON
 * search filter. The archive is never sent; only the question and today's date.
 *
 * Two providers, chosen in .env (see config.js):
 *   gemini - Google's Gemini API (key from Google AI Studio)
 *   xai    - xAI's Grok API (OpenAI-compatible)
 * Model names and addresses change often, so the model is not hard-coded: unless
 * GEMINI_MODEL / XAI_MODEL is set, it is picked from what your key can use, and
 * `npm run check-llm` shows what was chosen and tries a real question.
 */
import { config } from './config.js';
import { logger } from './logger.js';

const remembered = { base: null, model: null };

/** For tests. */
export function resetLlm() {
  remembered.base = null;
  remembered.model = null;
}

const NOT_FOR_TEXT = /image|imagine|imagen|video|veo|vision|embed|voice|tts|stt|audio|speech|moderation|live|robotics|computer-use|aqa|learnlm|gemma|native/i;
const newestFirst = (a, b) => b.localeCompare(a, 'en', { numeric: true });

/** Best text model from a list of ids: small/fast first, stable before preview, then newest. */
export function pickModel(ids, provider = 'xai') {
  const family = provider === 'gemini' ? /^gemini/i : /^grok/i;
  const candidates = [...new Set(ids)].filter((id) => family.test(id) && !NOT_FOR_TEXT.test(id));
  const score = (id) => {
    if (provider === 'gemini') {
      return (/flash/.test(id) ? 4 : 0) + (/lite/.test(id) ? -1 : 0) + (/preview|exp|latest/.test(id) ? -3 : 0) + (/pro/.test(id) ? -2 : 0);
    }
    return (/non-reasoning/.test(id) ? 4 : 0) + (/fast/.test(id) ? 2 : 0) + (/mini|lite|small/.test(id) ? 2 : 0) + (/beta|preview|latest/.test(id) ? -1 : 0);
  };
  candidates.sort((a, b) => score(b) - score(a) || newestFirst(a, b));
  return candidates[0] ?? null;
}

/** The first {...} in a reply, parsed. For models that wrap their JSON in prose or code fences. */
export function extractJson(text) {
  const s = String(text ?? '');
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(s.slice(start, end + 1));
  } catch {
    return null;
  }
}

// What differs between the two providers.
const PROVIDERS = {
  xai: {
    label: 'xAI',
    keyName: 'XAI_API_KEY',
    modelName: 'XAI_MODEL',
    headers: (key) => ({ authorization: `Bearer ${key}` }),
    modelsPath: '/models',
    modelIds: (data) => (data?.data ?? []).map((m) => m.id).filter(Boolean),
    chatPath: () => '/chat/completions',
    // Some models reject schemas or sampling settings, so there is a plainer second try.
    bodies: (model, prompt, schema) => {
      const messages = [{ role: 'user', content: prompt }];
      return [
        { model, messages, temperature: 0, response_format: { type: 'json_schema', json_schema: { name: 'history_filter', strict: true, schema } } },
        { model, messages },
      ];
    },
    text: (data) => data?.choices?.[0]?.message?.content,
    hints: {
      401: 'the xAI key was rejected: check XAI_API_KEY',
      402: 'the xAI account has no credits left',
      403: 'the xAI key has no access or no credits: check the xAI console',
      429: 'xAI rate limit or credits exhausted: check the xAI console',
    },
  },
  gemini: {
    label: 'Gemini',
    keyName: 'GEMINI_API_KEY',
    modelName: 'GEMINI_MODEL',
    headers: (key) => ({ 'x-goog-api-key': key }),
    modelsPath: '/models?pageSize=1000',
    modelIds: (data) =>
      (data?.models ?? [])
        .filter((m) => !m.supportedGenerationMethods || m.supportedGenerationMethods.includes('generateContent'))
        .map((m) => String(m.name ?? '').replace(/^models\//, ''))
        .filter(Boolean),
    chatPath: (model) => `/models/${encodeURIComponent(model)}:generateContent`,
    bodies: (model, prompt, schema) => {
      const contents = [{ role: 'user', parts: [{ text: prompt }] }];
      return [
        { contents, generationConfig: { temperature: 0, responseMimeType: 'application/json', responseJsonSchema: schema } },
        { contents, generationConfig: { temperature: 0, responseMimeType: 'application/json' } },
        { contents },
      ];
    },
    text: (data) => (data?.candidates?.[0]?.content?.parts ?? []).map((p) => p.text ?? '').join(''),
    hints: {
      400: 'the Gemini key was rejected: check GEMINI_API_KEY',
      401: 'the Gemini key was rejected: check GEMINI_API_KEY',
      403: 'the Gemini key has no access: check it in Google AI Studio (some countries or projects are blocked)',
      429: 'Gemini free-tier limit reached (requests per minute or per day): wait a bit, or check Google AI Studio',
    },
  },
};

export function provider() {
  return PROVIDERS[config.llm.provider] ?? PROVIDERS.gemini;
}

const badKey = (message) => /api key|api_key|invalid.*key|key.*invalid/i.test(String(message));

async function call(base, path, { method = 'GET', body } = {}) {
  try {
    const resp = await fetch(`${base}${path}`, {
      method,
      headers: { ...provider().headers(config.llm.apiKey), ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(config.llm.timeoutMs),
    });
    const data = await resp.json().catch(() => ({}));
    return { status: resp.status, ok: resp.ok, data };
  } catch (err) {
    return { network: true, error: err.name === 'TimeoutError' ? 'timeout' : err.cause?.code ?? err.message };
  }
}

/** Models the key can use, on the first address that answers. */
export async function listModels() {
  const bases = remembered.base ? [remembered.base] : config.llm.baseUrls;
  const report = [];
  for (const base of bases) {
    const r = await call(base, provider().modelsPath);
    report.push({ base, status: r.status ?? r.error });
    if (r.network) continue;
    remembered.base = base;
    const ids = r.ok ? provider().modelIds(r.data) : [];
    const e = r.data?.error;
    return { base, ids, status: r.status, report, message: e?.message ?? e };
  }
  return { base: null, ids: [], status: null, report };
}

async function chooseModel() {
  if (config.llm.model) return config.llm.model;
  if (remembered.model) return remembered.model;
  const p = provider();
  const { ids, status, report, message } = await listModels();
  const model = pickModel(ids, config.llm.provider);
  if (!model) {
    const hint = (badKey(message) ? p.hints[401] : p.hints[status]) ?? `could not list ${p.label} models: set ${p.modelName} in .env`;
    logger.warn({ status, tried: report }, hint);
    return null;
  }
  remembered.model = model;
  logger.info({ model, provider: p.label }, `using this ${p.label} model (set ${p.modelName} to choose another)`);
  return model;
}

/**
 * Ask for JSON matching `schema` (plain JSON Schema). Returns the parsed object
 * or null; never throws. The caller still validates every field.
 */
export async function askJson(prompt, schema) {
  if (!config.llm.apiKey) return null;
  const p = provider();
  const model = await chooseModel();
  if (!model) return null;
  const bodies = p.bodies(model, prompt, schema);
  const bases = remembered.base ? [remembered.base] : config.llm.baseUrls;

  for (const base of bases) {
    for (const body of bodies) {
      const r = await call(base, p.chatPath(model), { method: 'POST', body });
      if (r.network) {
        logger.warn({ base, error: r.error }, `${p.label} request could not connect`);
        break; // try the next address
      }
      remembered.base = base;
      if (r.ok) {
        const parsed = extractJson(p.text(r.data));
        if (parsed) return parsed;
        logger.warn({ model }, `${p.label} returned no usable JSON`);
        continue;
      }
      const message = r.data?.error?.message ?? r.data?.error ?? '';
      if (badKey(message)) {
        logger.warn({ status: r.status }, p.hints[401]);
        return null;
      }
      if (r.status === 404 || (r.status === 400 && /model.*(not found|does not exist|unknown|invalid|no access)/i.test(String(message)))) {
        remembered.model = null; // pick again next time
        logger.warn({ model, status: r.status, message }, `${p.label} does not know this model: set ${p.modelName} or run npm run check-llm`);
        return null;
      }
      if (r.status === 400 || r.status === 422) continue; // try the plainer request
      logger.warn({ status: r.status, message }, p.hints[r.status] ?? `${p.label} request failed`);
      return null;
    }
  }
  return null;
}
