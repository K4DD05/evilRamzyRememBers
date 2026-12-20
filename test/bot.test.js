import test from 'node:test';
import assert from 'node:assert/strict';
import { openArchive } from '../src/archive.js';
import { createBot } from '../src/bot.js';
import { toEpoch } from '../src/timeutil.js';

const GROUP = '120363000000000000@g.us';
const KOFI = '233200000001@s.whatsapp.net';
const ADMIN = '233200000077@s.whatsapp.net';
const BOT_DIGITS = '233200000099';
const T0 = toEpoch('2026-12-12', '14:03');

function setup({ now = T0 + 3600, access = 'admins', parse, rateLimit = 10, checkpointTime = 23 * 60 + 59 } = {}) {
  const archive = openArchive();
  const sent = [];
  let clock = now;
  let connectedAtMs = 0;
  const whatsapp = {
    sent,
    send: async (jid, text, opts) => { sent.push({ jid, text, opts }); return { key: {} }; },
    botNumbers: () => [BOT_DIGITS],
    connectedAt: () => connectedAtMs,
    isConnected: () => true,
  };
  const config = {
    adminNumbers: ['233200000077'], queryAccess: access, commandPrefix: '!', botAliases: ['remembers'],
    tzOffsetMinutes: 0, checkpointTime, announceOnJoin: true, gemini: { apiKey: 'x' },
    queryRateLimit: rateLimit, queryRateWindowMs: 600_000, maxResultLines: 60,
  };
  const bot = createBot({ archive, whatsapp, config, parseQuestion: parse, now: () => clock });
  return { archive, whatsapp, bot, sent, setClock: (v) => { clock = v; }, setConnectedAt: (ms) => { connectedAtMs = ms; } };
}

let n = 0;
const text = (from, body, extra = {}, ts = T0 + (n += 1)) => ({
  key: { remoteJid: GROUP, id: `ID${n}`, participant: from, fromMe: false },
  pushName: from === KOFI ? 'Kofi' : 'Admin',
  messageTimestamp: ts,
  message: { extendedTextMessage: { text: body, ...extra } },
});
const tagBot = (body) => text(ADMIN, `@${BOT_DIGITS} ${body}`, { contextInfo: { mentionedJid: [`${BOT_DIGITS}@s.whatsapp.net`] } });

test('every group message is recorded, even when nothing is said back', async () => {
  const { archive, bot, sent } = setup();
  await bot.onMessages({ type: 'notify', messages: [text(KOFI, 'i never promised anything')] });
  assert.equal(archive.stats(GROUP).messages, 1);
  assert.equal(sent.length, 0);
});

test('direct messages and the bot\'s own messages are never recorded', async () => {
  const { archive, bot } = setup();
  const dm = { ...text(KOFI, 'private'), key: { remoteJid: KOFI, id: 'DM1', fromMe: false } };
  const mine = { ...text(KOFI, 'from the bot'), key: { remoteJid: GROUP, id: 'ME1', fromMe: true } };
  await bot.onMessages({ type: 'notify', messages: [dm, mine] });
  assert.equal(archive.chatJids().length, 0);
});

test('edits and deletes arrive as messages and are kept beside the original', async () => {
  const { archive, bot } = setup();
  const original = text(KOFI, 'send me the money');
  await bot.onMessages({ type: 'notify', messages: [original] });
  const editedAt = T0 + 100;
  await bot.onMessages({ type: 'notify', messages: [{
    key: { remoteJid: GROUP, id: 'EDIT1', participant: KOFI }, messageTimestamp: editedAt, pushName: 'Kofi',
    message: { protocolMessage: { type: 14, key: { id: original.key.id }, editedMessage: { conversation: 'never mind' }, timestampMs: editedAt * 1000 } },
  }] });
  await bot.onMessages({ type: 'notify', messages: [{
    key: { remoteJid: GROUP, id: 'DEL1', participant: KOFI }, messageTimestamp: T0 + 200, pushName: 'Kofi',
    message: { protocolMessage: { type: 0, key: { id: original.key.id } } },
  }] });
  const { messages } = archive.messagesFor({ chatJid: GROUP });
  assert.equal(messages.length, 1);
  assert.equal(messages[0].text, 'send me the money');
  assert.equal(messages[0].edits[0].text, 'never mind');
  assert.ok(messages[0].deleted_ts);
});

test('an admin can ask with !history and gets the quoted answer', async () => {
  const { bot, sent } = setup();
  const said = text(KOFI, 'i will not pay', {}, T0);
  await bot.onMessages({ type: 'notify', messages: [said] });
  const ask = text(ADMIN, '!history kofi 2026-12-12');
  await bot.onMessages({ type: 'notify', messages: [ask] });
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /Kofi: i will not pay/);
  assert.equal(sent[0].opts.quoted, ask);
  assert.equal(sent[0].jid, GROUP);
});

test('with QUERY_ACCESS=admins a normal member gets no answer, but is still recorded', async () => {
  const { archive, bot, sent } = setup();
  await bot.onMessages({ type: 'notify', messages: [text(KOFI, 'secret', {}, T0)] });
  await bot.onMessages({ type: 'notify', messages: [text(KOFI, '!history kofi 2026-12-12')] });
  assert.equal(sent.length, 0);
  assert.equal(archive.stats(GROUP).messages, 2);
});

test('with QUERY_ACCESS=members anyone can ask', async () => {
  const { bot, sent } = setup({ access: 'members' });
  await bot.onMessages({ type: 'notify', messages: [text(KOFI, 'hello there', {}, T0)] });
  await bot.onMessages({ type: 'notify', messages: [text(KOFI, '!search hello 2026-12-12')] });
  assert.match(sent[0].text, /hello there/);
});

test('tagging the bot in plain words runs the filter the model returns', async () => {
  let asked;
  const parse = async (q) => {
    asked = q;
    return { isHistory: true, person: 'kofi', keyword: 'exam', dateFrom: '2026-12-12', dateTo: '2026-12-12', timeFrom: null, timeTo: null };
  };
  const { bot, sent } = setup({ parse });
  await bot.onMessages({ type: 'notify', messages: [text(KOFI, 'the exam is easy', {}, T0)] });
  await bot.onMessages({ type: 'notify', messages: [tagBot('what did kofi say about the exam on the 12th')] });
  assert.equal(asked, 'what did kofi say about the exam on the 12th'); // the bot's own @tag is removed
  assert.match(sent[0].text, /Kofi: the exam is easy/);
});

test('an @mentioned person is used directly instead of the typed name', async () => {
  const parse = async () => ({ isHistory: true, person: 'whoever', keyword: null, dateFrom: '2026-12-12', dateTo: '2026-12-12', timeFrom: null, timeTo: null });
  const { bot, sent } = setup({ parse });
  await bot.onMessages({ type: 'notify', messages: [text(KOFI, 'i was here', {}, T0)] });
  const ask = text(ADMIN, `@${BOT_DIGITS} what did @233200000001 say`, {
    contextInfo: { mentionedJid: [`${BOT_DIGITS}@s.whatsapp.net`, KOFI] },
  });
  await bot.onMessages({ type: 'notify', messages: [ask] });
  assert.match(sent[0].text, /i was here/);
});

test('a question that is not about the log gets a short pointer, not an answer', async () => {
  const parse = async () => ({ isHistory: false, person: null, keyword: null, dateFrom: null, dateTo: null, timeFrom: null, timeTo: null });
  const { bot, sent } = setup({ parse });
  await bot.onMessages({ type: 'notify', messages: [tagBot('write me a poem')] });
  assert.match(sent[0].text, /only answer questions about what was said/);
});

test('caught-up and late messages are recorded as such and never answered', async () => {
  const { archive, bot, sent, setConnectedAt } = setup();
  setConnectedAt((T0 + 3600) * 1000);
  await bot.onMessages({ type: 'append', messages: [text(ADMIN, '!history kofi 2026-12-12', {}, T0)] });
  await bot.onMessages({ type: 'notify', messages: [text(KOFI, 'sent while the bot was off', {}, T0 + 10)] });
  assert.equal(sent.length, 0);
  assert.equal(archive.stats(GROUP).messages, 2);
  const sources = archive.db.prepare('SELECT DISTINCT source FROM events').all().map((r) => r.source);
  assert.deepEqual(sources, ['sync']);
});

test('a redelivered message is answered once', async () => {
  const { bot, sent } = setup();
  const ask = text(ADMIN, '!help');
  await bot.onMessages({ type: 'notify', messages: [ask, ask] });
  assert.equal(sent.length, 1);
});

test('questions are rate limited per person', async () => {
  const { bot, sent } = setup({ rateLimit: 2 });
  for (let i = 0; i < 4; i += 1) await bot.onMessages({ type: 'notify', messages: [text(ADMIN, '!history kofi 2026-12-12')] });
  assert.equal(sent.length, 4);
  assert.match(sent[3].text, /slow down/);
});

test('!verify reports an intact chain, and a broken one', async () => {
  const { archive, bot, sent } = setup();
  await bot.onMessages({ type: 'notify', messages: [text(KOFI, 'one', {}, T0), text(KOFI, 'two', {}, T0 + 1)] });
  await bot.onMessages({ type: 'notify', messages: [text(ADMIN, '!verify')] });
  assert.match(sent.at(-1).text, /chain intact/);
  archive.db.exec('DROP TRIGGER events_no_update');
  archive.db.exec("UPDATE events SET text = 'forged' WHERE text = 'one'");
  await bot.onMessages({ type: 'notify', messages: [text(ADMIN, '!verify')] });
  assert.match(sent.at(-1).text, /does NOT verify/);
});

test('!verify is for admins only', async () => {
  const { bot, sent } = setup();
  await bot.onMessages({ type: 'notify', messages: [text(KOFI, '!verify')] });
  assert.equal(sent.length, 0);
});

test('the notice is posted when the bot is added to a group', async () => {
  const { bot, sent } = setup();
  await bot.onJoinedGroup(GROUP);
  assert.match(sent[0].text, /this group is archived by this bot/);
  assert.match(sent[0].text, /leave the group/);
});

test('the nightly checkpoint is posted once a day, only when something is new', async () => {
  const { archive, bot, sent, setClock } = setup();
  await bot.onMessages({ type: 'notify', messages: [text(KOFI, 'hello', {}, T0)] });

  setClock(toEpoch('2026-12-12', '23:00'));
  await bot.postCheckpoints();
  assert.equal(sent.length, 0); // too early

  setClock(toEpoch('2026-12-12', '23:59'));
  await bot.postCheckpoints();
  assert.equal(sent.length, 1);
  const head = archive.head(GROUP);
  assert.match(sent[0].text, new RegExp(`hash: ${head.hash}`));
  assert.match(sent[0].text, /events: 1/);

  await bot.postCheckpoints();
  assert.equal(sent.length, 1); // already posted today

  setClock(toEpoch('2026-12-13', '23:59'));
  await bot.postCheckpoints();
  assert.equal(sent.length, 1); // nothing new since

  await bot.onMessages({ type: 'notify', messages: [text(KOFI, 'more', {}, toEpoch('2026-12-13', '10:00'))] });
  await bot.postCheckpoints();
  assert.equal(sent.length, 2);
  assert.equal(archive.verify().ok, true); // checkpoints match the chain
});
