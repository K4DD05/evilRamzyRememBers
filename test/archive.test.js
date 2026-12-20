import test from 'node:test';
import assert from 'node:assert/strict';
import { GENESIS, ftsQuery, openArchive } from '../src/archive.js';

const CHAT = '120363000000000000@g.us';
const OTHER = '120363999999999999@g.us';
let n = 0;
const msg = (over = {}) => ({
  chatJid: CHAT, msgId: `M${++n}`, type: 'msg', senderId: '233200000001@s.whatsapp.net', senderName: 'Kofi',
  ts: 1_800_000_000 + n, kind: 'text', text: 'hello', ...over,
});

test('records messages and links each row to the previous one', () => {
  const a = openArchive();
  const one = a.record(msg());
  const two = a.record(msg());
  assert.ok(one.hash && two.hash && one.hash !== two.hash);
  const rows = a.db.prepare('SELECT prev_hash, hash FROM events ORDER BY seq').all();
  assert.equal(rows[0].prev_hash, GENESIS);
  assert.equal(rows[1].prev_hash, rows[0].hash);
  assert.equal(a.verify().ok, true);
});

test('chains are per chat, so one group never reveals another', () => {
  const a = openArchive();
  a.record(msg());
  a.record(msg({ chatJid: OTHER }));
  const rows = a.db.prepare('SELECT chat_jid, prev_hash FROM events ORDER BY seq').all();
  assert.equal(rows[1].prev_hash, GENESIS);
  assert.equal(a.head(CHAT).events, 1);
});

test('a redelivered message is recorded once', () => {
  const a = openArchive();
  const m = msg();
  assert.ok(a.record(m));
  assert.equal(a.record(m), null);
  assert.equal(a.stats(CHAT).messages, 1);
});

test('rows cannot be updated or deleted through normal SQL', () => {
  const a = openArchive();
  a.record(msg());
  assert.throws(() => a.db.prepare("UPDATE events SET text = 'changed'").run(), /append-only/);
  assert.throws(() => a.db.prepare('DELETE FROM events').run(), /append-only/);
});

test('verify catches an edited row and a removed row', () => {
  const a = openArchive();
  const ids = [a.record(msg({ text: 'one' })), a.record(msg({ text: 'two' })), a.record(msg({ text: 'three' }))];
  assert.ok(ids.every(Boolean));

  // Someone with file access drops the guard and rewrites history.
  a.db.exec('DROP TRIGGER events_no_update');
  a.db.exec("UPDATE events SET text = 'I never said that' WHERE text = 'two'");
  const edited = a.verify();
  assert.equal(edited.ok, false);
  assert.match(edited.problems[0].reason, /edited/);

  const b = openArchive();
  b.record(msg({ text: 'one' }));
  b.record(msg({ text: 'two' }));
  b.record(msg({ text: 'three' }));
  b.db.exec('DROP TRIGGER events_no_delete');
  b.db.exec("DELETE FROM events WHERE text = 'two'");
  const removed = b.verify();
  assert.equal(removed.ok, false);
  assert.match(removed.problems[0].reason, /removed|reordered/);
});

test('a saved checkpoint exposes a chain that was rebuilt afterwards', () => {
  const a = openArchive();
  a.record(msg({ text: 'one' }));
  a.record(msg({ text: 'two' }));
  const cp = a.saveCheckpoint(CHAT, '2026-12-20');
  assert.equal(cp.events, 2);
  assert.equal(a.verify().ok, true);
  a.db.exec('DROP TRIGGER events_no_update');
  a.db.exec("UPDATE events SET text = 'forged' WHERE text = 'two'");
  assert.equal(a.verify().ok, false);
});

test('edits and deletions are kept next to the original', () => {
  const a = openArchive();
  const original = msg({ text: 'i will cheat on the exam' });
  a.record(original);
  a.record({ ...original, type: 'edit', ts: original.ts + 60, text: 'i will study for the exam' });
  a.record({ ...original, type: 'delete', ts: original.ts + 120, text: '' });
  const { messages } = a.messagesFor({ chatJid: CHAT });
  assert.equal(messages.length, 1);
  assert.equal(messages[0].text, 'i will cheat on the exam');
  assert.equal(messages[0].edits[0].text, 'i will study for the exam');
  assert.equal(messages[0].deleted_ts, original.ts + 120);
});

test('a second delete event for the same message is ignored', () => {
  const a = openArchive();
  const m = msg();
  a.record(m);
  assert.ok(a.record({ ...m, type: 'delete', ts: m.ts + 5 }));
  assert.equal(a.record({ ...m, type: 'delete', ts: m.ts + 9 }), null);
});

test('keyword search matches original and edited text, and filters by date', () => {
  const a = openArchive();
  const m = msg({ text: 'meet me at the library', ts: 1_800_000_100 });
  a.record(m);
  a.record({ ...m, type: 'edit', ts: m.ts + 10, text: 'meet me at the cafeteria' });
  a.record(msg({ text: 'unrelated', ts: 1_800_000_200 }));
  assert.equal(a.messagesFor({ chatJid: CHAT, keyword: 'library' }).total, 1);
  assert.equal(a.messagesFor({ chatJid: CHAT, keyword: 'cafeteria' }).total, 1);
  assert.equal(a.messagesFor({ chatJid: CHAT, keyword: 'library cafeteria' }).total, 0);
  assert.equal(a.messagesFor({ chatJid: CHAT, keyword: 'library', from: 1_800_000_150 }).total, 0);
  assert.equal(a.messagesFor({ chatJid: OTHER, keyword: 'library' }).total, 0);
});

test('keywords with FTS syntax cannot break the query', () => {
  assert.equal(ftsQuery('foo AND "bar" OR (baz*'), '"foo" "AND" "bar" "OR" "baz"');
  assert.equal(ftsQuery('   ?!  '), '');
  const a = openArchive();
  a.record(msg({ text: "don't do it" }));
  assert.doesNotThrow(() => a.messagesFor({ chatJid: CHAT, keyword: 'NEAR( " ) -' }));
  assert.equal(a.messagesFor({ chatJid: CHAT, keyword: "don't" }).total, 1);
});

test('limit keeps the earliest by default and the latest with newest', () => {
  const a = openArchive();
  for (let i = 0; i < 5; i += 1) a.record(msg({ text: `m${i}`, ts: 1_800_001_000 + i }));
  const first = a.messagesFor({ chatJid: CHAT, limit: 2 });
  assert.deepEqual(first.messages.map((m) => m.text), ['m0', 'm1']);
  assert.equal(first.total, 5);
  const last = a.messagesFor({ chatJid: CHAT, limit: 2, newest: true });
  assert.deepEqual(last.messages.map((m) => m.text), ['m3', 'm4']);
});

test('a person is found by any name they have used, by number, and by mention', () => {
  const a = openArchive();
  const kofi = '233200000001@s.whatsapp.net';
  a.record(msg({ senderId: kofi, senderName: 'Kofi', ts: 1_800_002_000 }));
  a.record(msg({ senderId: kofi, senderName: 'KD the great', ts: 1_800_002_100 }));
  a.record(msg({ senderId: '233200000002@s.whatsapp.net', senderName: 'Ama', ts: 1_800_002_200 }));

  assert.deepEqual(a.findPeople(CHAT, { name: 'kofi' }).senderIds, [kofi]);
  assert.deepEqual(a.findPeople(CHAT, { name: 'kd' }).senderIds, [kofi]);
  assert.deepEqual(a.findPeople(CHAT, { name: '@233200000001' }).senderIds, [kofi]);
  assert.deepEqual(a.findPeople(CHAT, { jids: [kofi] }).senderIds, [kofi]);
  assert.deepEqual(a.findPeople(CHAT, { name: 'nobody' }).senderIds, []);
  assert.deepEqual(a.findPeople(OTHER, { name: 'kofi' }).senderIds, []);
  // The message keeps the name used at the time.
  const { messages } = a.messagesFor({ chatJid: CHAT, senderIds: [kofi] });
  assert.deepEqual(messages.map((m) => m.sender_name), ['Kofi', 'KD the great']);
});

test('the same person under a LID and a phone JID is treated as one', () => {
  const a = openArchive();
  const lid = '9988776655@lid';
  const pn = '233200000003@s.whatsapp.net';
  a.record(msg({ senderId: lid, senderAlt: pn, senderName: 'Yaw' }));
  a.record(msg({ senderId: pn, senderName: 'Yaw' }));
  const people = a.findPeople(CHAT, { name: 'yaw' });
  assert.deepEqual(people.senderIds.sort(), [lid, pn].sort());
  assert.equal(a.messagesFor({ chatJid: CHAT, senderIds: people.senderIds }).total, 2);
});

test('LIKE wildcards in a typed name are literal', () => {
  const a = openArchive();
  a.record(msg({ senderName: 'Kofi' }));
  assert.deepEqual(a.findPeople(CHAT, { name: '%' }).senderIds, []);
  assert.deepEqual(a.findPeople(CHAT, { name: 'k_fi' }).senderIds, []);
});
