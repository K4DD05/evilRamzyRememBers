/**
 * One-time history import: pick ONE group's messages out of a WhatsApp history
 * sync and turn them into archive events. Everything from other chats is
 * counted and dropped; it is never stored.
 *
 * This is pure logic (no network, no disk) so it can be tested. The socket
 * part lives in history-cli.js.
 */
import { eventsFrom } from './capture.js';
import { normJid, toSeconds } from './util.js';

/** Names people use for themselves (preferred), then names saved on the phone. */
export function buildNameBook(contacts = [], book = new Map()) {
  for (const c of contacts) {
    const name = String(c.notify || c.name || c.verifiedName || '').trim();
    if (!name) continue;
    for (const id of [c.id, c.lid, c.phoneNumber]) {
      if (id) book.set(normJid(id), name);
    }
  }
  return book;
}

/** lid <-> phone JID pairs, in both directions. */
export function buildIdMap(mappings = [], map = new Map()) {
  for (const m of mappings) {
    if (!m?.lid || !m?.pn) continue;
    map.set(normJid(m.lid), normJid(m.pn));
    map.set(normJid(m.pn), normJid(m.lid));
  }
  return map;
}

/** Fill a missing display name and alternate id from what the sync has told us so far. */
export function fillIdentity(event, names, ids) {
  if (!event.senderAlt) event.senderAlt = ids.get(event.senderId) ?? '';
  if (!event.senderName) event.senderName = names.get(event.senderId) ?? names.get(event.senderAlt) ?? '';
  return event;
}

/**
 * @param messages  WAMessage[] from one `messaging-history.set` event
 * @param chatJid   the group to keep
 * @param names     Map from buildNameBook
 * @param ids       Map from buildIdMap
 * @param me        { pn, lid, name }: the linked account, whose own messages arrive with no sender
 * @returns { events, seen, kept, oldest }  `oldest` is the earliest kept raw message (for asking for older ones)
 */
export function pickGroupEvents({ messages, chatJid, names = new Map(), ids = new Map(), me = {} }) {
  const events = [];
  let kept = 0;
  let oldest = null;
  for (const raw of messages ?? []) {
    if (raw?.key?.remoteJid !== chatJid || !raw.message) continue;
    let msg = raw;
    if (raw.key.fromMe) {
      // Messages sent from the linked account carry no participant: it is "me".
      msg = {
        ...raw,
        key: { ...raw.key, participant: me.pn || me.lid, participantAlt: me.pn ? me.lid : '' },
        pushName: raw.pushName || me.name || '',
      };
    }
    for (const event of eventsFrom(msg, 'history')) {
      fillIdentity(event, names, ids);
      events.push(event);
      if (event.type === 'msg') {
        kept += 1;
        const ts = toSeconds(raw.messageTimestamp);
        if (!oldest || ts < oldest.ts) oldest = { key: raw.key, ts };
      }
    }
  }
  return { events, seen: (messages ?? []).length, kept, oldest };
}
