/**
 * Baileys socket: link (QR or pairing code), persistent auth, reconnect with
 * backoff, receiving and sending.
 *
 * The bot is a linked device on its own WhatsApp number and must be a member
 * of a group to see its messages. It does not depend on any other person's
 * phone: WhatsApp delivers group messages to every linked device of a member.
 *
 * The QR code is only ever rendered in the terminal. It is never put in a URL
 * for an online QR service: anyone holding that string can link the number.
 */
import fs from 'node:fs';
import qrcode from 'qrcode-terminal';
import * as baileys from '@whiskeysockets/baileys';

import { config } from './config.js';
import { baileysLogger, logger } from './logger.js';
import { jidDigits } from './util.js';

const makeWASocket = baileys.default ?? baileys.makeWASocket;
const {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  useMultiFileAuthState,
} = baileys;

const MAX_BACKOFF_MS = 60_000;
const PAIRING_REFRESH_MS = 120_000;
// Group events in the first seconds after connecting are WhatsApp syncing
// groups the bot is already in, not new invitations.
const JOIN_SETTLE_MS = 20_000;

// The bot's recently sent messages, by id, so it can answer resend requests
// from phones that couldn't decrypt them. Memory only; oldest dropped first.
const SENT_KEEP = 500;
const sentMessages = new Map();

function rememberSent(msg) {
  if (!msg?.key?.id || !msg.message) return;
  sentMessages.set(msg.key.id, msg.message);
  if (sentMessages.size > SENT_KEEP) sentMessages.delete(sentMessages.keys().next().value);
}

let resetAuthPending = process.env.RESET_AUTH === 'true';

/**
 * handlers:
 *   onMessages({ type, messages })  every upsert, incl. catch-up after being offline
 *   onUpdates(updates)              message updates (deletes can arrive here)
 *   onJoinedGroup(jid)              the bot was added to a group
 *   onConnected()                   socket (re)connected
 */
export function createWhatsApp({ onMessages, onUpdates, onJoinedGroup, onConnected }) {
  let sock = null;
  let connected = false;
  let connectedAt = 0;
  let attempts = 0;
  let lastPairingAt = 0;

  const botJids = () => [sock?.user?.id, sock?.user?.lid].filter(Boolean);
  const botNumbers = () => [...new Set(botJids().map(jidDigits).filter(Boolean))];

  async function offerLink(qr) {
    const pairing = config.loginMethod === 'pairing' && config.botNumber;
    if (!pairing) {
      logger.info('scan this QR with the BOT phone: WhatsApp > Linked devices > Link a device');
      qrcode.generate(qr, { small: true });
      return;
    }
    if (sock?.authState?.creds?.registered || Date.now() - lastPairingAt < PAIRING_REFRESH_MS) return;
    try {
      const code = await sock.requestPairingCode(config.botNumber);
      lastPairingAt = Date.now();
      process.stdout.write(
        `\n  PAIRING CODE: ${code?.match(/.{1,4}/g)?.join('-') ?? code}\n` +
          '  On the bot phone: Linked devices > Link a device > Link with phone number instead\n\n',
      );
    } catch (err) {
      logger.error({ err: err.message }, 'pairing code failed, showing QR instead');
      qrcode.generate(qr, { small: true });
    }
  }

  function reconnectLater(ms) {
    setTimeout(() => connect().catch((err) => logger.error({ err: err.message }, 'reconnect failed')), ms);
  }

  async function connect() {
    if (resetAuthPending) {
      resetAuthPending = false;
      fs.rmSync(config.authDir, { recursive: true, force: true });
      logger.warn('RESET_AUTH=true - wiped saved WhatsApp login');
    }
    fs.mkdirSync(config.authDir, { recursive: true });
    const { state, saveCreds } = await useMultiFileAuthState(config.authDir);
    const { version } = await fetchLatestBaileysVersion();

    sock = makeWASocket({
      version,
      logger: baileysLogger,
      auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, baileysLogger) },
      browser: Browsers ? Browsers.macOS('Desktop') : undefined,
      markOnlineOnConnect: false,
      syncFullHistory: false,
      generateHighQualityLinkPreview: false,
      // When someone's phone can't decrypt one of our messages it asks us to
      // resend it; without this they'd see "Waiting for this message" forever.
      getMessage: async (key) => sentMessages.get(key.id),
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', ({ connection, lastDisconnect, qr }) => {
      if (qr) void offerLink(qr);

      if (connection === 'open') {
        connected = true;
        connectedAt = Date.now();
        attempts = 0;
        logger.info({ me: jidDigits(sock?.user?.id) }, 'whatsapp connected');
        Promise.resolve(onConnected?.()).catch((err) => logger.error({ err: err.message }, 'onConnected failed'));
        return;
      }
      if (connection !== 'close') return;

      connected = false;
      const code = lastDisconnect?.error?.output?.statusCode;
      if (code === DisconnectReason.loggedOut) {
        logger.error('bot was logged out on the phone - wiping creds and offering a fresh link');
        fs.rmSync(config.authDir, { recursive: true, force: true });
        lastPairingAt = 0;
        reconnectLater(2000);
        return;
      }
      if (code === DisconnectReason.restartRequired) {
        // WhatsApp forces this right after a successful link.
        reconnectLater(0);
        return;
      }
      attempts += 1;
      const backoff = Math.min(2 ** attempts * 1000, MAX_BACKOFF_MS);
      logger.warn({ code, attempts, backoff }, 'connection closed, reconnecting');
      reconnectLater(backoff);
    });

    const joined = (groupJid, how) => {
      if (!onJoinedGroup || !groupJid?.endsWith('@g.us')) return;
      if (!connected || Date.now() - connectedAt < JOIN_SETTLE_MS) return;
      logger.info({ groupJid, how }, 'added to a group');
      Promise.resolve(onJoinedGroup(groupJid)).catch((err) => logger.error({ err: err.message }, 'join handler failed'));
    };

    // Added to a brand-new group, or joined via invite link.
    sock.ev.on('groups.upsert', (groups) => {
      for (const g of groups ?? []) joined(g.id, 'groups.upsert');
    });

    // Added to an existing group. Participants are JID strings in older
    // Baileys and objects in newer ones.
    sock.ev.on('group-participants.update', ({ id, participants, action }) => {
      if (action !== 'add') return;
      const mine = botNumbers();
      const added = (participants ?? []).map((p) => (typeof p === 'string' ? p : p?.id || p?.phoneNumber || ''));
      if (added.some((jid) => mine.includes(jidDigits(jid)))) joined(id, 'participants.add');
    });

    sock.ev.on('messages.upsert', async ({ type, messages }) => {
      for (const msg of messages ?? []) if (msg.key?.fromMe && msg.message) rememberSent(msg);
      try {
        await onMessages?.({ type, messages: messages ?? [] });
      } catch (err) {
        logger.error({ err: err.message, stack: err.stack }, 'message handler failed');
      }
    });

    sock.ev.on('messages.update', async (updates) => {
      try {
        await onUpdates?.(updates ?? []);
      } catch (err) {
        logger.error({ err: err.message }, 'update handler failed');
      }
    });
  }

  /** Send text, optionally as a quoted reply and with @mentions. */
  async function send(jid, text, { quoted, mentions } = {}) {
    if (!sock || !connected) return null;
    try {
      const sent = await sock.sendMessage(jid, { text, ...(mentions?.length ? { mentions } : {}) }, quoted ? { quoted } : {});
      return sent;
    } catch (err) {
      logger.error({ err: err.message }, 'send failed');
      return null;
    }
  }

  /** Blue ticks, like a person opening the chat. */
  async function markRead(msg) {
    try {
      if (msg?.key) await sock?.readMessages([msg.key]);
    } catch {
      // cosmetic
    }
  }

  return {
    connect,
    send,
    markRead,
    botJids,
    botNumbers,
    isConnected: () => connected,
    connectedAt: () => connectedAt,
    groupName: async (jid) => {
      try {
        return (await sock?.groupMetadata(jid))?.subject ?? '';
      } catch {
        return '';
      }
    },
  };
}
