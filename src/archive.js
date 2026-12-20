/**
 * The archive: an append-only, hash-chained log of everything said in a group.
 *
 * One table, `events`, holds three kinds of row:
 *   msg    a message as first seen
 *   edit   a later version of a message's text
 *   delete "delete for everyone" (the original `msg` row is kept)
 *
 * Rows are never updated or deleted (triggers abort both). Every row stores the
 * hash of the previous row in the same chat, so changing or removing an old row
 * breaks every hash after it. The chain only proves something to other people
 * if its latest hash is published somewhere you can't edit: that is what the
 * nightly checkpoint posted into the group is for.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';

export const GENESIS = '0'.repeat(64);

const SCHEMA = `
CREATE TABLE IF NOT EXISTS events (
  seq         INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_jid    TEXT NOT NULL,
  msg_id      TEXT NOT NULL,
  type        TEXT NOT NULL CHECK (type IN ('msg', 'edit', 'delete')),
  sender_id   TEXT NOT NULL,
  sender_alt  TEXT NOT NULL DEFAULT '',
  sender_name TEXT NOT NULL DEFAULT '',
  ts          INTEGER NOT NULL,
  recorded_at INTEGER NOT NULL,
  kind        TEXT NOT NULL DEFAULT 'text',
  text        TEXT NOT NULL DEFAULT '',
  meta        TEXT NOT NULL DEFAULT '',
  quoted_id   TEXT NOT NULL DEFAULT '',
  source      TEXT NOT NULL,
  prev_hash   TEXT NOT NULL,
  hash        TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS events_dedupe ON events (chat_jid, msg_id, type, ts);
CREATE INDEX IF NOT EXISTS events_chat_seq ON events (chat_jid, seq);
CREATE INDEX IF NOT EXISTS events_chat_ts ON events (chat_jid, ts);
CREATE INDEX IF NOT EXISTS events_chat_sender ON events (chat_jid, sender_id, ts);

CREATE TABLE IF NOT EXISTS names (
  sender_id  TEXT NOT NULL,
  name       TEXT NOT NULL,
  first_seen INTEGER NOT NULL,
  last_seen  INTEGER NOT NULL,
  PRIMARY KEY (sender_id, name)
);

CREATE TABLE IF NOT EXISTS checkpoints (
  chat_jid  TEXT NOT NULL,
  day       TEXT NOT NULL,
  events    INTEGER NOT NULL,
  head_seq  INTEGER NOT NULL,
  head_hash TEXT NOT NULL,
  posted_at INTEGER NOT NULL,
  PRIMARY KEY (chat_jid, day)
);

CREATE VIRTUAL TABLE IF NOT EXISTS events_fts USING fts5(
  text, content='events', content_rowid='seq', tokenize='unicode61 remove_diacritics 2'
);
CREATE TRIGGER IF NOT EXISTS events_fts_insert AFTER INSERT ON events BEGIN
  INSERT INTO events_fts (rowid, text) VALUES (new.seq, new.text);
END;
CREATE TRIGGER IF NOT EXISTS events_no_update BEFORE UPDATE ON events BEGIN
  SELECT RAISE(ABORT, 'events is append-only');
END;
CREATE TRIGGER IF NOT EXISTS events_no_delete BEFORE DELETE ON events BEGIN
  SELECT RAISE(ABORT, 'events is append-only');
END;
`;

/** The exact fields a row's hash covers, in a fixed order. */
export function hashEvent(prev, e) {
  return createHash('sha256')
    .update(JSON.stringify([
      prev, e.chat_jid, e.msg_id, e.type, e.sender_id, e.sender_alt, e.sender_name,
      e.ts, e.recorded_at, e.kind, e.text, e.meta, e.quoted_id, e.source,
    ]))
    .digest('hex');
}

const likeEscape = (s) => String(s).replace(/[\\%_]/g, (c) => `\\${c}`);

/**
 * Turn what a person typed into a safe FTS5 query: every word must appear,
 * words are matched as whole tokens. Returns '' when there is nothing to match.
 */
export function ftsQuery(keyword) {
  // Split exactly where FTS5's tokenizer does (anything that isn't a letter or
  // digit), so "don't" becomes "don" + "t" and matches how it was indexed.
  const tokens = String(keyword ?? '').split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  return tokens.map((t) => `"${t.replace(/"/g, '""')}"`).join(' ');
}

export function openArchive(file = ':memory:') {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('busy_timeout = 5000');
  db.exec(SCHEMA);

  const lastHash = db.prepare('SELECT hash FROM events WHERE chat_jid = ? ORDER BY seq DESC LIMIT 1');
  const hasDelete = db.prepare("SELECT 1 FROM events WHERE chat_jid = ? AND msg_id = ? AND type = 'delete' LIMIT 1");
  const insert = db.prepare(`
    INSERT OR IGNORE INTO events
      (chat_jid, msg_id, type, sender_id, sender_alt, sender_name, ts, recorded_at, kind, text, meta, quoted_id, source, prev_hash, hash)
    VALUES
      (@chat_jid, @msg_id, @type, @sender_id, @sender_alt, @sender_name, @ts, @recorded_at, @kind, @text, @meta, @quoted_id, @source, @prev_hash, @hash)`);
  const touchName = db.prepare(`
    INSERT INTO names (sender_id, name, first_seen, last_seen) VALUES (?, ?, ?, ?)
    ON CONFLICT (sender_id, name) DO UPDATE SET last_seen = MAX(last_seen, excluded.last_seen)`);

  const appendTx = db.transaction((e) => {
    if (e.type === 'delete' && hasDelete.get(e.chat_jid, e.msg_id)) return null;
    const prev = lastHash.get(e.chat_jid)?.hash ?? GENESIS;
    const row = { ...e, prev_hash: prev };
    row.hash = hashEvent(prev, row);
    const info = insert.run(row);
    if (!info.changes) return null; // already recorded (redelivery)
    if (row.sender_name) touchName.run(row.sender_id, row.sender_name, row.ts, row.ts);
    return { seq: Number(info.lastInsertRowid), hash: row.hash };
  });

  /**
   * Append one event. Returns { seq, hash }, or null when it was already there.
   * `e` uses camelCase: chatJid, msgId, type, senderId, senderAlt, senderName,
   * ts, kind, text, meta, quotedId, source.
   */
  function record(e) {
    return appendTx.immediate({
      chat_jid: e.chatJid,
      msg_id: e.msgId,
      type: e.type ?? 'msg',
      sender_id: e.senderId,
      sender_alt: e.senderAlt ?? '',
      sender_name: e.senderName ?? '',
      ts: Math.floor(e.ts),
      recorded_at: Math.floor(e.recordedAt ?? Date.now() / 1000),
      kind: e.kind ?? 'text',
      text: e.text ?? '',
      meta: e.meta ?? '',
      quoted_id: e.quotedId ?? '',
      source: e.source ?? 'live',
    });
  }

  // --- Finding people -------------------------------------------------------

  /**
   * Who in this chat is "Kofi", "@233200000000" or one of these JIDs? Returns
   * { senderIds: [...], names: [...] }. Names are matched against every name
   * the person has ever used, so a renamed person is still found.
   */
  function findPeople(chatJid, { jids = [], name = '' } = {}) {
    const found = new Set();
    const idFor = db.prepare(
      'SELECT DISTINCT sender_id FROM events WHERE chat_jid = ? AND (sender_id = ? OR sender_alt = ?)',
    );
    for (const jid of jids) for (const r of idFor.all(chatJid, jid, jid)) found.add(r.sender_id);

    const wanted = String(name ?? '').replace(/^@/, '').trim();
    if (wanted) {
      const digits = wanted.replace(/\D/g, '');
      if (digits.length >= 6 && digits.length >= wanted.replace(/[\s+()-]/g, '').length) {
        const byNumber = db.prepare(`
          SELECT DISTINCT sender_id FROM events
          WHERE chat_jid = ? AND (sender_id LIKE ? ESCAPE '\\' OR sender_alt LIKE ? ESCAPE '\\')`);
        for (const r of byNumber.all(chatJid, `${digits}%`, `${digits}%`)) found.add(r.sender_id);
      } else {
        const byName = db.prepare(`
          SELECT DISTINCT n.sender_id FROM names n
          WHERE n.name LIKE ? ESCAPE '\\'
            AND EXISTS (SELECT 1 FROM events e WHERE e.chat_jid = ? AND e.sender_id = n.sender_id)`);
        for (const r of byName.all(`%${likeEscape(wanted)}%`, chatJid)) found.add(r.sender_id);
      }
    }

    // The same person can show up under a phone JID and a LID: join them
    // through the alternate id stored with each message.
    if (found.size) {
      const alts = db.prepare('SELECT DISTINCT sender_id, sender_alt FROM events WHERE chat_jid = ? AND sender_id = ?');
      const joined = db.prepare('SELECT DISTINCT sender_id FROM events WHERE chat_jid = ? AND (sender_id = ? OR sender_alt = ?)');
      for (const id of [...found]) {
        for (const row of alts.all(chatJid, id)) {
          if (!row.sender_alt) continue;
          for (const r of joined.all(chatJid, row.sender_alt, id)) found.add(r.sender_id);
        }
      }
    }

    const senderIds = [...found];
    const nameRows = senderIds.length
      ? db.prepare(`SELECT name, MAX(last_seen) AS seen FROM names WHERE sender_id IN (${senderIds.map(() => '?').join(',')}) GROUP BY name ORDER BY seen DESC`).all(...senderIds)
      : [];
    return { senderIds, names: nameRows.map((r) => r.name) };
  }

  // --- Reading messages -----------------------------------------------------

  /**
   * Messages in a chat, oldest first. Each carries its edit history and, if it
   * was deleted for everyone, when. A keyword matches the original text and any
   * edited version. `from` / `to` are epoch seconds (to is exclusive). When
   * there are more than `limit`, `newest` keeps the latest ones instead of the
   * earliest (still returned oldest first). Returns { messages, total }.
   */
  function messagesFor({ chatJid, senderIds = null, from = 0, to = 8_640_000_000_000, keyword = '', limit = 60, newest = false }) {
    const where = ["e.chat_jid = @chat", "e.type = 'msg'", 'e.ts >= @from', 'e.ts < @to'];
    const params = { chat: chatJid, from, to };
    if (senderIds) {
      if (!senderIds.length) return { messages: [], total: 0 };
      where.push(`e.sender_id IN (${senderIds.map((_, i) => `@s${i}`).join(',')})`);
      senderIds.forEach((id, i) => { params[`s${i}`] = id; });
    }
    const match = ftsQuery(keyword);
    if (match) {
      where.push(`e.msg_id IN (
        SELECT m.msg_id FROM events m
        WHERE m.chat_jid = @chat AND m.seq IN (SELECT rowid FROM events_fts WHERE events_fts MATCH @match))`);
      params.match = match;
    }
    const clause = where.join(' AND ');
    const total = db.prepare(`SELECT COUNT(*) AS c FROM events e WHERE ${clause}`).get(params).c;
    const messages = db.prepare(`
      SELECT e.seq, e.msg_id, e.ts, e.sender_id, e.sender_name, e.kind, e.text, e.meta, e.source,
        (SELECT x.ts FROM events x WHERE x.chat_jid = e.chat_jid AND x.msg_id = e.msg_id AND x.type = 'delete' LIMIT 1) AS deleted_ts
      FROM events e WHERE ${clause} ORDER BY e.ts ${newest ? 'DESC' : 'ASC'}, e.seq ${newest ? 'DESC' : 'ASC'} LIMIT @limit`).all({ ...params, limit });
    if (newest) messages.reverse();

    if (messages.length) {
      const ids = messages.map((m) => m.msg_id);
      const edits = db.prepare(`
        SELECT msg_id, ts, text FROM events
        WHERE chat_jid = ? AND type = 'edit' AND msg_id IN (${ids.map(() => '?').join(',')})
        ORDER BY ts, seq`).all(chatJid, ...ids);
      const byId = new Map();
      for (const ed of edits) {
        if (!byId.has(ed.msg_id)) byId.set(ed.msg_id, []);
        byId.get(ed.msg_id).push({ ts: ed.ts, text: ed.text });
      }
      for (const m of messages) m.edits = byId.get(m.msg_id) ?? [];
    }
    return { messages, total };
  }

  // --- Integrity ------------------------------------------------------------

  /** Recompute every hash. Returns { ok, chats, events, problems: [...] }. */
  function verify(chatJid = null) {
    const sql = `SELECT * FROM events ${chatJid ? 'WHERE chat_jid = ?' : ''} ORDER BY chat_jid, seq`;
    const rows = chatJid ? db.prepare(sql).iterate(chatJid) : db.prepare(sql).iterate();
    const problems = [];
    const seen = new Set();
    const hashAt = new Map();
    let events = 0;
    let curChat = null;
    let prev = GENESIS;
    for (const row of rows) {
      if (row.chat_jid !== curChat) {
        curChat = row.chat_jid;
        prev = GENESIS;
        seen.add(curChat);
      }
      events += 1;
      if (row.prev_hash !== prev) {
        problems.push({ chat: row.chat_jid, seq: row.seq, reason: 'prev_hash does not match the previous row (a row was removed or reordered)' });
        prev = row.hash; // keep going so every break is reported once
      } else if (hashEvent(prev, row) !== row.hash) {
        problems.push({ chat: row.chat_jid, seq: row.seq, reason: 'row content does not match its hash (it was edited)' });
        prev = row.hash;
      } else {
        prev = row.hash;
      }
      hashAt.set(row.seq, row.hash);
    }
    const cps = db.prepare(`SELECT * FROM checkpoints ${chatJid ? 'WHERE chat_jid = ?' : ''}`).all(...(chatJid ? [chatJid] : []));
    for (const cp of cps) {
      const actual = hashAt.get(cp.head_seq);
      if (actual !== cp.head_hash) {
        problems.push({ chat: cp.chat_jid, seq: cp.head_seq, reason: `checkpoint of ${cp.day} does not match the chain` });
      }
    }
    return { ok: problems.length === 0, chats: seen.size, events, problems };
  }

  /** Where the chain for a chat stands right now. */
  function head(chatJid) {
    const row = db.prepare('SELECT COUNT(*) AS events, MAX(seq) AS seq FROM events WHERE chat_jid = ?').get(chatJid);
    if (!row.events) return { events: 0, seq: 0, hash: GENESIS };
    return { events: row.events, seq: row.seq, hash: lastHash.get(chatJid).hash };
  }

  function saveCheckpoint(chatJid, day, postedAt = Math.floor(Date.now() / 1000)) {
    const h = head(chatJid);
    if (!h.events) return null;
    db.prepare(`
      INSERT OR IGNORE INTO checkpoints (chat_jid, day, events, head_seq, head_hash, posted_at)
      VALUES (?, ?, ?, ?, ?, ?)`).run(chatJid, day, h.events, h.seq, h.hash, postedAt);
    return db.prepare('SELECT * FROM checkpoints WHERE chat_jid = ? AND day = ?').get(chatJid, day);
  }

  /** Earliest time the bot itself saw a message in this chat (null if never). */
  const firstLiveTs = (chatJid) =>
    db.prepare("SELECT MIN(ts) AS t FROM events WHERE chat_jid = ? AND type = 'msg' AND source != 'import'").get(chatJid).t ?? null;

  const hasCheckpoint = (chatJid, day) => Boolean(db.prepare('SELECT 1 FROM checkpoints WHERE chat_jid = ? AND day = ?').get(chatJid, day));
  const chatJids = () => db.prepare('SELECT DISTINCT chat_jid FROM events').all().map((r) => r.chat_jid);

  function stats(chatJid) {
    const row = db.prepare(`
      SELECT
        SUM(type = 'msg') AS messages, SUM(type = 'edit') AS edits, SUM(type = 'delete') AS deletes,
        MIN(CASE WHEN type = 'msg' THEN ts END) AS first_ts, MAX(CASE WHEN type = 'msg' THEN ts END) AS last_ts,
        COUNT(DISTINCT sender_id) AS people,
        SUM(source = 'import') AS imported
      FROM events WHERE chat_jid = ?`).get(chatJid);
    return {
      messages: row.messages ?? 0,
      edits: row.edits ?? 0,
      deletes: row.deletes ?? 0,
      firstTs: row.first_ts ?? 0,
      lastTs: row.last_ts ?? 0,
      people: row.people ?? 0,
      imported: row.imported ?? 0,
    };
  }

  return { db, record, findPeople, messagesFor, verify, head, saveCheckpoint, hasCheckpoint, firstLiveTs, chatJids, stats, close: () => db.close() };
}
