import test from 'node:test';
import assert from 'node:assert/strict';
import { openArchive } from '../src/archive.js';
import { answer, chunk, cleanFilter, formatMessage, parseCommandArgs } from '../src/query.js';
import { dayKey, formatTs, rangeFor, toEpoch } from '../src/timeutil.js';

const CHAT = '120363000000000000@g.us';
const NOW = toEpoch('2026-12-20', '10:00');

test('dates and ranges are computed in the archive timezone', () => {
  assert.equal(toEpoch('2026-12-12', '14:03'), Date.UTC(2026, 11, 12, 14, 3) / 1000);
  assert.equal(toEpoch('2026-12-12', '14:03', 60), Date.UTC(2026, 11, 12, 13, 3) / 1000); // UTC+1
  assert.equal(formatTs(toEpoch('2026-12-12', '14:03'), 0), '12 Dec 2026 14:03');
  assert.equal(dayKey(toEpoch('2026-12-12', '23:30'), 0), '2026-12-12');
  const { from, to } = rangeFor({ dateFrom: '2026-12-12', dateTo: '2026-12-12' });
  assert.equal(to - from, 86_400);
  assert.equal(rangeFor({ dateFrom: '2026-12-12', dateTo: '2026-12-13' }).to - from, 2 * 86_400);
  const t = rangeFor({ dateFrom: '2026-12-12', timeFrom: '14:00', timeTo: '16:00' });
  assert.equal(t.to - t.from, 2 * 3600 + 60);
});

test('!history arguments', () => {
  const ctx = { nowSec: NOW, offsetMin: 0 };
  assert.deepEqual(parseCommandArgs('history', 'kofi 2026-12-12', ctx), {
    isHistory: true, person: 'kofi', keyword: null, dateFrom: '2026-12-12', dateTo: '2026-12-12', timeFrom: null, timeTo: null,
  });
  const range = parseCommandArgs('history', 'KD the great 2026-12-01 to 2026-12-12', ctx);
  assert.equal(range.person, 'KD the great');
  assert.deepEqual([range.dateFrom, range.dateTo], ['2026-12-01', '2026-12-12']);
  assert.equal(parseCommandArgs('history', 'ama yesterday', ctx).dateFrom, '2026-12-19');
  assert.equal(parseCommandArgs('history', 'ama today', ctx).dateFrom, '2026-12-20');
  assert.ok(parseCommandArgs('history', '', ctx).error);
  assert.ok(parseCommandArgs('history', 'ama 2026-02-31', ctx).error);
});

test('!search keeps the word "to" inside the search words', () => {
  const f = parseCommandArgs('search', 'how to cook 2026-12-12', { nowSec: NOW, offsetMin: 0 });
  assert.equal(f.keyword, 'how to cook');
  assert.equal(f.person, null);
  assert.equal(f.dateFrom, '2026-12-12');
});

test('model output is validated, not trusted', () => {
  const f = cleanFilter({
    is_history_question: true, person: '  Kofi  ', keyword: null,
    date_from: '2026-12-12; DROP TABLE events', date_to: '2026-12-10', time_from: '25:99', time_to: '16:00',
  });
  assert.equal(f.person, 'Kofi');
  assert.equal(f.dateFrom, null);
  assert.equal(f.dateTo, '2026-12-10');
  assert.equal(f.timeFrom, null);
  assert.equal(f.timeTo, '16:00');
  const swapped = cleanFilter({ is_history_question: true, date_from: '2026-12-12', date_to: '2026-12-01' });
  assert.deepEqual([swapped.dateFrom, swapped.dateTo], ['2026-12-01', '2026-12-12']);
  assert.equal(cleanFilter({ is_history_question: false }).isHistory, false);
});

function seeded() {
  const a = openArchive();
  const kofi = '233200000001@s.whatsapp.net';
  const t = toEpoch('2026-12-12', '14:03');
  a.record({ chatJid: CHAT, msgId: 'A', senderId: kofi, senderName: 'Kofi', ts: t, text: 'i will not write the exam' });
  a.record({ chatJid: CHAT, msgId: 'A', type: 'edit', senderId: kofi, senderName: 'Kofi', ts: t + 120, text: 'i will write the exam' });
  a.record({ chatJid: CHAT, msgId: 'A', type: 'delete', senderId: kofi, ts: t + 240 });
  a.record({ chatJid: CHAT, msgId: 'B', senderId: '233200000002@s.whatsapp.net', senderName: 'Ama', ts: t + 60, text: 'ok' });
  a.record({ chatJid: CHAT, msgId: 'C', senderId: kofi, senderName: 'Kofi', ts: toEpoch('2026-12-13', '09:00'), text: 'next day' });
  return a;
}

test('what did Kofi say on a day, with the edit and the deletion shown', () => {
  const a = seeded();
  const filter = cleanFilter({ is_history_question: true, person: 'kofi', date_from: '2026-12-12', date_to: '2026-12-12' });
  const text = answer(a, { chatJid: CHAT, filter }).join('\n');
  assert.match(text, /1 message/);
  assert.match(text, /\[12 Dec 2026 14:03\] Kofi: i will not write the exam/);
  assert.match(text, /edited 14:05: i will write the exam/);
  assert.match(text, /deleted for everyone at 14:07/);
  assert.doesNotMatch(text, /next day/);
  assert.doesNotMatch(text, /Ama/);
});

test('unknown person and empty results say so plainly', () => {
  const a = seeded();
  assert.match(answer(a, { chatJid: CHAT, filter: cleanFilter({ is_history_question: true, person: 'Yaw' }) })[0], /no messages from "Yaw"/);
  assert.match(answer(a, { chatJid: CHAT, filter: cleanFilter({ is_history_question: true, person: 'kofi', date_from: '2026-01-01', date_to: '2026-01-01' }) })[0], /nothing from/);
  assert.match(answer(a, { chatJid: CHAT, filter: cleanFilter({ is_history_question: true }) })[0], /tell me who/);
});

test('a different group never leaks into the answer', () => {
  const a = seeded();
  const out = answer(a, { chatJid: '1203630000000000099@g.us', filter: cleanFilter({ is_history_question: true, keyword: 'exam' }) });
  assert.match(out[0], /nothing from/);
});

test('long answers are split on line boundaries', () => {
  const lines = Array.from({ length: 200 }, (_, i) => `line ${i} ${'x'.repeat(40)}`).join('\n');
  const parts = chunk(lines, 1000);
  assert.ok(parts.length > 1);
  assert.ok(parts.every((p) => p.length <= 1000));
  assert.equal(parts.join('\n'), lines);
});

test('imported and media messages are labelled', () => {
  const base = { ts: NOW, sender_id: 'import:Kofi', sender_name: 'Kofi', text: '', meta: '', edits: [], deleted_ts: null };
  assert.match(formatMessage({ ...base, kind: 'text', text: 'hi', source: 'import' }, 0), /Kofi: hi \[imported\]/);
  assert.match(formatMessage({ ...base, kind: 'voice', meta: '12s', source: 'live' }, 0), /\(voice note 12s\)/);
});
