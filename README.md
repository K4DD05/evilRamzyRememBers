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
| Messages that arrived while the bot was offline (labelled `sync`, not `live`) | Anything sent before the bot joined, unless you import it (see *Importing history*) |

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
| `@bot what did Kofi say on friday about the exam?` | Same thing in plain words. Needs `GEMINI_API_KEY` (or `XAI_API_KEY`). |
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
- **Plain-word questions:** Google's Gemini (or xAI's Grok, your choice) only turns the sentence into a filter (person, words, dates); only your question and today's date are sent. It never writes SQL and never sees any archived message. The filter is validated, then a fixed query runs. Run `npm run check-llm` to test your key and see which model is used.
- **Who can ask:** by default only `ADMIN_NUMBERS`. Set `QUERY_ACCESS=members` to open it to everyone in the group.

## Getting it running

Everything below is typed into a **terminal on your computer**, not into WhatsApp. WhatsApp is only involved when you scan a QR code with a phone.

**You need:** [Node.js 22 LTS](https://nodejs.org) (`node -v` should say v20 or newer), a **spare phone number with WhatsApp** (WhatsApp Business is fine) on a phone you can hold, and optionally a free Gemini API key from [Google AI Studio](https://aistudio.google.com/apikey) (or an xAI key) for plain-words questions.

1. **Get the code.**
   ```
   git clone https://github.com/K4DD05/evilRamzyRememBers.git
   cd evilRamzyRememBers
   git checkout archiver-mvp
   npm install
   ```
   (Skip `git checkout` once the branch is merged into `main`. If `npm install` fails on `better-sqlite3` on Linux: `sudo apt install build-essential python3`.)
2. **Configure.** `cp .env.example .env` (Windows: `copy`), open `.env` in a text editor (Linux: `nano .env`) and paste your `GEMINI_API_KEY` if you have one (or `XAI_API_KEY`; if both are set Gemini is used unless you write `LLM_PROVIDER=xai`). Leave `ADMIN_NUMBERS` empty for now. Then run `npm run check-llm`: it tests the key, shows which model will be used, and tries a sample question.
3. **Start it and link the spare number.** `npm start` prints a QR code. On the **spare** phone: WhatsApp → Settings → **Linked devices** → **Link a device** → scan the QR. Wait for `whatsapp connected` in the terminal.
4. **Add the spare number to your group** like any contact. The bot posts a notice saying the group is archived. From now on everything is recorded.
5. **Make yourself an admin.** In the group send `!id`. The bot replies with your IDs; WhatsApp may show you under two (a number and a longer one), so copy both into `.env`, comma separated: `ADMIN_NUMBERS=233200000077,5544332211`. Press Ctrl+C in the terminal and run `npm start` again.
6. **Check it works.** Send a message in the group, then `!history <your name> today`. You should get your message back.
7. **Keep it running.** The bot only records while the computer is on, awake and online; messages sent while it was off are caught up when it reconnects (marked `sync`), as long as WhatsApp still has them for it.
   - **Linux/macOS:** `sudo npm install -g pm2`, then `pm2 start src/index.js --name remembers`, `pm2 save`, and `pm2 startup` (run the command it prints). Stop the machine sleeping while it runs.
   - **Windows:** `powershell -ExecutionPolicy Bypass -File scripts\install-autostart.ps1` starts it at login; in Power Options set sleep to *Never* while plugged in and "closing the lid" to *Do nothing*. `scripts\bot-status.ps1`, `stop-bot.ps1` and `uninstall-autostart.ps1` manage it.
8. **Back up `data/`** regularly (and keep it private: it holds the archive and the bot's WhatsApp login).

The spare phone must open WhatsApp at least once every ~14 days or WhatsApp unlinks the bot. Docker also works: `docker build -t remembers . && docker run -it --env-file .env -v remembers_data:/data remembers`. `npm test` runs the tests (no network needed).

**About the AI key:** this bot makes one small request per question (people are limited to 10 questions per 10 minutes by default), so it uses very little. Gemini's free tier has per-minute and per-day request limits that Google changes from time to time; when one is hit, plain-words questions stop for a while but `!history`, `!search` and all recording carry on. Free-tier terms for either provider may let them use your requests to improve their products, so know that what you type in a question is shared, but never archived messages.

## Importing history from before the bot joined

WhatsApp won't hand a new linked device old messages. To bring older history in, someone who has it opens the group, then **⋮ → More → Export chat → Without media**, and sends you the `.txt` file. Then:

```
npm run import -- chat.txt --chat 120363000000000000@g.us --dry-run
npm run import -- chat.txt --chat 120363000000000000@g.us
```

(`--chat` is the group ID from `!id`. Add `--order mdy` if the dates are month-first and it guesses wrong.)

Imported rows are marked `[imported]`: an export is a text file anyone could have edited, so it is weaker evidence than something the bot saw live. Exports carry the names saved on the exporter's phone rather than WhatsApp IDs, so imported people match by name only. Re-running an import adds nothing, and messages from after the bot started recording are skipped to avoid doubles.

## Importing history straight from your own WhatsApp (one-time)

If the export is too short, this asks your own WhatsApp account for the group's history and copies it into the archive. It is a separate, read-only tool; the bot keeps running on the spare number and never touches your personal account.

```
npm run history -- --list
npm run history -- --name "Part of the group name" --dry-run
npm run history -- --name "Part of the group name"
```

1. `--list` links to your account (type `YES` when asked), prints your groups with their IDs, then unlinks.
2. `--dry-run` shows how many messages it would import without writing anything.
3. The real run does the import. Each time, scan the QR with **your own phone**: WhatsApp → Settings → **Linked devices** → **Link a device**. (Can't scan? Add `--phone 233XXXXXXXXX` and use "Link with phone number instead" for a code.) Keep the phone **unlocked, online and WhatsApp open** until it finishes; the first sync takes a few minutes.
4. It keeps **only the chosen group**; messages from every other chat are counted and dropped, never stored. It also asks your phone for older messages in 50-message steps (turn off with `--no-paging`).
5. At the end it **unlinks itself and deletes its login folder** (`data\history_auth`). Check WhatsApp → Linked devices; if it is still listed, remove it by hand. Ctrl+C also stops, saves what it has, and unlinks.

What to expect, honestly:
- **How far back it goes is WhatsApp's decision.** Often a few months; the older-messages requests may reach further, or may return nothing. It is a best effort and I could not test it against a real account, so try `--dry-run` first and see what you get.
- Messages you sent are included and attributed to you. Rows are labelled `history` in the database.
- Messages the bot already recorded live are not stored twice. Don't also import a text export for the same period, or you will get doubles.
- **Risk:** Baileys is unofficial, and linking a personal number to it can, rarely, get that number restricted. Keep the link short and don't repeat it needlessly. The tool has no send, reply or read-receipt code, and a test enforces that.

## Privacy and responsibility

This stores everyone's messages. Treat it that way:

- **Tell the group**, and keep the join notice on. Secretly logging people is the fastest way to get the bot removed and can break data-protection law (in Ghana, the Data Protection Act, 2012). If the group belongs to a school, a company or another organisation, check its rules first.
- **Protect `data/`.** It holds the whole archive and the WhatsApp login keys; anyone with `baileys_auth` can act as the bot's number. It is git-ignored. Keep it on an encrypted disk, and back it up.
- **Decide who may query.** The default (admins only) avoids turning the bot into a tool for digging into individual members.
- **Erasure.** The log is append-only on purpose. Removing someone's messages on request means rebuilding the chain from that point (and any posted checkpoint after it will no longer match). Decide your policy before you need it.
