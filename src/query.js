/**
 * Asking the archive questions.
 *
 * Two ways in, one lookup behind both:
 *   - `!history <who> [date]` / `!search <words> [date]`: parsed by plain code.
 *   - "@bot what did Kofi say yesterday about the exam": the model turns the
 *     sentence into a filter (see FILTER_SCHEMA), then the same lookup runs.
 *
 * The model only ever sees the question text and today's date. It never writes
 * SQL and never sees any archived message, so a message in the archive cannot
 * steer it.
 */
import { askJson } from './llm.js';
import { dayKey, formatClock, formatTs, isDateString, isTimeString, rangeFor, toEpoch } from './timeutil.js';
import { truncate } from './util.js';

// Plain JSON Schema. Text fields use "" for "not given" (never null), which is
// the form every OpenAI-compatible API handles reliably.
const FILTER_SCHEMA = {
  type: 'object',
  properties: {
    is_history_question: { type: 'boolean' },
    person: { type: 'string' },
    keyword: { type: 'string' },
    date_from: { type: 'string' },
    date_to: { type: 'string' },
    time_from: { type: 'string' },
    time_to: { type: 'string' },
  },
  required: ['is_history_question', 'person', 'keyword', 'date_from', 'date_to', 'time_from', 'time_to'],
  additionalProperties: false,
};

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** Sentence -> filter, or null if the model is unavailable. Values are validated, never trusted. */
export async function parseQuestion(question, { nowSec, offsetMin }) {
  const today = dayKey(nowSec, offsetMin);
  const weekday = WEEKDAYS[new Date(toEpoch(today, '12:00', offsetMin) * 1000).getUTCDay()];
  const prompt = [
    `Today is ${today} (${weekday}). Dates are in the group's own timezone.`,
    'Someone asked a bot that keeps a log of a WhatsApp group chat the question below.',
    'Turn it into a search filter. Return JSON only, with every field present; use "" for any field that does not apply.',
    '- is_history_question: false unless they are asking what was said, by whom or when in the chat log.',
    '- person: the name or phone number of the one person asked about, exactly as written, without "@". "" if no single person (e.g. "everyone", "anyone").',
    '- keyword: words that must appear in the messages (the topic). "" if they only gave a person and/or a date.',
    '- date_from / date_to: YYYY-MM-DD. Resolve "yesterday", "last Friday", "on the 12th" and "in March" to real dates (use the most recent matching date that is not in the future). A single day: both the same. "" if no date was given.',
    '- time_from / time_to: HH:MM, 24-hour, only if a time of day was given.',
    '',
    `Question: ${JSON.stringify(String(question).slice(0, 500))}`,
  ].join('\n');
  const raw = await askJson(prompt, FILTER_SCHEMA);
  if (!raw) return null;
  return cleanFilter(raw);
}

/** Keep only values of the right shape; anything else becomes null. */
export function cleanFilter(raw) {
  const str = (v, max) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
  const date = (v) => (isDateString(v) ? v : null);
  const time = (v) => (isTimeString(v) ? v : null);
  let dateFrom = date(raw.date_from);
  let dateTo = date(raw.date_to);
  if (dateFrom && dateTo && dateFrom > dateTo) [dateFrom, dateTo] = [dateTo, dateFrom];
  return {
    isHistory: raw.is_history_question !== false,
    person: str(raw.person, 80),
    keyword: str(raw.keyword, 120),
    dateFrom,
    dateTo,
    timeFrom: time(raw.time_from),
    timeTo: time(raw.time_to),
  };
}

/**
 * "!history kofi 2026-12-12", "!history @kofi yesterday", "!history kofi 2026-12-01 to 2026-12-12"
 * "!search exam 2026-12-12". Returns a filter, or { error }.
 */
export function parseCommandArgs(command, args, { nowSec, offsetMin }) {
  const today = dayKey(nowSec, offsetMin);
  const dayShift = (n) => dayKey(nowSec + n * 86_400, offsetMin);
  let rest = ` ${String(args ?? '').trim()} `;
  const dates = [];
  const DATE = '(\\d{4}-\\d{2}-\\d{2}|today|yesterday)';
  // "A to B" is a range; a lone "to" elsewhere ("how to cook") is just a word.
  rest = rest.replace(new RegExp(`\\s${DATE}\\s+to\\s+${DATE}(?=\\s)`, 'gi'), ' $1 $2');
  rest = rest.replace(new RegExp(`\\s${DATE}(?=\\s)`, 'gi'), (_, d) => {
    const w = d.toLowerCase();
    dates.push(w === 'today' ? today : w === 'yesterday' ? dayShift(-1) : d);
    return ' ';
  });
  const what = rest.replace(/\s+/g, ' ').trim();
  if (dates.some((d) => !isDateString(d))) return { error: 'that date does not look right, use YYYY-MM-DD' };
  if (dates.length > 2) return { error: 'give one date, or two for a range: 2026-12-01 to 2026-12-12' };
  const [a, b] = [dates[0] ?? null, dates[1] ?? dates[0] ?? null];
  const [dateFrom, dateTo] = a && b && a > b ? [b, a] : [a, b];
  if (!what && !dateFrom) return { error: `usage: ${command === 'search' ? '!search <words> [date]' : '!history <name or @mention> [date or date to date]'}` };
  return {
    isHistory: true,
    person: command === 'history' ? what || null : null,
    keyword: command === 'search' ? what || null : null,
    dateFrom, dateTo, timeFrom: null, timeTo: null,
  };
}

/** One message as lines of text. */
export function formatMessage(m, offsetMin) {
  const who = m.sender_name || m.sender_id.split('@')[0];
  const label = {
    text: '',
    image: '(image) ',
    video: '(video) ',
    gif: '(gif) ',
    voice: `(voice note${m.meta ? ` ${m.meta}` : ''}) `,
    audio: `(audio${m.meta ? ` ${m.meta}` : ''}) `,
    sticker: '(sticker)',
    document: `(file${m.meta ? `: ${m.meta}` : ''}) `,
    poll: '(poll) ',
    contact: '(contact) ',
    location: '(location) ',
    other: `(${m.meta || 'other'}) `,
  }[m.kind] ?? '';
  const body = truncate(m.text, 400);
  const tag = m.source === 'import' ? ' [imported]' : '';
  const lines = [`[${formatTs(m.ts, offsetMin)}] ${who}: ${label}${body}${tag}`.trimEnd()];
  for (const ed of m.edits ?? []) lines.push(`   ↳ edited ${formatClock(ed.ts, offsetMin)}: ${truncate(ed.text, 400)}`);
  if (m.deleted_ts) lines.push(`   ↳ deleted for everyone at ${formatClock(m.deleted_ts, offsetMin)}`);
  return lines.join('\n');
}

/** Split text into WhatsApp-sized pieces on line boundaries. */
export function chunk(text, max = 3000) {
  const out = [];
  let cur = '';
  for (const line of text.split('\n')) {
    if (cur && cur.length + line.length + 1 > max) {
      out.push(cur);
      cur = '';
    }
    cur = cur ? `${cur}\n${line}` : line;
  }
  if (cur) out.push(cur);
  return out;
}

const describeRange = (f) => {
  if (!f.dateFrom && !f.dateTo) return 'all time';
  const a = f.dateFrom || f.dateTo;
  const b = f.dateTo || f.dateFrom;
  const times = f.timeFrom || f.timeTo ? ` ${f.timeFrom ?? '00:00'}–${f.timeTo ?? '23:59'}` : '';
  return a === b ? `${a}${times}` : `${a} to ${b}${times}`;
};

/**
 * Run a filter against one chat. `mentionJids` are people @mentioned in the
 * question (more reliable than a typed name). Returns an array of reply texts.
 */
export function answer(archive, { chatJid, filter, mentionJids = [], offsetMin = 0, maxLines = 60 }) {
  const hasPerson = Boolean(filter.person) || mentionJids.length > 0;
  if (!hasPerson && !filter.keyword && !filter.dateFrom) {
    return ['tell me who, what, or when. for example: "what did kofi say on 2026-12-12" or "who said exam on friday"'];
  }

  let senderIds = null;
  let matchedNames = [];
  if (hasPerson) {
    const people = archive.findPeople(chatJid, { jids: mentionJids, name: filter.person ?? '' });
    if (!people.senderIds.length) {
      const asked = filter.person ? `"${filter.person}"` : 'that person';
      return [`i have no messages from ${asked} in this group. names are matched against every name they've used here; try the exact name or the phone number.`];
    }
    senderIds = people.senderIds;
    matchedNames = people.names;
  }

  const { from, to } = rangeFor(filter, offsetMin);
  const { messages, total } = archive.messagesFor({
    chatJid, senderIds, from, to, keyword: filter.keyword ?? '', limit: maxLines,
    newest: !filter.dateFrom && !filter.dateTo,
  });

  const who = hasPerson ? `${matchedNames.slice(0, 3).join(' / ') || 'that person'}` : 'everyone';
  const what = filter.keyword ? ` about "${filter.keyword}"` : '';
  if (!messages.length) return [`nothing from ${who}${what} for ${describeRange(filter)}.`];

  const shown = messages.length < total
    ? ` (showing the ${filter.dateFrom || filter.dateTo ? 'first' : 'latest'} ${messages.length} of ${total}, add a date or word to narrow it)`
    : '';
  const header = `${who}${what}, ${describeRange(filter)}: ${total} message${total === 1 ? '' : 's'}${shown}`;
  const body = messages.map((m) => formatMessage(m, offsetMin)).join('\n');
  return chunk(`${header}\n\n${body}`);
}
