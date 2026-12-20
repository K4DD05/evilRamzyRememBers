/** WhatsApp message helpers: JIDs, unwrapping, text, quotes, mentions. */
import { normalizeNumber } from './config.js';

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function isGroupJid(jid) {
  return typeof jid === 'string' && jid.endsWith('@g.us');
}

/** "233200000000:12@s.whatsapp.net" -> "233200000000" */
export function jidDigits(jid) {
  if (!jid) return '';
  return normalizeNumber(String(jid).split('@')[0].split(':')[0]);
}

/** "233200000000:12@s.whatsapp.net" -> "233200000000@s.whatsapp.net" (device part dropped). */
export function normJid(jid) {
  if (!jid) return '';
  const [user, server] = String(jid).split('@');
  return `${user.split(':')[0]}${server ? `@${server}` : ''}`;
}

/**
 * Every identifier WhatsApp may have used for a message's sender. WhatsApp is
 * moving from phone-number JIDs to opaque LIDs, and Baileys exposes the phone
 * form in different fields, so matching compares against the whole set.
 */
export function senderIdentifiers(msg) {
  const key = msg?.key ?? {};
  const candidates = [
    key.participant,
    key.participantAlt,
    key.participantPn,
    key.senderPn,
    key.remoteJidAlt,
    isGroupJid(key.remoteJid) ? null : key.remoteJid,
    msg?.participant,
  ];
  const out = new Set();
  for (const c of candidates) {
    const d = jidDigits(c);
    if (d) out.add(d);
  }
  return [...out];
}

/** Peel off ephemeral / view-once / edited wrappers. */
export function unwrapMessage(m) {
  let curr = m;
  for (let i = 0; i < 8 && curr && typeof curr === 'object'; i += 1) {
    const next =
      curr.ephemeralMessage?.message ||
      curr.viewOnceMessage?.message ||
      curr.viewOnceMessageV2?.message ||
      curr.viewOnceMessageV2Extension?.message ||
      curr.documentWithCaptionMessage?.message ||
      curr.editedMessage?.message?.protocolMessage?.editedMessage;
    if (!next) break;
    curr = next;
  }
  return curr || {};
}

export function messageText(msg) {
  const m = unwrapMessage(msg?.message ?? msg);
  return String(
    m.conversation ||
      m.extendedTextMessage?.text ||
      m.imageMessage?.caption ||
      m.videoMessage?.caption ||
      m.documentMessage?.caption ||
      '',
  ).trim();
}

export function contextInfoOf(msg) {
  const m = unwrapMessage(msg?.message ?? msg);
  return (
    m.extendedTextMessage?.contextInfo ||
    m.imageMessage?.contextInfo ||
    m.videoMessage?.contextInfo ||
    m.documentMessage?.contextInfo ||
    m.audioMessage?.contextInfo ||
    m.stickerMessage?.contextInfo ||
    null
  );
}

export function mentionedJids(msg) {
  return contextInfoOf(msg)?.mentionedJid ?? [];
}

/** WhatsApp timestamps arrive as numbers, numeric strings or Long objects. */
export function toSeconds(t) {
  if (t && typeof t === 'object' && typeof t.toNumber === 'function') return t.toNumber();
  const n = Number(t);
  return Number.isFinite(n) ? n : 0;
}

export function truncate(text, max) {
  const s = String(text ?? '');
  return s.length <= max ? s : `${s.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

/** Does `text` contain any alias as a whole word (case-insensitive)? */
export function callsBotByName(text, aliases) {
  const lower = String(text ?? '').toLowerCase();
  return aliases.some((alias) => {
    const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(^|[^\\p{L}\\p{N}])${escaped}($|[^\\p{L}\\p{N}])`, 'u').test(lower);
  });
}
