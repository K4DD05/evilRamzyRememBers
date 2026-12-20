/**
 * Import a WhatsApp "Export chat" text file into the archive, so history from
 * before the bot joined can be searched too.
 *
 * Imported rows are marked source = 'import' and shown as [imported]: an export
 * is a text file anyone could have edited, so it is weaker evidence than
 * something the bot saw live. The export only has the names saved on the
 * exporting phone, not WhatsApp IDs, so imported people are matched by name.
 */
import { createHash } from 'node:crypto';
import { toEpoch } from './timeutil.js';

// "12/12/2026, 14:03 - Kofi: hi"   (Android)
// "[12/12/2026, 14:03:21] Kofi: hi" (iPhone)
const LINE = /^\[?(\d{1,4})[/.\-](\d{1,2})[/.\-](\d{1,4}),?\s+(\d{1,2})[:.](\d{2})(?:[:.](\d{2}))?\s*([ap])?\.?m?\.?\]?\s*(?:[-–]\s+)?(.*)$/i;
const MEDIA = /^(?:<?media omitted>?|<?(?:image|video|audio|sticker|gif|document|contact card)s? omitted>?|<attached: .*>)$/i;

const clean = (s) => s.replace(/[\u200e\u200f\u202a-\u202e]/g, '').replace(/[\u202f\u00a0]/g, ' ');

/**
 * Parse an export. `order` is "dmy", "mdy" or "auto" (guessed from the dates;
 * dmy when they can't tell). Returns { messages, skipped, order }.
 */
export function parseExport(raw, { order = 'auto', offsetMin = 0 } = {}) {
  const lines = clean(String(raw)).split(/\r?\n/);
  const entries = [];
  let sawFirstOver12 = false;
  let sawSecondOver12 = false;
  let skipped = 0;
  let current = null;

  for (const line of lines) {
    const m = LINE.exec(line);
    if (m) {
      const [, a, b, c, hh, mm, ss, ap, rest] = m;
      const sep = rest.indexOf(': ');
      if (sep <= 0) { // a system line: "Messages are end-to-end encrypted", "X joined", ...
        current = null;
        skipped += 1;
        continue;
      }
      if (c.length === 4 || a.length <= 2) { // a real date, not a time that looks like one
        if (Number(a) > 12 && a.length <= 2) sawFirstOver12 = true;
        if (Number(b) > 12) sawSecondOver12 = true;
      }
      current = { parts: { a, b, c, hh: Number(hh), mm: Number(mm), ss: Number(ss ?? 0), ap: ap?.toLowerCase() }, name: rest.slice(0, sep).trim(), text: rest.slice(sep + 2) };
      entries.push(current);
    } else if (current) {
      current.text += `\n${line}`; // a multi-line message
    }
  }

  const chosen = order === 'dmy' || order === 'mdy' ? order : sawSecondOver12 && !sawFirstOver12 ? 'mdy' : 'dmy';
  const messages = [];
  for (const e of entries) {
    const { a, b, c, hh, mm, ss, ap } = e.parts;
    let y;
    let mo;
    let d;
    if (a.length === 4) [y, mo, d] = [Number(a), Number(b), Number(c)];
    else {
      y = Number(c.length === 2 ? `20${c}` : c);
      [d, mo] = chosen === 'dmy' ? [Number(a), Number(b)] : [Number(b), Number(a)];
    }
    let h = hh;
    if (ap === 'p' && h < 12) h += 12;
    if (ap === 'a' && h === 12) h = 0;
    if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mm > 59) { skipped += 1; continue; }
    const date = `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    const ts = toEpoch(date, `${String(h).padStart(2, '0')}:${String(mm).padStart(2, '0')}`, offsetMin) + ss;
    const text = e.text.trim();
    messages.push({ ts, name: e.name, text, media: MEDIA.test(text) });
  }
  return { messages, skipped, order: chosen };
}

/**
 * Add parsed messages to the archive. Re-importing the same file adds nothing
 * (ids come from the content). Messages from after the bot started recording
 * the chat are skipped so nothing is stored twice.
 */
export function importInto(archive, chatJid, parsed, { now = Math.floor(Date.now() / 1000) } = {}) {
  const cutoff = archive.firstLiveTs(chatJid);
  const seen = new Map();
  let added = 0;
  let duplicates = 0;
  let overlap = 0;
  for (const m of parsed.messages) {
    if (cutoff !== null && m.ts >= cutoff) { overlap += 1; continue; }
    const base = `${chatJid}|${m.ts}|${m.name}|${m.text}`;
    const n = (seen.get(base) ?? 0) + 1; // "ok" sent twice in one minute stays two messages
    seen.set(base, n);
    const msgId = `import:${createHash('sha1').update(`${base}|${n}`).digest('hex').slice(0, 24)}`;
    const res = archive.record({
      chatJid, msgId, type: 'msg', senderId: `import:${m.name}`, senderName: m.name,
      ts: m.ts, recordedAt: now, kind: m.media ? 'other' : 'text', text: m.media ? '' : m.text, meta: m.media ? 'media' : '', source: 'import',
    });
    if (res) added += 1; else duplicates += 1;
  }
  return { added, duplicates, overlap, skipped: parsed.skipped, order: parsed.order };
}
