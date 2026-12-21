import http from 'node:http';
import test from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../src/config.js';
import { askJson, extractJson, pickModel, resetLlm } from '../src/llm.js';
import { parseQuestion } from '../src/query.js';

/** A tiny fake of xAI's API. `behave` can change per test. */
function fakeApi(behave) {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const parsed = body ? JSON.parse(body) : null;
      seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: parsed });
      const out = behave(req, parsed, seen);
      res.writeHead(out.status ?? 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out.json ?? {}));
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, seen, url: `http://127.0.0.1:${server.address().port}/v1` })));
}

async function withApi(behave, run, { model = '', provider = 'xai' } = {}) {
  const api = await fakeApi(behave);
  const saved = { ...config.llm };
  Object.assign(config.llm, { provider, apiKey: 'xai-test-key', baseUrls: [api.url], model, timeoutMs: 5000 });
  resetLlm();
  try {
    await run(api);
  } finally {
    Object.assign(config.llm, saved);
    resetLlm();
    api.server.close();
  }
}

const models = { data: [{ id: 'grok-4.7' }, { id: 'grok-4-1-fast-non-reasoning' }, { id: 'grok-imagine-image' }, { id: 'grok-embed-1' }] };
const answerWith = (obj) => ({ json: { choices: [{ message: { content: typeof obj === 'string' ? obj : JSON.stringify(obj) } }] } });
const FILTER = { is_history_question: true, person: 'kofi', keyword: 'exam', date_from: '2026-12-20', date_to: '2026-12-20', time_from: '', time_to: '' };

test('the model picker prefers a small non-reasoning text model', () => {
  assert.equal(pickModel(['grok-4.7', 'grok-4-1-fast-non-reasoning', 'grok-imagine-image', 'grok-embed-1']), 'grok-4-1-fast-non-reasoning');
  assert.equal(pickModel(['grok-4.3', 'grok-4.7']), 'grok-4.7'); // newest when nothing else separates them
  assert.equal(pickModel(['grok-4.3', 'grok-4.3-mini']), 'grok-4.3-mini');
  assert.equal(pickModel(['grok-imagine-video', 'gpt-4o']), null);
  assert.equal(pickModel([]), null);
});

test('JSON is pulled out of replies that wrap it in prose or code fences', () => {
  assert.deepEqual(extractJson('{"a":1}'), { a: 1 });
  assert.deepEqual(extractJson('Sure!\n```json\n{"a": 1}\n```'), { a: 1 });
  assert.equal(extractJson('no json here'), null);
  assert.equal(extractJson('{broken'), null);
  assert.equal(extractJson(undefined), null);
});

test('with no model set it asks the key which models it has, then uses a good one', async () => {
  await withApi((req) => (req.url.endsWith('/models') ? { json: models } : answerWith(FILTER)), async (api) => {
    const out = await askJson('question', { type: 'object' });
    assert.deepEqual(out, FILTER);
    const chat = api.seen.find((r) => r.url.endsWith('/chat/completions'));
    assert.equal(chat.body.model, 'grok-4-1-fast-non-reasoning');
    assert.equal(chat.auth, 'Bearer xai-test-key');
    assert.equal(chat.body.response_format.type, 'json_schema');
    assert.equal(chat.body.response_format.json_schema.strict, true);
    assert.equal(chat.body.messages[0].content, 'question');
  });
});

test('XAI_MODEL is used as given, without listing models', async () => {
  await withApi(() => answerWith(FILTER), async (api) => {
    await askJson('q', { type: 'object' });
    assert.ok(api.seen.every((r) => !r.url.endsWith('/models')));
    assert.equal(api.seen[0].body.model, 'my-model');
  }, { model: 'my-model' });
});

test('a model that rejects the schema is asked again in plain mode', async () => {
  await withApi((req, body) => {
    if (req.url.endsWith('/models')) return { json: models };
    if (body.response_format) return { status: 400, json: { error: { message: 'response_format not supported' } } };
    return answerWith(`Here you go:\n${JSON.stringify(FILTER)}`);
  }, async (api) => {
    assert.deepEqual(await askJson('q', { type: 'object' }), FILTER);
    const chats = api.seen.filter((r) => r.url.endsWith('/chat/completions'));
    assert.equal(chats.length, 2);
    assert.equal(chats[1].body.response_format, undefined);
  });
});

test('a 400 that merely mentions the model still gets the plain retry', async () => {
  await withApi((req, body) => {
    if (body?.response_format) return { status: 400, json: { error: { message: 'This model does not support response_format json_schema' } } };
    return answerWith(FILTER);
  }, async () => {
    assert.deepEqual(await askJson('q', { type: 'object' }), FILTER);
  }, { model: 'm' });
});

test('a bad key, no credits or an unknown model return null instead of throwing', async () => {
  for (const status of [401, 403, 429, 500]) {
    await withApi((req) => (req.url.endsWith('/models') ? { json: models } : { status, json: { error: 'nope' } }), async () => {
      assert.equal(await askJson('q', { type: 'object' }), null);
    });
  }
  await withApi(() => ({ status: 404, json: { error: { message: 'model not found' } } }), async () => {
    assert.equal(await askJson('q', { type: 'object' }), null);
  }, { model: 'does-not-exist' });
});

test('nothing is sent without a key', async () => {
  await withApi(() => answerWith(FILTER), async (api) => {
    config.llm.apiKey = '';
    assert.equal(await askJson('q', { type: 'object' }), null);
    assert.equal(api.seen.length, 0);
  }, { model: 'm' });
});

test('an unreachable first address falls through to the next', async () => {
  const api = await fakeApi(() => answerWith(FILTER));
  const saved = { ...config.llm };
  Object.assign(config.llm, { provider: 'xai', apiKey: 'k', baseUrls: ['http://127.0.0.1:1/v1', api.url], model: 'm', timeoutMs: 3000 });
  resetLlm();
  try {
    assert.deepEqual(await askJson('q', { type: 'object' }), FILTER);
  } finally {
    Object.assign(config.llm, saved);
    resetLlm();
    api.server.close();
  }
});

test('only the question and the date go to xAI, and the answer is validated', async () => {
  await withApi(() => answerWith({ ...FILTER, date_from: "2026-12-20'; DROP TABLE events;--", time_from: '99:99' }), async (api) => {
    const f = await parseQuestion('what did kofi say yesterday about the exam', { nowSec: 1_797_800_000, offsetMin: 0 });
    assert.equal(f.person, 'kofi');
    assert.equal(f.dateFrom, null); // the injected date was rejected
    assert.equal(f.timeFrom, null);
    const prompt = api.seen.find((r) => r.body?.messages).body.messages[0].content;
    assert.match(prompt, /what did kofi say yesterday/);
    assert.match(prompt, /Today is 2026-12-/);
  }, { model: 'm' });
});

// ---------------------------------------------------------------- Gemini

const gModels = {
  models: [
    { name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent', 'countTokens'] },
    { name: 'models/gemini-2.5-flash-lite', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/gemini-3-flash-preview', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/gemini-2.5-pro', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/gemini-2.5-flash-image', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/gemini-2.5-flash-preview-tts', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/gemini-embedding-001', supportedGenerationMethods: ['embedContent'] },
  ],
};
const gAnswer = (obj) => ({ json: { candidates: [{ content: { parts: [{ text: typeof obj === 'string' ? obj : JSON.stringify(obj) }] } }] } });
const gemini = (behave, run, model = '') => withApi(behave, run, { provider: 'gemini', model });

test('Gemini: the picker takes a stable flash model, not a preview, image, voice or pro one', () => {
  const ids = gModels.models.map((m) => m.name.replace('models/', ''));
  assert.equal(pickModel(ids, 'gemini'), 'gemini-2.5-flash');
  assert.equal(pickModel(['gemini-2.5-flash-lite', 'gemini-3-flash-preview'], 'gemini'), 'gemini-2.5-flash-lite');
  assert.equal(pickModel(['grok-4.7'], 'gemini'), null);
});

test('Gemini: lists models, picks one, sends the key in the header and the schema in the config', async () => {
  await gemini((req) => (req.method === 'GET' ? { json: gModels } : gAnswer(FILTER)), async (api) => {
    assert.deepEqual(await askJson('question', { type: 'object' }), FILTER);
    const list = api.seen.find((r) => r.method === 'GET');
    assert.match(list.url, /\/models\?pageSize=/);
    const gen = api.seen.find((r) => r.method === 'POST');
    assert.equal(gen.url, '/v1/models/gemini-2.5-flash:generateContent');
    assert.equal(gen.body.contents[0].parts[0].text, 'question');
    assert.equal(gen.body.generationConfig.responseMimeType, 'application/json');
    assert.deepEqual(gen.body.generationConfig.responseJsonSchema, { type: 'object' });
  });
});

test('Gemini: GEMINI_MODEL is used as given, with no model listing', async () => {
  await gemini((req) => gAnswer(FILTER), async (api) => {
    await askJson('q', { type: 'object' });
    assert.ok(api.seen.every((r) => r.method === 'POST'));
    assert.equal(api.seen[0].url, '/v1/models/gemini-x:generateContent');
  }, 'gemini-x');
});

test('Gemini: falls back to plainer requests when the schema is refused', async () => {
  await gemini((req, body) => {
    if (body?.generationConfig?.responseJsonSchema) return { status: 400, json: { error: { message: 'Unknown name "responseJsonSchema"' } } };
    return gAnswer('Here you go:\n```json\n' + JSON.stringify(FILTER) + '\n```');
  }, async () => {
    assert.deepEqual(await askJson('q', { type: 'object' }), FILTER);
  }, 'm');
});

test('Gemini: a bad key (400 "API key not valid") returns null at once', async () => {
  await gemini((req, body, seen) => ({ status: 400, json: { error: { message: 'API key not valid. Please pass a valid API key.' } } }), async (api) => {
    assert.equal(await askJson('q', { type: 'object' }), null);
    assert.equal(api.seen.length, 1); // did not keep retrying
  }, 'm');
});

test('Gemini: a rate limit (429) or blocked key (403) returns null', async () => {
  for (const status of [429, 403]) {
    await gemini(() => ({ status, json: { error: { message: 'nope' } } }), async () => {
      assert.equal(await askJson('q', { type: 'object' }), null);
    }, 'm');
  }
});

test('Gemini: an unknown model (404) returns null', async () => {
  await gemini(() => ({ status: 404, json: { error: { message: 'models/x is not found for API version v1beta' } } }), async () => {
    assert.equal(await askJson('q', { type: 'object' }), null);
  }, 'x');
});

test('Gemini: a blocked answer with no text returns null', async () => {
  await gemini(() => ({ json: { candidates: [{ finishReason: 'SAFETY' }] } }), async () => {
    assert.equal(await askJson('q', { type: 'object' }), null);
  }, 'm');
});
