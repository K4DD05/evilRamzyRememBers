/**
 * Entry point: connect to WhatsApp, record every group message into the
 * archive, answer questions about it, post the nightly checkpoint.
 *
 * Recording never depends on replying: a message is archived first, and only
 * then looked at for commands or questions.
 */
import { config, configProblems, redacted } from './config.js';
import { logger } from './logger.js';
import { acquireLock, releaseLock } from './lock.js';
import { openArchive } from './archive.js';
import { createBot } from './bot.js';
import { createWhatsApp } from './whatsapp.js';

if (!acquireLock()) {
  logger.error('another copy of the bot is already running with this data folder');
  process.exit(3); // the keeper script waits and tries again
}
process.on('exit', releaseLock);
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(0));

for (const problem of configProblems()) logger.warn(problem);
logger.info(redacted(), 'starting');

const archive = openArchive(config.dbFile);
// The socket needs the bot's handlers and the bot needs the socket, so the
// handlers are looked up through `bot` once it exists.
let bot;
const whatsapp = createWhatsApp({
  onMessages: (e) => bot.onMessages(e),
  onUpdates: (u) => bot.onUpdates(u),
  onJoinedGroup: (jid) => bot.onJoinedGroup(jid),
  onConnected: () => logger.info({ chats: archive.chatJids().length }, 'archive ready'),
});
bot = createBot({ archive, whatsapp, config });

setInterval(() => bot.postCheckpoints().catch((err) => logger.error({ err: err.message }, 'checkpoint failed')), 60_000).unref();

whatsapp.connect().catch((err) => {
  logger.error({ err: err.message }, 'could not start');
  process.exit(1);
});
