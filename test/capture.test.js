import test from 'node:test';
import assert from 'node:assert/strict';
import { deleteFromUpdate, describeBody, eventsFrom, senderOf } from '../src/capture.js';

const GROUP = '120363000000000000@g.us';
const key = (over = {}) => ({ remoteJid: GROUP, id: 'ABC', participant: '233200000001:7@s.whatsapp.net', fromMe: false, ...over });
const wrap = (message, over = {}) => ({ key: key(), pushName: 'Kofi', messageTimestamp: 1_800_000_000, message, ...over });

test('plain text', () => {
  const [e] = eventsFrom(wrap({ conversation: 'hello' }));
  assert.equal(e.type, 'msg');
  assert.equal(e.text, 'hello');
  assert.equal(e.senderId, '233200000001@s.whatsapp.net'); // device suffix dropped
  assert.equal(e.senderName, 'Kofi');
  assert.equal(e.source, 'live');
  assert.equal(e.chatJid, GROUP);
});

test('replies remember what they answered; timestamps may be Long objects', () => {
  const [e] = eventsFrom(wrap(
    { extendedTextMessage: { text: 'yes', contextInfo: { stanzaId: 'ORIG' } } },
    { messageTimestamp: { toNumber: () => 1_800_000_500 } },
  ));
  assert.equal(e.quotedId, 'ORIG');
  assert.equal(e.ts, 1_800_000_500);
});

test('media keeps kind and caption but no file', () => {
  assert.deepEqual(describeBody({ imageMessage: { caption: 'look' } }), { kind: 'image', text: 'look', meta: '' });
  assert.deepEqual(describeBody({ audioMessage: { ptt: true, seconds: 12 } }), { kind: 'voice', text: '', meta: '12s' });
  assert.equal(describeBody({ documentMessage: { fileName: 'notes.pdf', caption: 'slides' } }).meta, 'notes.pdf');
  assert.equal(describeBody({ stickerMessage: {} }).kind, 'sticker');
});

test('view-once and ephemeral wrappers are opened', () => {
  const [e] = eventsFrom(wrap({ ephemeralMessage: { message: { conversation: 'disappearing' } } }));
  assert.equal(e.text, 'disappearing');
});

test('reactions and key exchanges are not recorded', () => {
  assert.deepEqual(eventsFrom(wrap({ reactionMessage: { text: '👍' } })), []);
  assert.deepEqual(eventsFrom(wrap({ senderKeyDistributionMessage: {} })), []);
});

test('an edit becomes an edit event pointing at the original', () => {
  const [e] = eventsFrom(wrap({
    protocolMessage: { type: 14, key: { id: 'ORIG' }, editedMessage: { conversation: 'new text' }, timestampMs: 1_800_000_090_000 },
  }));
  assert.equal(e.type, 'edit');
  assert.equal(e.msgId, 'ORIG');
  assert.equal(e.text, 'new text');
  assert.equal(e.ts, 1_800_000_090);
});

test('delete for everyone becomes a delete event, by name or number', () => {
  for (const type of [0, 'REVOKE']) {
    const [e] = eventsFrom(wrap({ protocolMessage: { type, key: { id: 'ORIG' } } }));
    assert.equal(e.type, 'delete');
    assert.equal(e.msgId, 'ORIG');
  }
});

test('a delete reported as a message update is recognised', () => {
  const e = deleteFromUpdate({ key: { remoteJid: GROUP, id: 'ORIG', participant: '233200000001@s.whatsapp.net' }, update: { messageStubType: 1 } });
  assert.equal(e.type, 'delete');
  assert.equal(e.msgId, 'ORIG');
  assert.equal(deleteFromUpdate({ key: { remoteJid: GROUP, id: 'X' }, update: { status: 3 } }), null);
});

test('messages caught up after being offline are labelled', () => {
  assert.equal(eventsFrom(wrap({ conversation: 'x' }), 'append')[0].source, 'sync');
});

test('the alternate id is kept when WhatsApp provides one', () => {
  const s = senderOf(wrap({ conversation: 'x' }, { key: key({ participant: '9988@lid', participantAlt: '233200000009:3@s.whatsapp.net' }) }));
  assert.deepEqual(s, { id: '9988@lid', alt: '233200000009@s.whatsapp.net', name: 'Kofi' });
});

test('messages with no body or no timestamp are skipped', () => {
  assert.deepEqual(eventsFrom({ key: key(), message: null }), []);
  assert.deepEqual(eventsFrom(wrap({ conversation: 'x' }, { messageTimestamp: 0 })), []);
});
