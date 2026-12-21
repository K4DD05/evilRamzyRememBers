/**
 * Turn a raw Baileys message into archive events.
 *
 * Text is stored as sent. Media is NOT stored: only that it was sent (kind),
 * its caption, and a little metadata (file name, length), because photos and
 * voice notes are what would fill the disk.
 */
import { contextInfoOf, normJid, toSeconds, unwrapMessage } from './util.js';

const EDIT = new Set([14, 'MESSAGE_EDIT']);
const REVOKE = new Set([0, 'REVOKE']);

/** { kind, text, meta } for a message body, or null if it isn't worth recording (reactions, key exchanges). */
export function describeBody(message) {
  const m = unwrapMessage(message);
  if (!m || typeof m !== 'object') return null;

  if (m.conversation) return { kind: 'text', text: String(m.conversation), meta: '' };
  if (m.extendedTextMessage) return { kind: 'text', text: String(m.extendedTextMessage.text ?? ''), meta: '' };
  if (m.imageMessage) return { kind: 'image', text: String(m.imageMessage.caption ?? ''), meta: '' };
  if (m.videoMessage) {
    return { kind: m.videoMessage.gifPlayback ? 'gif' : 'video', text: String(m.videoMessage.caption ?? ''), meta: seconds(m.videoMessage.seconds) };
  }
  if (m.audioMessage) return { kind: m.audioMessage.ptt ? 'voice' : 'audio', text: '', meta: seconds(m.audioMessage.seconds) };
  if (m.stickerMessage) return { kind: 'sticker', text: '', meta: '' };
  if (m.documentMessage) {
    return { kind: 'document', text: String(m.documentMessage.caption ?? ''), meta: String(m.documentMessage.fileName ?? m.documentMessage.title ?? '') };
  }
  const poll = m.pollCreationMessage || m.pollCreationMessageV2 || m.pollCreationMessageV3;
  if (poll) {
    const options = (poll.options ?? []).map((o) => o.optionName).filter(Boolean).join(' | ');
    return { kind: 'poll', text: [poll.name, options].filter(Boolean).join(' — '), meta: '' };
  }
  if (m.contactMessage) return { kind: 'contact', text: String(m.contactMessage.displayName ?? ''), meta: '' };
  if (m.contactsArrayMessage) return { kind: 'contact', text: String(m.contactsArrayMessage.displayName ?? ''), meta: '' };
  if (m.locationMessage || m.liveLocationMessage) {
    const loc = m.locationMessage || m.liveLocationMessage;
    return { kind: 'location', text: String(loc.name || loc.address || ''), meta: '' };
  }

  // Not content: reactions, edits/revokes (handled elsewhere), key exchanges.
  const keys = Object.keys(m).filter((k) => !['messageContextInfo', 'senderKeyDistributionMessage'].includes(k));
  if (!keys.length) return null;
  if (keys.every((k) => ['reactionMessage', 'protocolMessage', 'pollUpdateMessage', 'encReactionMessage', 'keepInChatMessage'].includes(k))) return null;
  return { kind: 'other', text: '', meta: keys[0] };
}

function seconds(n) {
  const v = Number(n);
  return v > 0 ? `${v}s` : '';
}

/** Who sent it: { id, alt, name }. `id` is the JID WhatsApp delivered it under, `alt` the other form if known. */
export function senderOf(msg) {
  const key = msg?.key ?? {};
  const group = typeof key.remoteJid === 'string' && key.remoteJid.endsWith('@g.us');
  const primary = group ? key.participant : key.remoteJid;
  const alt = group ? (key.participantAlt || key.participantPn || key.senderPn) : key.remoteJidAlt;
  return { id: normJid(primary), alt: normJid(alt), name: String(msg?.pushName ?? '').trim() };
}

/**
 * Everything the archive should record for one incoming message: an array of
 * events (usually one). `type` is Baileys' upsert type: "notify" for live
 * delivery, "append" for messages caught up from while the bot was offline.
 */
export function eventsFrom(msg, upsertType = 'notify') {
  const chatJid = msg?.key?.remoteJid;
  if (!chatJid || !msg.message) return [];
  const sender = senderOf(msg);
  if (!sender.id) return [];
  const ts = toSeconds(msg.messageTimestamp);
  if (!ts) return [];
  // live: delivered as it happened; sync: caught up after being offline; history: copied from a phone's history.
  const source = upsertType === 'notify' ? 'live' : upsertType === 'history' ? 'history' : 'sync';
  const base = { chatJid, senderId: sender.id, senderAlt: sender.alt, senderName: sender.name, ts, source };

  const proto = msg.message.protocolMessage ?? msg.message.editedMessage?.message?.protocolMessage;
  if (proto) {
    if (EDIT.has(proto.type) && proto.editedMessage && proto.key?.id) {
      const body = describeBody(proto.editedMessage);
      if (!body) return [];
      const editedAt = proto.timestampMs ? Math.floor(toSeconds(proto.timestampMs) / 1000) : ts;
      return [{ ...base, type: 'edit', msgId: proto.key.id, ts: editedAt || ts, kind: body.kind, text: body.text, meta: body.meta }];
    }
    if (REVOKE.has(proto.type) && proto.key?.id) {
      // `sender` here is whoever deleted it (an admin can delete someone else's message).
      return [{ ...base, type: 'delete', msgId: proto.key.id, kind: 'text', text: '' }];
    }
    return [];
  }

  const body = describeBody(msg.message);
  if (!body) return [];
  const ctx = contextInfoOf(msg);
  return [{ ...base, type: 'msg', msgId: msg.key.id, kind: body.kind, text: body.text, meta: body.meta, quotedId: ctx?.stanzaId ?? '' }];
}

/** A delete reported through Baileys' `messages.update` instead of an upsert. */
export function deleteFromUpdate(update) {
  const key = update?.key;
  const stub = update?.update?.messageStubType;
  const isRevoke = stub === 1 || stub === 'REVOKE';
  if (!isRevoke || !key?.id || !key.remoteJid) return null;
  const group = key.remoteJid.endsWith('@g.us');
  return {
    chatJid: key.remoteJid,
    msgId: key.id,
    type: 'delete',
    senderId: normJid(group ? key.participant : key.remoteJid) || 'unknown',
    senderAlt: normJid(key.participantAlt || key.participantPn),
    senderName: '',
    ts: Math.floor(Date.now() / 1000),
    kind: 'text',
    text: '',
    source: 'live',
  };
}
