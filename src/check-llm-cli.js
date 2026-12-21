/**
 * npm run check-llm: is the xAI key working, which model will be used, and does
 * a real question turn into a sensible filter? Sends only the sample question.
 */
import { config } from './config.js';
import { listModels, pickModel } from './llm.js';
import { parseQuestion } from './query.js';

if (!config.llm.apiKey) {
  console.log('XAI_API_KEY is not set in .env. Plain-words questions are off; !history and !search still work.');
  process.exit(0);
}

const { base, ids, status, report, message } = await listModels();
for (const r of report) console.log(`${r.base}/models -> ${r.status}`);
if (!base) {
  console.log('Could not reach xAI at any address. Check your internet, or set XAI_BASE_URL.');
  process.exit(1);
}
if (status === 401) console.log('The key was rejected (401). Check XAI_API_KEY.');
if (status === 403 || status === 402 || status === 429) console.log(`xAI answered ${status}: ${message ?? 'no access or no credits'}. Check the xAI console.`);
console.log(`models your key can see: ${ids.length ? ids.join(', ') : '(none)'}`);
const model = config.llm.model || pickModel(ids);
console.log(`model that will be used: ${model ?? '(none found: set XAI_MODEL)'}${config.llm.model ? ' (from XAI_MODEL)' : ' (picked automatically)'}`);
if (!model) process.exit(1);

const question = 'what did kofi say yesterday about the exam';
const filter = await parseQuestion(question, { nowSec: Math.floor(Date.now() / 1000), offsetMin: config.tzOffsetMinutes });
console.log(`\ntest question: "${question}"`);
if (!filter) {
  console.log('no usable answer came back (see the log lines above). Try another XAI_MODEL.');
  process.exit(1);
}
console.log('turned into:', JSON.stringify(filter));
console.log(filter.person && filter.keyword && filter.dateFrom ? '\nWorking: person, topic and date were all understood.' : '\nAnswered, but not all of person / topic / date were picked up. Try another XAI_MODEL.');
