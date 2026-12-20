/** npm run verify: recompute every hash in the archive and report any break. */
import { config } from './config.js';
import { openArchive } from './archive.js';

const archive = openArchive(config.dbFile);
const result = archive.verify();
console.log(`${result.events} events in ${result.chats} chats`);
if (result.ok) {
  console.log('chain intact');
} else {
  console.log(`${result.problems.length} problem(s):`);
  for (const p of result.problems) console.log(`  ${p.chat} seq ${p.seq}: ${p.reason}`);
  process.exitCode = 1;
}
archive.close();
