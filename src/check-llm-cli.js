/**
 * npm run check-llm: is the AI key working, which model will be used, and does
 * a real question turn into a sensible filter? Sends only the sample question.
 */
import { config } from './config.js';
import { listModels, pickModel, provider } from './llm.js';
import { parseQuestion } from './query.js';

const p = provider();

if (!config.llm.apiKey) {
  console.log('No GEMINI_API_KEY or XAI_API_KEY is set in .env. Plain-words questions are off; !history and !search still work.');
  process.exit(0);
}
console.log(`provider: ${p.label} (set LLM_PROVIDER=gemini or xai in .env to switch)`);

const { base, ids, status, report, message } = await listModels();
for (const r of report) console.log(`${r.base}/models -> ${r.status}`);
if (!base) {
  console.log(`Could not reach ${p.label} at any address. Check your internet.`);
  process.exit(1);
}
if (status && status >= 400) console.log(`${p.label} answered ${status}: ${message ?? 'no details'}. ${p.hints[status] ?? ''}`);
console.log(`models your key can see: ${ids.length ? ids.join(', ') : '(none)'}`);
const model = config.llm.model || pickModel(ids, config.llm.provider);
console.log(`model that will be used: ${model ?? `(none found: set ${p.modelName})`}${config.llm.model ? ` (from ${p.modelName})` : ' (picked automatically)'}`);
if (!model) process.exit(1);

const question = 'what did kofi say yesterday about the exam';
const filter = await parseQuestion(question, { nowSec: Math.floor(Date.now() / 1000), offsetMin: config.tzOffsetMinutes });
console.log(`\ntest question: "${question}"`);
if (!filter) {
  console.log(`no usable answer came back (see the log lines above). Try another ${p.modelName}.`);
  process.exit(1);
}
console.log('turned into:', JSON.stringify(filter));
console.log(filter.person && filter.keyword && filter.dateFrom ? '\nWorking: person, topic and date were all understood.' : `\nAnswered, but not all of person / topic / date were picked up. Try another ${p.modelName}.`);
