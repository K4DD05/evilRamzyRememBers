/**
 * npm run import -- <export.txt> --chat <group jid> [--order dmy|mdy] [--dry-run]
 * Get the group JID by sending !id in the group.
 */
import fs from 'node:fs';
import { config } from './config.js';
import { openArchive } from './archive.js';
import { importInto, parseExport } from './importer.js';

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const file = args.find((a) => !a.startsWith('--') && a !== flag('chat') && a !== flag('order'));
const chat = flag('chat');
const order = flag('order') ?? 'auto';

if (!file || !chat?.endsWith('@g.us')) {
  console.error('usage: npm run import -- <export.txt> --chat <group jid, ends in @g.us> [--order dmy|mdy] [--dry-run]');
  process.exit(2);
}

const parsed = parseExport(fs.readFileSync(file, 'utf8'), { order, offsetMin: config.tzOffsetMinutes });
console.log(`parsed ${parsed.messages.length} messages (date order ${parsed.order}, ${parsed.skipped} system lines skipped)`);
if (parsed.messages.length) {
  const first = new Date(parsed.messages[0].ts * 1000).toISOString();
  const last = new Date(parsed.messages.at(-1).ts * 1000).toISOString();
  console.log(`first ${first}  last ${last}`);
}
if (args.includes('--dry-run')) process.exit(0);

const archive = openArchive(config.dbFile);
const result = importInto(archive, chat, parsed);
console.log(`added ${result.added}, already there ${result.duplicates}, skipped ${result.overlap} that the bot recorded live`);
archive.close();
