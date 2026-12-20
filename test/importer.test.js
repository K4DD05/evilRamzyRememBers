import test from 'node:test';
import assert from 'node:assert/strict';
import { openArchive } from '../src/archive.js';
import { importInto, parseExport } from '../src/importer.js';
import { toEpoch } from '../src/timeutil.js';

const CHAT = '120363000000000000@g.us';

const ANDROID = `12/12/2026, 14:03 - Messages and calls are end-to-end encrypted. No one outside of this chat can read them.
12/12/2026, 14:03 - Kofi: i will pay you tomorrow
12/12/2026, 14:05 - Ama: ok
and send the receipt
13/12/2026, 09:00 - Kofi: <Media omitted>
13/12/2026, 09:01 - Ama joined using this group's invite link
`;

test('Android export: names, multi-line messages, media, system lines', () => {
  const p = parseExport(ANDROID);
  assert.equal(p.order, 'dmy');
  assert.equal(p.messages.length, 3);
  assert.equal(p.skipped, 2);
  assert.equal(p.messages[0].ts, toEpoch('2026-12-12', '14:03'));
  assert.equal(p.messages[0].name, 'Kofi');
  assert.equal(p.messages[1].text, 'ok\nand send the receipt');
  assert.equal(p.messages[2].media, true);
});

test('iPhone export with seconds, brackets, 12-hour clock and invisible marks', () => {
  const raw = '\u200e[12/12/26, 2:03:21\u202fPM] Kofi: hello\n[12/12/26, 12:05:00\u202fAM] Ama: late night\n';
  const p = parseExport(raw);
  assert.equal(p.messages[0].ts, toEpoch('2026-12-12', '14:03') + 21);
  assert.equal(p.messages[1].ts, toEpoch('2026-12-12', '00:05'));
  assert.equal(p.messages[0].name, 'Kofi');
});

test('month-first dates are detected when the day cannot be first', () => {
  const p = parseExport('12/13/2026, 09:00 - Kofi: hi\n12/14/2026, 09:00 - Kofi: hi again\n');
  assert.equal(p.order, 'mdy');
  assert.equal(p.messages[0].ts, toEpoch('2026-12-13', '09:00'));
  assert.equal(parseExport('12/13/2026, 09:00 - Kofi: hi', { order: 'dmy' }).messages.length, 0); // 13th month is rejected
});

test('timezone offset shifts imported times', () => {
  const p = parseExport('12/12/2026, 14:03 - Kofi: hi', { offsetMin: 60 });
  assert.equal(p.messages[0].ts, toEpoch('2026-12-12', '13:03'));
});

test('importing is repeatable and keeps messages that look identical', () => {
  const a = openArchive();
  const raw = '12/12/2026, 14:03 - Kofi: ok\n12/12/2026, 14:03 - Kofi: ok\n12/12/2026, 14:04 - Ama: hi\n';
  const first = importInto(a, CHAT, parseExport(raw));
  assert.equal(first.added, 3);
  const second = importInto(a, CHAT, parseExport(raw));
  assert.equal(second.added, 0);
  assert.equal(second.duplicates, 3);
  assert.equal(a.stats(CHAT).imported, 3);
  assert.equal(a.verify().ok, true);
});

test('imported people are found by name and flagged as imported', () => {
  const a = openArchive();
  importInto(a, CHAT, parseExport(ANDROID));
  const people = a.findPeople(CHAT, { name: 'kofi' });
  assert.deepEqual(people.senderIds, ['import:Kofi']);
  const { messages } = a.messagesFor({ chatJid: CHAT, senderIds: people.senderIds });
  assert.equal(messages[0].source, 'import');
});

test('messages from after the bot started recording are not imported twice', () => {
  const a = openArchive();
  a.record({ chatJid: CHAT, msgId: 'LIVE1', senderId: '233200000001@s.whatsapp.net', senderName: 'Kofi', ts: toEpoch('2026-12-12', '14:04'), text: 'live' });
  const res = importInto(a, CHAT, parseExport(ANDROID));
  assert.equal(res.added, 1); // only the 14:03 message predates the live log
  assert.equal(res.overlap, 2);
});
