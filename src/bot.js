/**
 * The bot's behaviour, separate from the WhatsApp socket so it can be tested
 * with fake messages: record everything first, then look at commands/questions.
 */
import { logger } from './logger.js';
import { deleteFromUpdate, eventsFrom } from './capture.js';
import { answer, chunk, parseCommandArgs, parseQuestion as parseQuestionWithModel } from './query.js';
import { dayKey, formatTs, minuteOfDay } from './timeutil.js';
import {
  callsBotByName,
  contextInfoOf,
  isGroupJid,
  jidDigits,
  mentionedJids,
  messageText,
  normJid,
  senderIdentifiers,
  toSeconds,
} from './util.js';

const STALE_REPLY_SEC = 120; // never answer a question older than this

/**
 * `whatsapp` needs: send, botNumbers, connectedAt, isConnected.
 * `parseQuestion` can be swapped for a fake in tests.
 */
export function createBot({ archive, whatsapp, config, parseQuestion = parseQuestionWithModel, now = () => Math.floor(Date.now() / 1000) }) {
  const nowSec = now;

  // --- Recording -----------------------------------------------------------------

  async function onMessages({ type, messages }) {
    for (const msg of messages) {
      if (msg.key?.fromMe || !msg.message) continue;
      const chatJid = msg.key?.remoteJid;
      if (!isGroupJid(chatJid)) continue; // groups only: DMs are never archived

      // Messages delivered after the bot was offline are labelled as such.
      const late = toSeconds(msg.messageTimestamp) < Math.floor(whatsapp.connectedAt() / 1000) - STALE_REPLY_SEC;
      const events = eventsFrom(msg, type === 'notify' && !late ? 'notify' : 'append');

      let isNew = false;
      for (const event of events) {
        try {
          const saved = archive.record(event);
          if (saved && event.type === 'msg') isNew = true;
        } catch (err) {
          logger.error({ err: err.message, chatJid, msgId: event.msgId }, 'could not record message');
        }
      }

      // Only a message that was just recorded, live, gets looked at for commands.
      if (!isNew || type !== 'notify' || late) continue;
      try {
        await handleMessage(msg, chatJid);
      } catch (err) {
        logger.error({ err: err.message, stack: err.stack }, 'handler failed');
      }
    }
  }

  function onUpdates(updates) {
    for (const update of updates) {
      const event = deleteFromUpdate(update);
      if (!event || !isGroupJid(event.chatJid)) continue;
      try {
        archive.record(event);
      } catch (err) {
        logger.error({ err: err.message }, 'could not record delete');
      }
    }
  }

  // --- Talking -------------------------------------------------------------------

  const rate = new Map(); // sender -> [timestamps]
  function allowed(sender) {
    const t = Date.now();
    const hits = (rate.get(sender) ?? []).filter((x) => t - x < config.queryRateWindowMs);
    if (hits.length >= config.queryRateLimit) {
      rate.set(sender, hits);
      return false;
    }
    hits.push(t);
    rate.set(sender, hits);
    return true;
  }

  async function reply(chatJid, text, quoted) {
    const parts = Array.isArray(text) ? text : chunk(text);
    for (let i = 0; i < parts.length; i += 1) {
      await whatsapp.send(chatJid, parts[i], i === 0 ? { quoted } : {});
    }
  }

  function isBotMention(jid) {
    return whatsapp.botNumbers().includes(jidDigits(jid));
  }

  /** Tagged, replied to, or called by name. */
  function addressesBot(msg, text) {
    if (mentionedJids(msg).some(isBotMention)) return true;
    const ctx = contextInfoOf(msg);
    if (ctx?.quotedMessage && isBotMention(ctx.participant)) return true;
    return callsBotByName(text, config.botAliases);
  }

  const noticeText = () =>
    [
      'heads up: this group is archived by this bot.',
      'it records every message sent here (text, captions, edits, "delete for everyone", who sent it and when). it keeps no photos, videos or voice notes, only the fact they were sent.',
      `${config.queryAccess === 'members' ? 'members' : 'admins'} can look things up with ${config.commandPrefix}history and ${config.commandPrefix}search, or by tagging the bot. every night it posts a checkpoint code so the log can't be quietly changed.`,
      "if you don't want to be recorded, leave the group.",
    ].join('\n\n');

  async function onJoinedGroup(chatJid) {
    if (config.announceOnJoin) await whatsapp.send(chatJid, noticeText());
  }

  const HELP = (p) =>
    [
      'what i do: i keep a log of this group so anyone can check who said what, and when.',
      '',
      `${p}history <name or @person> [date]   what someone said (date: 2026-12-12, today, yesterday, or "2026-12-01 to 2026-12-12")`,
      `${p}search <words> [date]   find messages containing words`,
      'or tag me and ask in plain words: "what did kofi say on friday about the exam"',
      `${p}status   what the archive holds for this group`,
      `${p}verify   (admin) check nothing in the log was altered`,
      `${p}notice   repost the recording notice`,
      `${p}id   show this group's id and yours`,
    ].join('\n');

  async function handleMessage(msg, chatJid) {
    const text = messageText(msg);
    if (!text) return;
    const ids = senderIdentifiers(msg);
    const isAdmin = ids.some((d) => config.adminNumbers.includes(d));
    const canQuery = isAdmin || config.queryAccess === 'members';
    const prefix = config.commandPrefix;
    const offsetMin = config.tzOffsetMinutes;

    // --- ! commands -------------------------------------------------------------
    if (text.startsWith(prefix)) {
      const [word, ...rest] = text.slice(prefix.length).trim().split(/\s+/);
      const command = word.toLowerCase();
      const args = rest.join(' ');

      if (command === 'help') return reply(chatJid, HELP(prefix), msg);
      if (command === 'id') {
        return reply(chatJid, `this group: ${chatJid}\nyou: ${ids.join(', ') || 'unknown'}\n(put your number or id in ADMIN_NUMBERS to be a bot admin)`, msg);
      }
      if (command === 'notice') {
        if (!isAdmin) return undefined;
        return reply(chatJid, noticeText());
      }
      if (command === 'verify') {
        if (!isAdmin) return undefined;
        const result = archive.verify();
        if (result.ok) return reply(chatJid, `chain intact: ${result.events} events across ${result.chats} chat${result.chats === 1 ? '' : 's'}, nothing altered or removed.`, msg);
        const lines = result.problems.slice(0, 5).map((p) => `seq ${p.seq}: ${p.reason}`);
        return reply(chatJid, `the log does NOT verify. ${result.problems.length} problem(s):\n${lines.join('\n')}`, msg);
      }
      if (command === 'status') {
        if (!canQuery) return undefined;
        return reply(chatJid, statusText(chatJid, offsetMin), msg);
      }
      if (command === 'history' || command === 'search') {
        if (!canQuery) return undefined;
        if (!allowed(ids[0] ?? 'unknown')) return reply(chatJid, 'slow down, too many questions. try again in a few minutes.', msg);
        const filter = parseCommandArgs(command, args, { nowSec: nowSec(), offsetMin });
        if (filter.error) return reply(chatJid, filter.error, msg);
        const mentions = mentionedJids(msg).filter((j) => !isBotMention(j)).map(normJid);
        if (command === 'history' && mentions.length) filter.person = null; // the @mention is the person
        return reply(chatJid, answer(archive, { chatJid, filter, mentionJids: mentions, offsetMin, maxLines: config.maxResultLines }), msg);
      }
      return undefined; // not ours
    }

    // --- A question in plain words ------------------------------------------------
    if (!addressesBot(msg, text)) return undefined;
    if (!canQuery) return undefined;
    if (!allowed(ids[0] ?? 'unknown')) return reply(chatJid, 'slow down, too many questions. try again in a few minutes.', msg);
    if (!config.llm.apiKey) {
      return reply(chatJid, `i can't read plain questions without an AI key (GEMINI_API_KEY or XAI_API_KEY). use ${prefix}history or ${prefix}search (${prefix}help shows how).`, msg);
    }

    // Swap "@2332..." for the person's name so the model sees who is meant.
    const mentions = mentionedJids(msg).filter((j) => !isBotMention(j)).map(normJid);
    let question = text;
    for (const jid of mentionedJids(msg)) {
      const digits = jidDigits(jid);
      const replacement = isBotMention(jid) ? '' : `@${archive.findPeople(chatJid, { jids: [normJid(jid)] }).names[0] ?? digits}`;
      question = question.split(`@${digits}`).join(replacement);
    }
    for (const alias of config.botAliases) question = question.replace(new RegExp(`\\b${alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'gi'), '');
    question = question.replace(/\s+/g, ' ').trim();

    const filter = await parseQuestion(question, { nowSec: nowSec(), offsetMin });
    if (!filter) return reply(chatJid, `i couldn't work that out right now. try ${prefix}history or ${prefix}search.`, msg);
    if (!filter.isHistory) {
      return reply(chatJid, `i only answer questions about what was said in this group, like "what did kofi say yesterday about the exam". ${prefix}help shows more.`, msg);
    }
    if (mentions.length) filter.person = null;
    return reply(chatJid, answer(archive, { chatJid, filter, mentionJids: mentions, offsetMin, maxLines: config.maxResultLines }), msg);
  }

  function statusText(chatJid, offsetMin) {
    const s = archive.stats(chatJid);
    if (!s.messages) return 'nothing recorded in this group yet.';
    const v = archive.verify(chatJid);
    const cp = archive.db.prepare('SELECT day, events FROM checkpoints WHERE chat_jid = ? ORDER BY day DESC LIMIT 1').get(chatJid);
    return [
      `recorded here: ${s.messages} messages from ${s.people} people, ${s.edits} edits, ${s.deletes} deleted for everyone`,
      `from ${formatTs(s.firstTs, offsetMin)} to ${formatTs(s.lastTs, offsetMin)}`,
      s.imported ? `${s.imported} of those were imported from a chat export (marked [imported])` : null,
      v.ok ? 'chain: intact' : `chain: BROKEN (${v.problems.length} problem(s), run ${config.commandPrefix}verify)`,
      cp ? `last checkpoint: ${cp.day} (${cp.events} events)` : 'no checkpoint posted yet',
    ].filter(Boolean).join('\n');
  }

  // --- Nightly checkpoint --------------------------------------------------------

  /**
   * Post each active group's chain head. The hash is the proof: it commits to
   * every row so far, and now it also sits in the group where the bot's owner
   * can't change it.
   */
  async function postCheckpoints() {
    if (config.checkpointTime === null || !whatsapp.isConnected()) return;
    const offsetMin = config.tzOffsetMinutes;
    const t = nowSec();
    if (minuteOfDay(t, offsetMin) < config.checkpointTime) return;
    const day = dayKey(t, offsetMin);

    for (const chatJid of archive.chatJids()) {
      if (!isGroupJid(chatJid) || archive.hasCheckpoint(chatJid, day)) continue;
      const head = archive.head(chatJid);
      const last = archive.db.prepare('SELECT MAX(events) AS e FROM checkpoints WHERE chat_jid = ?').get(chatJid).e ?? 0;
      if (head.events <= last) continue; // nothing new since the last one
      const sent = await whatsapp.send(chatJid, [
        `archive checkpoint ${day}`,
        `events: ${head.events}`,
        `hash: ${head.hash}`,
        '',
        "screenshot this. if the log is ever edited, this hash won't match it.",
      ].join('\n'));
      if (sent) archive.saveCheckpoint(chatJid, day);
    }
  }


  return { onMessages, onUpdates, onJoinedGroup, postCheckpoints, noticeText };
}
