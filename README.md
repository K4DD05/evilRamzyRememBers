# evilRamzyRememBers

A WhatsApp group archiver. It sits in a group as an ordinary member, records every message (who sent it, when, and any later edit or "delete for everyone"), and answers questions such as *"what did Kofi say on 12 December?"*

It started as a fork of the evilRamzy chatbot. All of the chatbot, personality, games and extras are gone; what remains is the WhatsApp connection, rebuilt around an archive.

## What it records

| Recorded | Not recorded |
|---|---|
| Text, and captions on photos/videos/files | Photos, videos, voice notes, files themselves (only that they were sent, plus file name / length) |
| Sender (WhatsApp ID) and the display name they used *at that moment* | Direct messages: groups only |
| WhatsApp's own timestamp | Reactions |
| Every edit, as a new row next to the original | |
| "Delete for everyone": the original text is kept and marked deleted | |
| Messages that arrived while the bot was offline (labelled `sync`, not `live`) | Anything sent before the bot joined (see *Importing history*) |

When the bot is added to a group it posts a notice saying all of this. Don't turn that off for groups that haven't agreed to it.

## How it works

The bot is a *linked device* on its own WhatsApp number (the same mechanism as WhatsApp Web, via [Baileys](https://github.com/WhiskeySockets/Baileys)). WhatsApp delivers each group message, end-to-end encrypted, to every linked device of every member, and the bot decrypts it locally. It does not depend on anyone else's phone, including the group admin's. It needs the machine it runs on to be on and online, and its phone to connect at least once every ~14 days.

Storage is one SQLite file, `data/archive.sqlite`:

- **Plain text, no encoding.** Base64 would make it 33% bigger. Measured: about 550 bytes per message including the hash chain, indexes and search index (200,000 messages = 111 MB, so a million is roughly 0.55 GB). Looking up a person and a date across 200,000 messages takes about 50 ms.
- **Append-only.** One `events` table (`msg`, `edit`, `delete` rows). Triggers refuse `UPDATE` and `DELETE`.
- **Hash-chained, per group.** Each row stores `SHA-256(previous hash + the row's contents)`. Changing or removing an old row breaks every hash after it. `npm run verify` or `!verify` re-checks all of it.
- **Full-text search** (SQLite FTS5) over original and edited text.

### Why the nightly checkpoint matters

A hash chain on its own proves little: whoever controls the database could edit it and recompute every hash. So each night the bot posts the chain's latest hash into the group (`archive checkpoint 2026-12-20 / events: 431 / hash: 9f2c…`). Anyone can screenshot it. If the log is later rewritten, it will not reproduce that hash.

Be honest about what this is: it settles "who said what" inside a group, and it makes tampering detectable. It is not tamper-proof evidence in the legal sense; WhatsApp's own app on members' phones and a court's own process matter more.

## Asking it things

| | |
|---|---|
| `!history <name or @person> [date]` | What someone said. Date is `2026-12-12`, `today`, `yesterday`, or a range `2026-12-01 to 2026-12-12`. No date shows their latest messages. |
| `!search <words> [date]` | Every message containing those words (original or edited). |
| `@bot what did Kofi say on friday about the exam?` | Same thing in plain words. Needs `GEMINI_API_KEY`. |
| `!status` | What the archive holds for this group, and whether the chain is intact. |
| `!verify` | (admin) Re-check every hash in every group. |
| `!notice` | (admin) Repost the recording notice. |
| `!id` | Show this group's ID and yours. |
| `!help` | |

Results look like this, with edits and deletions shown under the original:

```
Kofi, 2026-12-12: 1 message

[12 Dec 2026 14:03] Kofi: i will not write the exam
   ↳ edited 14:05: i will write the exam
   ↳ deleted for everyone at 14:07
```

Notes:
- **People are matched by every name they have used** (and by phone number or @mention), so renaming doesn't hide anyone. An @mention is the most reliable way.
- **A question only ever searches the group it is asked in.**
- **Plain-word questions:** Gemini only turns the sentence into a filter (person, words, dates). It never writes SQL and never sees any archived message. The filter is validated, then a fixed query runs.
- **Who can ask:** by default only `ADMIN_NUMBERS`. Set `QUERY_ACCESS=members` to open it to everyone in the group.

## Setup

1. Use a **spare WhatsApp number**. Baileys is unofficial, so the number can be banned.
2. `cp .env.example .env`. Set `ADMIN_NUMBERS` (see below) and, optionally, `GEMINI_API_KEY`.
3. `npm install && npm start`, scan the QR from the bot phone (Linked devices), add the bot to your group.
4. In the group send `!id`. Put every ID it shows for you into `ADMIN_NUMBERS`, then restart. (WhatsApp often shows people under an internal ID instead of their number, so add both.)

Docker: `docker build -t remembers . && docker run -it --env-file .env -v remembers_data:/data remembers`

`npm test` runs the tests (no network needed).

On Windows, `scripts/install-autostart.ps1` keeps it running in the background and restarts it if it crashes; `bot-status.ps1`, `stop-bot.ps1` and `uninstall-autostart.ps1` manage it.

## Importing history from before the bot joined

WhatsApp won't hand a new linked device old messages. To bring older history in, someone who has it opens the group, then **⋮ → More → Export chat → Without media**, and sends you the `.txt` file. Then:

```
npm run import -- chat.txt --chat 120363000000000000@g.us --dry-run
npm run import -- chat.txt --chat 120363000000000000@g.us
```

(`--chat` is the group ID from `!id`. Add `--order mdy` if the dates are month-first and it guesses wrong.)

Imported rows are marked `[imported]`: an export is a text file anyone could have edited, so it is weaker evidence than something the bot saw live. Exports carry the names saved on the exporter's phone rather than WhatsApp IDs, so imported people match by name only. Re-running an import adds nothing, and messages from after the bot started recording are skipped to avoid doubles.

## Privacy and responsibility

This stores everyone's messages. Treat it that way:

- **Tell the group**, and keep the join notice on. Secretly logging people is the fastest way to get the bot removed and can break data-protection law (in Ghana, the Data Protection Act, 2012). If the group belongs to a school, a company or another organisation, check its rules first.
- **Protect `data/`.** It holds the whole archive and the WhatsApp login keys; anyone with `baileys_auth` can act as the bot's number. It is git-ignored. Keep it on an encrypted disk, and back it up.
- **Decide who may query.** The default (admins only) avoids turning the bot into a tool for digging into individual members.
- **Erasure.** The log is append-only on purpose. Removing someone's messages on request means rebuilding the chain from that point (and any posted checkpoint after it will no longer match). Decide your policy before you need it.
