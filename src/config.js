/**
 * Environment configuration. Every secret and phone number comes from the
 * environment; `redacted()` is the only view of this object that may be logged.
 */
import 'dotenv/config';
import path from 'node:path';

function str(name, fallback = '') {
  const v = process.env[name];
  return v === undefined || v.trim() === '' ? fallback : v.trim();
}

function int(name, fallback) {
  const v = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(v) ? v : fallback;
}

function bool(name, fallback) {
  const v = str(name).toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(v)) return true;
  if (['0', 'false', 'no', 'off'].includes(v)) return false;
  return fallback;
}

/** Digits only, so "+233 20 000 0000" and "233200000000" compare equal. */
export function normalizeNumber(value) {
  return String(value ?? '').replace(/\D/g, '');
}

function numberList(name) {
  return str(name).split(/[,\s;]+/).map(normalizeNumber).filter(Boolean);
}

function wordList(name, fallback) {
  return str(name, fallback)
    .split(/[,;]+/)
    .map((w) => w.trim().toLowerCase())
    .filter(Boolean);
}

/** "23:59" -> minutes after midnight, or null if it isn't a valid time. */
function clock(name, fallback) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(str(name, fallback));
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  return h < 24 && min < 60 ? h * 60 + min : null;
}

const dataDir = path.resolve(str('DATA_DIR', './data'));
const botName = str('BOT_NAME', 'Remembers');

function llmSettings() {
  const gemini = str('GEMINI_API_KEY');
  const xai = str('XAI_API_KEY');
  const want = str('LLM_PROVIDER').toLowerCase();
  const provider = want === 'gemini' || want === 'xai' ? want : gemini ? 'gemini' : xai ? 'xai' : 'gemini';
  const trim = (u) => u.replace(/\/+$/, '');
  if (provider === 'gemini') {
    return {
      provider,
      apiKey: gemini,
      baseUrls: [trim(str('GEMINI_BASE_URL', 'https://generativelanguage.googleapis.com/v1beta'))],
      model: str('GEMINI_MODEL'), // empty: pick one your key can use (npm run check-llm shows which)
      timeoutMs: int('LLM_TIMEOUT_MS', 30_000),
    };
  }
  return {
    provider,
    apiKey: xai,
    baseUrls: str('XAI_BASE_URL') ? [trim(str('XAI_BASE_URL'))] : ['https://api.x.ai/v1', 'https://api.grok.com/v1'],
    model: str('XAI_MODEL'),
    timeoutMs: int('LLM_TIMEOUT_MS', 30_000),
  };
}

export const config = {
  dataDir,
  authDir: path.join(dataDir, 'baileys_auth'),
  dbFile: path.join(dataDir, 'archive.sqlite'),

  botName,
  // Words that summon the bot without an @mention (case-insensitive, whole word).
  botAliases: wordList('BOT_ALIASES', botName),
  // Numbers / LIDs allowed to run admin commands. (This is the bot's own list;
  // it has nothing to do with who is an admin of the WhatsApp group.)
  adminNumbers: numberList('ADMIN_NUMBERS'),
  // Who may ask the archive questions: "admins" (default) or "members".
  queryAccess: str('QUERY_ACCESS', 'admins').toLowerCase() === 'members' ? 'members' : 'admins',
  commandPrefix: str('COMMAND_PREFIX', '!'),
  // Say what the bot does when it is added to a group.
  announceOnJoin: bool('ANNOUNCE_ON_JOIN', true),

  // Timezone for dates people type and for the times the bot prints, as minutes
  // east of UTC. Ghana is UTC all year, so 0.
  tzOffsetMinutes: int('TZ_OFFSET_MINUTES', 0),
  // Post each group's archive checkpoint (event count + chain hash) at this
  // local time every day. Empty or "off" disables it.
  checkpointTime: str('CHECKPOINT_TIME', '23:59').toLowerCase() === 'off' ? null : clock('CHECKPOINT_TIME', '23:59'),

  loginMethod: str('LOGIN_METHOD', 'qr').toLowerCase() === 'pairing' ? 'pairing' : 'qr',
  botNumber: normalizeNumber(str('BOT_NUMBER')),

  // An AI model (Google Gemini or xAI Grok) is used only to turn a typed
  // question into a search filter. It never sees the archive. Without a key the
  // ! commands still work. LLM_PROVIDER=gemini|xai picks one; if empty, Gemini
  // is used when GEMINI_API_KEY is set, otherwise xAI.
  llm: llmSettings(),

  queryRateLimit: int('QUERY_RATE_LIMIT', 10), // questions per person per window
  queryRateWindowMs: int('QUERY_RATE_WINDOW_MIN', 10) * 60_000,
  maxResultLines: int('MAX_RESULT_LINES', 60),

  logLevel: str('LOG_LEVEL', 'info'),
};

export function redacted() {
  return {
    dataDir: config.dataDir,
    botName: config.botName,
    aliases: config.botAliases,
    adminCount: config.adminNumbers.length,
    queryAccess: config.queryAccess,
    llmProvider: config.llm.provider,
    llmConfigured: Boolean(config.llm.apiKey),
    llmModel: config.llm.model || '(auto)',
    prefix: config.commandPrefix,
    tzOffsetMinutes: config.tzOffsetMinutes,
    checkpointTime: config.checkpointTime,
    loginMethod: config.loginMethod,
  };
}

export function configProblems() {
  const problems = [];
  if (!config.adminNumbers.length) {
    problems.push('ADMIN_NUMBERS is empty - nobody can query the archive (QUERY_ACCESS=admins). Send !id in a group to find your IDs.');
  }
  if (!config.llm.apiKey) problems.push('No GEMINI_API_KEY or XAI_API_KEY is set - questions in plain words are off; the ! commands still work.');
  if (config.loginMethod === 'pairing' && !config.botNumber) {
    problems.push('LOGIN_METHOD=pairing needs BOT_NUMBER - falling back to QR.');
  }
  return problems;
}
