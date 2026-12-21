import fs from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { openArchive } from '../src/archive.js';
import { buildIdMap, buildNameBook, pickGroupEvents } from '../src/history.js';

const GROUP = '120363000000000000@g.us';
const OTHER = '120363111111111111@g.us';
const KOFI_LID = '9988776655@lid';
const KOFI_PN = '233200000001@s.whatsapp.net';
const ME_PN = '233200000077@s.whatsapp.net';
const ME_LID = '5544332211@lid';

const m = (over = {}) => ({
  key: { remoteJid: GROUP, id: `H${Math.random()}`, participant: KOFI_LID, fromMe: false },
  messageTimestamp: 1_790_000_000, message: { conversation: 'old message' }, ...over,
});

test('only the chosen group is kept; other chats are counted and dropped', () => {
  const r = pickGroupEvents({ chatJid: GROUP, messages: [m(), m({ key: { remoteJid: OTHER, id: 'X', participant: KOFI_LID } }), m({ key: { remoteJid: KOFI_PN, id: 'DM' } })] });
  assert.equal(r.seen, 3);
  assert.equal(r.kept, 1);
  assert.equal(r.events.length, 1);
  assert.ok(r.events.every((e) => e.chatJid === GROUP && e.source === 'history'));
});

test('my own sent messages are attributed to me, not dropped', () => {
  const mine = m({ key: { remoteJid: GROUP, id: 'MINE', fromMe: true }, message: { conversation: 'i said this' } });
  const r = pickGroupEvents({ chatJid: GROUP, messages: [mine], me: { pn: ME_PN, lid: ME_LID, name: 'Shadi' } });
  assert.equal(r.kept, 1);
  assert.equal(r.events[0].senderId, ME_PN);
  assert.equal(r.events[0].senderAlt, ME_LID);
  assert.equal(r.events[0].senderName, 'Shadi');
});

test('names and the other form of an id are filled in from the sync', () => {
  const names = buildNameBook([{ id: KOFI_LID, notify: 'Kofi', name: 'Kofi from class' }]);
  const ids = buildIdMap([{ lid: KOFI_LID, pn: KOFI_PN }]);
  const [e] = pickGroupEvents({ chatJid: GROUP, messages: [m()], names, ids }).events;
  assert.equal(e.senderName, 'Kofi'); // the name they chose, ahead of the saved contact name
  assert.equal(e.senderAlt, KOFI_PN);
});

test('a name the message itself carries wins', () => {
  const names = buildNameBook([{ id: KOFI_LID, notify: 'Kofi' }]);
  const [e] = pickGroupEvents({ chatJid: GROUP, messages: [m({ pushName: 'KD' })], names }).events;
  assert.equal(e.senderName, 'KD');
});

test('the oldest kept message is returned so older ones can be requested', () => {
  const a = m({ key: { remoteJid: GROUP, id: 'NEW', participant: KOFI_LID }, messageTimestamp: 1_790_000_500 });
  const b = m({ key: { remoteJid: GROUP, id: 'OLD', participant: KOFI_LID }, messageTimestamp: 1_790_000_100 });
  const r = pickGroupEvents({ chatJid: GROUP, messages: [a, b] });
  assert.equal(r.oldest.key.id, 'OLD');
  assert.equal(r.oldest.ts, 1_790_000_100);
  assert.equal(pickGroupEvents({ chatJid: GROUP, messages: [] }).oldest, null);
});

test('history joins the live archive: the same message is not stored twice', () => {
  const a = openArchive();
  const msg = m({ key: { remoteJid: GROUP, id: 'SAME', participant: KOFI_LID } });
  const first = pickGroupEvents({ chatJid: GROUP, messages: [msg] }).events;
  const again = pickGroupEvents({ chatJid: GROUP, messages: [msg] }).events;
  assert.ok(a.record(first[0]));
  assert.equal(a.record(again[0]), null);
  assert.equal(a.verify().ok, true);
});

test('the history importer has no way to send, read-receipt or change anything', () => {
  const code = fs.readFileSync(new URL('../src/history-cli.js', import.meta.url), 'utf8');
  for (const forbidden of ['sendMessage', 'readMessages', 'sendPresenceUpdate', 'updateProfile', 'groupUpdate', 'chatModify', 'relayMessage', 'sendReceipt']) {
    assert.ok(!code.includes(forbidden), `history-cli.js must not use ${forbidden}`);
  }
});
