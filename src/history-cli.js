/**
 * One-time, read-only import of a group's OLD messages from your own WhatsApp
 * account into the archive. Run it by hand, once:
 *
 *   npm run history -- --list                      show your groups and their IDs
 *   npm run history -- --name "Group name"         import that group's history
 *   npm run history -- --chat 1203630000@g.us      the same, by ID
 *
 * It links to your account like WhatsApp Web (scan a QR code, or use
 * --phone 233XXXXXXXXX for a pairing code), asks WhatsApp for the account's
 * history, keeps ONLY the group you chose, then unlinks itself and deletes its
 * login. It has its own login folder, separate from the bot's.
 *
 * It never sends, replies, marks anything read or changes anything. A test
 * checks this file for those calls. The bot itself keeps running on the spare
 * number; nothing here touches it.
 */
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import qrcode from 'qrcode-terminal';
import * as baileys from '@whiskeysockets/baileys';

import { config } from './config.js';
import { baileysLogger } from './logger.js';
import { openArchive } from './archive.js';
import { buildIdMap, buildNameBook, fillIdentity, pickGroupEvents } from './history.js';
import { formatTs } from './timeutil.js';
import { normJid, sleep } from './util.js';

const makeWASocket = baileys.default ?? baileys.makeWASocket;
const { Browsers, DisconnectReason, fetchLatestBaileysVersion, makeCacheableSignalKeyStore, useMultiFileAuthState } = baileys;

// --- Arguments -----------------------------------------------------------------
const args = process.argv.slice(2);
const has = (name) => args.includes(`--${name}`);
const value = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : undefined;
};
const num = (name, fallback) => (Number.isFinite(Number(value(name))) && value(name) !== undefined ? Number(value(name)) : fallback);

const listMode = has('list');
const chatArg = value('chat');
const nameArg = value('name');
const phone = (value('phone') ?? '').replace(/\D/g, '');
const dryRun = has('dry-run');
const keepLogin = has('keep-login');
const paging = !has('no-paging');
const idleSec = num('idle', 90); // done when no history has arrived for this long
const maxMin = num('max-minutes', 15); // hard stop for the first sync
const noHistorySec = num('wait-first', 240); // give up if WhatsApp sends nothing at all
const maxPages = num('max-pages', 200); // older-message requests (50 messages each)

if (!listMode && !chatArg?.endsWith('@g.us') && !nameArg) {
  console.error([
    'usage:',
    '  npm run history -- --list',
    '  npm run history -- --name "part of the group name" [options]',
    '  npm run history -- --chat <group id ending in @g.us> [options]',
    'options:',
    '  --phone 233XXXXXXXXX   link with a pairing code instead of a QR code',
    '  --dry-run              count what would be imported, write nothing',
    '  --no-paging            do not ask for older messages after the first sync',
    '  --keep-login           do not unlink afterwards (you must remove it by hand)',
    '  --yes                  skip the confirmation question',
  ].join('\n'));
  process.exit(2);
}

const authDir = path.join(config.dataDir, 'history_auth');
const say = (line = '') => console.log(line);

// --- State ---------------------------------------------------------------------
let sock = null;
let finished = false;
let loggedOutByUs = false;
let openedAt = 0;
let lastHistoryAt = 0;
let receivedAny = false;
let lastPairingAt = 0;
let reconnects = 0;
let target = chatArg?.endsWith('@g.us') ? chatArg : '';
let targetName = '';
let resolveTarget;
const targetReady = new Promise((r) => { resolveTarget = r; });
const names = new Map();
const ids = new Map();
const pending = new Map(); // "msgId|type|ts" -> event, only for the chosen group
let seenTotal = 0;
let oldest = null;
let waiter = null;

// --- Confirmation ----------------------------------------------------------------
async function confirm() {
  say('');
  say('This links to YOUR WhatsApp account for a few minutes, like WhatsApp Web.');
  say(' - It only reads. It cannot send, reply or change anything.');
  say(' - It keeps only the one group you chose; everything else is dropped.');
  say(' - Afterwards it unlinks itself and deletes its login.');
  say(' - Baileys is unofficial: linking a personal number carries a small risk');
  say('   that WhatsApp restricts it. The bot runs on the spare number for that reason.');
  say('');
  if (has('yes')) return;
  if (!process.stdin.isTTY) {
    say('Not a terminal: add --yes to confirm.');
    process.exit(2);
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = (await rl.question('Type YES to continue: ')).trim();
  rl.close();
  if (answer !== 'YES') {
    say('Cancelled. Nothing was linked.');
    process.exit(0);
  }
}

// --- The socket -------------------------------------------------------------------
async function start() {
  fs.mkdirSync(authDir, { recursive: true });
  const { state, saveCreds } = await useMultiFileAuthState(authDir);
  const { version } = await fetchLatestBaileysVersion();
  sock = makeWASocket({
    version,
    logger: baileysLogger,
    auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, baileysLogger) },
    // A desktop client gets a deeper history than a phone-style one.
    browser: Browsers ? Browsers.macOS('Desktop') : undefined,
    syncFullHistory: true,
    shouldSyncHistoryMessage: () => true,
    markOnlineOnConnect: false,
    generateHighQualityLinkPreview: false,
  });
  sock.ev.on('creds.update', saveCreds);
  sock.ev.on('connection.update', onConnection);
  sock.ev.on('messaging-history.set', (e) => void onHistory(e).catch((err) => say(`history chunk failed: ${err.message}`)));
  sock.ev.on('messaging-history.status', ({ syncType, status }) => say(`  sync ${syncType}: ${status}`));
  sock.ev.on('lid-mapping.update', (m) => buildIdMap([m], ids));
  sock.ev.on('contacts.upsert', (c) => buildNameBook(c, names));
}

async function offerLink(qr) {
  if (phone) {
    if (sock?.authState?.creds?.registered || Date.now() - lastPairingAt < 120_000) return;
    try {
      const code = await sock.requestPairingCode(phone);
      lastPairingAt = Date.now();
      say(`\nPAIRING CODE: ${code?.match(/.{1,4}/g)?.join('-') ?? code}`);
      say('On your phone: WhatsApp > Settings > Linked devices > Link a device > "Link with phone number instead"\n');
    } catch (err) {
      say(`pairing code failed (${err.message}), showing a QR code instead`);
      qrcode.generate(qr, { small: true });
    }
    return;
  }
  say('\nOn your phone: WhatsApp > Settings > Linked devices > Link a device, then scan:');
  qrcode.generate(qr, { small: true });
}

function onConnection({ connection, lastDisconnect, qr }) {
  if (qr) void offerLink(qr);
  if (connection === 'open') {
    openedAt = openedAt || Date.now();
    say('Linked. Asking WhatsApp for history (this can take a few minutes)...');
    void onOpen().catch((err) => { say(`could not read the group list: ${err.message}`); void finish(1); });
    return;
  }
  if (connection !== 'close' || finished) return;
  const code = lastDisconnect?.error?.output?.statusCode;
  if (code === DisconnectReason.loggedOut) {
    if (!loggedOutByUs) say('WhatsApp reports this device was logged out (removed from Linked devices?). Stopping.');
    void finish(loggedOutByUs ? 0 : 1);
    return;
  }
  // Right after a first link WhatsApp asks for a restart; other drops are retried a few times.
  if (code !== DisconnectReason.restartRequired && ++reconnects > 5) {
    say('Lost the connection too many times. Check your internet and run it again.');
    void finish(1);
    return;
  }
  setTimeout(() => start().catch((err) => { say(`reconnect failed: ${err.message}`); void finish(1); }), code === DisconnectReason.restartRequired ? 0 : 3000);
}

async function onOpen() {
  if (target && !listMode) {
    resolveTarget();
    return;
  }
  const groups = Object.values(await sock.groupFetchAllParticipating()).sort((a, b) => String(a.subject).localeCompare(String(b.subject)));
  if (listMode) {
    say('\nYour groups:');
    for (const g of groups) say(`  ${g.subject}\n    ${g.id}  (${g.participants?.length ?? '?'} members)`);
    say('');
    await finish(0);
    return;
  }
  const wanted = nameArg.toLowerCase();
  const matches = groups.filter((g) => String(g.subject).toLowerCase().includes(wanted));
  if (matches.length !== 1) {
    say(matches.length ? `"${nameArg}" matches ${matches.length} groups, be more specific or use --chat:` : `No group of yours has "${nameArg}" in its name. Your groups:`);
    for (const g of (matches.length ? matches : groups)) say(`  ${g.subject}\n    ${g.id}`);
    await finish(2);
    return;
  }
  target = matches[0].id;
  targetName = matches[0].subject;
  say(`Group: ${targetName}`);
  resolveTarget();
}

// --- History chunks -----------------------------------------------------------------
async function onHistory({ contacts, messages, lidPnMappings, syncType }) {
  buildNameBook(contacts, names);
  buildIdMap(lidPnMappings, ids);
  lastHistoryAt = Date.now();
  receivedAny = true;
  await targetReady;
  if (!target || listMode) return;
  const me = { pn: normJid(sock?.user?.id), lid: normJid(sock?.user?.lid), name: sock?.user?.name ?? '' };
  const r = pickGroupEvents({ chatJid: target, messages, names, ids, me });
  seenTotal += r.seen;
  const before = pending.size;
  for (const e of r.events) pending.set(`${e.msgId}|${e.type}|${e.ts}`, e);
  if (r.oldest && (!oldest || r.oldest.ts < oldest.ts)) oldest = r.oldest;
  say(`  ${syncType ?? 'history'}: ${r.seen} messages in this chunk, ${pending.size - before} new from the group (${pending.size} so far)`);
  waiter?.(pending.size - before);
}

// --- Asking for older messages -------------------------------------------------------
let units = ['ms', 's']; // WhatsApp's field is named "...Ms"; the other form is the fallback

async function requestOlder(from) {
  for (const unit of units) {
    const before = pending.size;
    const arrived = new Promise((resolve) => { waiter = resolve; setTimeout(() => resolve(0), 30_000); });
    try {
      await sock.fetchMessageHistory(50, from.key, unit === 'ms' ? from.ts * 1000 : from.ts);
    } catch (err) {
      say(`  older-message request failed: ${err.message}`);
      return false;
    }
    await arrived;
    waiter = null;
    if (pending.size > before) {
      units = [unit]; // that form works, stick to it
      return true;
    }
  }
  return false;
}

async function pageBack() {
  if (!paging || !oldest) return;
  say('\nAsking your phone for older messages in this group (keep the phone online and WhatsApp open)...');
  for (let page = 1; page <= maxPages && !finished; page += 1) {
    const from = oldest;
    if (!(await requestOlder(from))) {
      say('  no older messages came back; that is as far as WhatsApp will go.');
      return;
    }
    if (oldest.ts >= from.ts) return;
    say(`  reached ${formatTs(oldest.ts, config.tzOffsetMinutes)}`);
    await sleep(1500);
  }
  say(`  stopped after ${maxPages} requests (raise --max-pages to go further).`);
}

// --- Finish ---------------------------------------------------------------------------
async function waitForSync() {
  for (;;) {
    if (finished) return;
    const now = Date.now();
    if (!openedAt) { await sleep(1000); continue; } // still waiting for you to link
    if (receivedAny && now - lastHistoryAt > idleSec * 1000) return;
    if (!receivedAny && now - openedAt > noHistorySec * 1000) return;
    if (now - openedAt > maxMin * 60_000) return;
    await sleep(1000);
  }
}

async function unlink() {
  loggedOutByUs = true;
  if (sock) {
    try {
      await Promise.race([sock.logout(), sleep(8000)]);
    } catch {
      // not linked, or offline: the folder is removed below either way
    }
  }
  fs.rmSync(authDir, { recursive: true, force: true });
}

async function finish(code = 0) {
  if (finished) return;
  finished = true;
  if (!listMode) await summarise();
  if (keepLogin) {
    say(`\nLogin kept in ${authDir}. Remove it from WhatsApp > Linked devices when you are done, and delete that folder.`);
  } else {
    await unlink();
    say('\nUnlinked and deleted the login. WhatsApp > Settings > Linked devices should no longer list it; if it does, remove it there.');
  }
  process.exit(code);
}

async function summarise() {
  if (!target) return;
  // Names that arrived late in the sync are applied now, before the archive is append-only.
  const events = [...pending.values()].map((e) => fillIdentity(e, names, ids)).sort((a, b) => a.ts - b.ts);
  const messages = events.filter((e) => e.type === 'msg');
  say(`\nFrom the history WhatsApp sent: ${seenTotal} messages in this group, ${messages.length} kept.`);
  if (!events.length) {
    say('Nothing for this group. Possible reasons: WhatsApp sent no history (it often limits it), the group is newer than the sync, or the ID is wrong (use --list).');
    return;
  }
  say(`Covers ${formatTs(messages[0]?.ts ?? events[0].ts, config.tzOffsetMinutes)} to ${formatTs(messages.at(-1)?.ts ?? events.at(-1).ts, config.tzOffsetMinutes)}.`);
  if (dryRun) {
    say('Dry run: nothing written.');
    return;
  }
  const archive = openArchive(config.dbFile);
  let added = 0;
  let already = 0;
  for (const e of events) (archive.record(e) ? (added += 1) : (already += 1));
  archive.close();
  say(`Archive: ${added} added, ${already} were already there. (${config.dbFile})`);
}

// --- Go ---------------------------------------------------------------------------------
process.on('SIGINT', () => { say('\nstopping...'); void finish(130); });

await confirm();
await start();
if (!listMode) {
  await targetReady;
  await waitForSync();
  if (!finished) await pageBack();
  await finish(0);
}
