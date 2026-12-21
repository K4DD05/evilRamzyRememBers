/**
 * Minimal xAI (Grok) client for one job: turn a question typed in a group into
 * a JSON search filter. The archive is never sent; only the question and
 * today's date are.
 *
 * xAI's API is OpenAI-compatible (/chat/completions). Two things about it have
 * been changing, so neither is hard-coded:
 *   - the address: tries XAI_BASE_URL, else api.x.ai then api.grok.com;
 *   - the model: XAI_MODEL, else picked from what your key can use (/models),
 *     preferring a small, fast, non-reasoning one.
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

const NOT_FOR_TEXT = /image|imagine|video|vision|embed|voice|tts|stt|audio|speech|moderation/i;

/** Best text model from a list of ids: small/fast/non-reasoning first, then newest. */
export function pickModel(ids) {
  const candidates = [...new Set(ids)].filter((id) => /^grok/i.test(id) && !NOT_FOR_TEXT.test(id));
  const score = (id) =>
    (/non-reasoning/.test(id) ? 4 : 0) + (/fast/.test(id) ? 2 : 0) + (/mini|lite|small/.test(id) ? 2 : 0) + (/beta|preview|latest/.test(id) ? -1 : 0);
  candidates.sort((a, b) => score(b) - score(a) || b.localeCompare(a, 'en', { numeric: true }));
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

const HINTS = {
  401: 'the xAI key was rejected: check XAI_API_KEY',
  402: 'the xAI account has no credits left',
  403: 'the xAI key has no access or no credits: check the xAI console',
  429: 'xAI rate limit or credits exhausted: check the xAI console',
};

async function call(base, path, { method = 'GET', body } = {}) {
  try {
    const resp = await fetch(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${config.llm.apiKey}`, ...(body ? { 'content-type': 'application/json' } : {}) },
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
    const r = await call(base, '/models');
    report.push({ base, status: r.status ?? r.error });
    if (r.network) continue;
    remembered.base = base;
    const ids = (r.data?.data ?? []).map((m) => m.id).filter(Boolean);
    return { base, ids, status: r.status, report, message: r.data?.error?.message ?? r.data?.error };
  }
  return { base: null, ids: [], status: null, report };
}

async function chooseModel() {
  if (config.llm.model) return config.llm.model;
  if (remembered.model) return remembered.model;
  const { ids, status, report } = await listModels();
  const model = pickModel(ids);
  if (!model) {
    logger.warn({ status, tried: report }, HINTS[status] ?? 'could not list xAI models: set XAI_MODEL in .env');
    return null;
  }
  remembered.model = model;
  logger.info({ model }, 'using this xAI model (set XAI_MODEL to choose another)');
  return model;
}

/**
 * Ask for JSON matching `schema` (plain JSON Schema). Returns the parsed object
 * or null; never throws. The caller still validates every field.
 */
export async function askJson(prompt, schema) {
  if (!config.llm.apiKey) return null;
  const model = await chooseModel();
  if (!model) return null;
  const messages = [{ role: 'user', content: prompt }];
  const bodies = [
    { model, messages, temperature: 0, response_format: { type: 'json_schema', json_schema: { name: 'history_filter', strict: true, schema } } },
    // Some models reject schemas or sampling settings: ask plainly, the prompt already says "JSON only".
    { model, messages },
  ];
  const bases = remembered.base ? [remembered.base] : config.llm.baseUrls;

  for (const base of bases) {
    for (const body of bodies) {
      const r = await call(base, '/chat/completions', { method: 'POST', body });
      if (r.network) {
        logger.warn({ base, error: r.error }, 'xAI request could not connect');
        break; // try the next address
      }
      remembered.base = base;
      if (r.ok) {
        const text = r.data?.choices?.[0]?.message?.content;
        const parsed = extractJson(text);
        if (parsed) return parsed;
        logger.warn({ model }, 'xAI returned no usable JSON');
        continue;
      }
      const message = r.data?.error?.message ?? r.data?.error ?? '';
      if (r.status === 404 || (r.status === 400 && /model.*(not found|does not exist|unknown|invalid|no access)/i.test(String(message)))) {
        remembered.model = null; // pick again next time
        logger.warn({ model, status: r.status, message }, 'xAI does not know this model: set XAI_MODEL or run npm run check-llm');
        return null;
      }
      if (r.status === 400 || r.status === 422) continue; // try the plainer request
      logger.warn({ status: r.status, message }, HINTS[r.status] ?? 'xAI request failed');
      return null;
    }
  }
  return null;
}
