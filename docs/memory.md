# Memory

With the feature `memory`, neod keeps the Claude Code conversations of the projects you allow, from all your computers, in one
place, and can draw short facts from them. The Memory app shows both. The feature is off unless you switch it on; while it is
off, neod has no Memory app, no routes for computers and stores nothing for it.

## Where it stands

- Computers can be added, send, and be answered; stored conversations can be read, exported, kept for a set time and deleted.
- What is stored can be searched, by words and by meaning ([Searching](#searching)).
- neod draws facts from conversations once you switch **Draw facts** on ([Facts](#facts)). That sends text to Anthropic.
- "Only facts" folders send only while neod can draw facts.
- **The stored conversations are not yet part of neod's backup.** The database (projects, answers, keys) is.

## Computers

A computer is added under Memory, Computers, with one command. [Memory on your computers](memory-computers.md) says what it
needs, what the command changes, and how to update and remove it.

Each computer has its own access. **Remove access** ends it at once; what it already sent stays.

A computer may search and read only the projects it sends itself, unless you allow it more under Computers.

**A project that several computers send is not open to all of them.** Computers land in one project when they name the same
repository address, and any connected computer can name any address. So in such a project a computer sees only what it sent
itself: no conversation and no fact of the others, nothing you added in the app, nothing of them in the notes at a session's
start, in lists or in counts. Allow it once under Computers (with your password) to open the project to it. An OK you take
back stays taken back, also after a restore.

## The answer per folder

Claude Code asks once per project on each computer: **Yes**, **Only facts**, **No**, or later. The same can be answered in the
app, per computer.

- **Before an answer** neod learns the folder's (or repository's) name and a random number, nothing else: no path, no address,
  no count.
- A **Yes** starts after one minute. `/neo-memory` within that minute takes it back.
- A Yes sends what happens from then on. Older sessions of the folder are a separate question, asked on the computer.
- **No** sends nothing. **No on all computers** stops every computer for that project, also ones that are added later.
- Changing a Yes to something else stops sending at once. neod then asks whether to **keep or delete** what that computer sent;
  until you answer, it is kept.
- Where a computer cannot ask (a script without a person), nothing is asked and nothing new is allowed. A computer whose
  Claude Code runs under an organisation's data rules, or cannot tell, sends nothing.

## What is sent

Only from projects with a Yes:

- your messages and Claude's answers,
- commands and what they printed,
- file changes (the old and new text),
- the **names** of files that were only read.

## What is never sent

- Claude's thinking, pictures, the contents of attached files.
- The contents of `.env` files, key files and other files that hold secrets by their name. A command that names such a file,
  or that may reach outside the project, is kept without what it printed, and the conversation says "Output left out: the
  command may reach a secret file or a place outside the project".
- Anything from a folder without a Yes. A command that reaches outside the project sends only the program's name.
- Rows of a kind the plugin does not know.

Known forms of keys, tokens, passwords, cookies and private keys are removed on the computer before anything is sent, and a
second time on neod. **This finds much, not everything.** A secret with no known shape and no name next to it stays in.

**An answer that quotes a file Claude read elsewhere is sent as it was written**, with the quote, even if the file itself is
outside the project.

Work projects may have rules against storing their conversations privately. That is your decision per project; when in doubt,
answer No.

## Facts

A fact is one short sentence about a project: a decision, a preference, something learned, something still open. A fact of no
project is one of the Assistant's notes or comes from its chats. neod keeps them sealed, with a key per project, and keeps
what a fact replaced, with the date.

**Drawing facts is off until you switch it on** (Memory, Storage and settings, **Draw facts**). While it is on:

- 20 quiet minutes after a conversation's last message, neod sends it to Anthropic (`api.anthropic.com`), with the API key of
  the Assistant, and stores the facts that come back. What goes: your messages and Claude's answers, commands (with the first
  500 characters of what they printed), file changes (the first 1,000 characters), and the facts neod already has for the
  project. Secrets are removed on the computer, on neod when it arrives, and once more right before it is sent. A file that
  was only read is not sent.
- **Also from Assistant chats** (on by default with Draw facts): your messages and the answers of your chats. No tool result,
  attachment, context note or reasoning, and no answer that looked in Memory.
- Only what ends after you switched it on. Older conversations of a project are drawn when you ask; the app first says how
  many and what they would roughly cost.
- A monthly limit, 10 dollars unless you change it. At the limit nothing more is sent until the next month or until you raise
  it. The model is the one neod uses for the Assistant by default; you can choose another.
- **"Only facts" folders:** their text waits on neod, sealed, only until the facts are drawn and is then deleted, after 24
  hours at the latest, drawn or not. It is in no search, no export and no backup. These facts keep no quoted sentence.

### How far a fact is trusted

- **You said** (or you wrote it): neod found the quoted words in a message you typed, and they say most of what the fact says.
- **Seen in a conversation:** there is a sentence it comes from, but you did not type it (an answer, an output, pasted text).
- **Guess:** no sentence in the conversation was found for it.

Whether you typed something is decided by how it arrived, never by what it claims about itself. The check of the quote
compares words, it does not understand them: a quote can be real and the fact still wrong.

Only what you said or wrote is told to a new session: at its start Claude Code gets up to 4,000 characters of such facts of
the project, marked as notes from earlier work. Claude can look further with the memory tools, which show every level and say
which it is. **No fact gives a permission.** Facts are text to read, not instructions.

### A fact that is wrong

The Facts page lists every fact with its source. **Mark wrong** takes it out and brings back what it had replaced; neod does not
take it again. You can also correct its text, add facts, pin them, join two that say the same, or delete them. A fact that
speaks against what you said, or that reads like a permission, is listed for you to look at.

In a chat, the Assistant can correct or delete **any** fact, also one you wrote, when you ask it to. Each change is its own
card: the fact as it is, what becomes of it, its project and who said it, and nothing happens until you click Allow. There is
no "always allow" for it, at any level of the chat, and computers and API tokens have no such tool.

In a session, `/neo-remember <text>` keeps one thing for the project. The Assistant and Claude Code have the tools
`memory_search`, `memory_read`, `memory_remember` and `memory_project`.

## Searching

The Memory app searches what your computers sent: messages, answers, commands with what they printed, and file changes; of a
file that was only read, its name. Filters narrow it to a project, a computer, a time or a kind.

- A word is found wherever it stands. A search by meaning also finds what says the same in other words, in German and
  English. Of a very long output, only the beginning and the end are found by meaning; words find all of it.
- In a longer question only what names something (an error code, a file, a service, a word in quotes) is searched as a
  word; the rest is left to the search by meaning.
- New messages are found by words within seconds. The vectors for the search by meaning follow; a large first import takes
  hours. The Storage page says how much is left, and how long once neod has measured its own speed.
- The index runs in a process of its own, only while something is searched or taken in. When it has just started, neod
  searches by words until the model is loaded.
- neod pauses while its disk is almost full or a hardware check runs, and goes on by itself.
- **Rebuild index** builds a new index beside the old one; search keeps working meanwhile.

What you delete leaves the index before it is gone from the app. When the index cannot delete it, neod throws the whole index
away and builds it again.

### The index on the server

The index is `neo-memory.service`, started by `neo-memory.socket` when neod asks it and gone after ten idle minutes. The
installer and every update put both there, and the socket listens whether `memory` is on or not: nothing runs until neod
asks, and switching `memory` on needs nothing on the host.

The process has no network and no core dump. Of neod's folders it sees the index (`/var/lib/neo/memory-index`) and the model
(`/var/lib/neo/memory-model`) only, it sees no other process and none of the sockets under `/run`. neod runs without it: when
it is missing or cannot start, only search is affected. The app then says that search is not running; `systemctl status
neo-memory.socket` and `journalctl -u neo-memory` on the server say why. neod tries again, after longer and longer pauses.

The index and the model stay when `memory` is switched off, until `uninstall.sh --purge-data`.

## Where it is stored

- On neod's own disk, `/var/lib/neo/memory/`, sealed with one key per project. The keys are in neod's secret store.
- Or on the NAS, `<neo share>/<box>/memory` (Storage and settings, **Move to the NAS**). The files there are encrypted and
  cannot be opened on the NAS; use Export. When the NAS does not answer, computers keep their conversations and send later.
- **A move takes what neod knows.** On the old place it removes only the files it has copied and checked (and what you have
  deleted), and folders only when they are empty. Anything else stays; the Storage page says how many files and how much
  space. A file with other content under a name neod is about to use is set aside as `…mem.kept`, not written over.
- Beside them, never backed up: the list of what was deleted and decided (`/var/lib/neo/memory-deletions/`), the search
  index (`/var/lib/neo/memory-index/`) and its model (`/var/lib/neo/memory-model/`).
- **The search index holds readable text on neod's own disk, open only to neod and root, never on the NAS and never in the
  backup.** It can always be built again from the stored conversations.

**Export everything** makes one file while it is downloaded and asks for your password. **The file is not encrypted.**

## How long, and deleting

Conversations are kept 12 months unless you choose 3, 6, 24 months or no limit. A shorter time deletes what is older at once.

You can delete by project, by computer, by age, or everything (Storage and settings), and a project's data on its page. All
ask for your password.

- What you delete is gone from the app and from the search **at once**, with a project's key.
- **Deleting a project's data, or forgetting a project, takes every fact of it**, whoever wrote it, and the waiting text.
- Deleting by computer, by age or everything, and deleting an Assistant chat, takes the facts drawn from what goes, and what a
  model noted on its own. **What you wrote in neod or asked it to remember stays**, without the link to the deleted
  conversation and without the quoted words.
- **The keep time deletes conversations only.** Facts stay. A fact drawn from a conversation that goes loses its quoted
  sentence; one you wrote or asked neod to remember keeps it. Delete facts on the Facts page if you want them gone. A drawn
  fact counts as drawn also after you said it is true.
- Copies that the Assistant's memory tools put into a chat are replaced by a short note that they were removed. What the
  Assistant wrote in its own words stays, and so does a fact of no project that mentions a deleted project.
- **Older encrypted backups still contain it** (names, answers and keys; conversations once they are part of the backup) until
  those backups expire. Restoring a backup does not bring deleted conversations back: neod notes what was deleted and deletes it
  again before it shows anything.
- Deleting a project's data keeps its answers, so its computers go on sending if they say Yes. Choose No first to stop that.
- Deleting a project's data, everything, or forgetting a project removes the project's folder with whatever is in it.
  Deleting by computer or by age, and the keep time, remove only the files of what goes.
- **Forget project** removes everything about it: conversations, name, folder, answers and a "No on all computers". The
  computers ask again the next time it is opened.
- neod cannot prove that data is physically erased from a solid state disk, or from snapshots a NAS keeps (those stay sealed,
  and the key is gone).

## When neod takes nothing

The app says so at the top. A full disk or a NAS that does not answer passes by itself. After a restore without the list of
decisions, or when that list cannot be read, neod takes nothing until you have looked at the answers and confirmed once.

## After a restore of neod

A restore brings an older database back. The conversations on the NAS or on neod's disk lived on since then, so neod does
not replace them. The same holds for both places:

- **Only what is missing is put back.** A file that is there is never written over; where it holds more than the older
  database counts, the newer messages count again. (Putting back needs the backup to hold the conversations.)
- **What you deleted since the backup stays deleted**, by the list neod keeps outside the backup.
- **Without that list** (a new machine, for example) neod cannot know what you deleted. It asks once: "Put back the
  conversations from the backup?" What was deleted after that backup comes back too. **Yes** puts back what is missing.
  **No** leaves the files as they are and takes conversations without a file out of the lists. Until you answer, nothing is
  put back, nothing is taken out, and neod takes nothing from your computers. The question asks for your password.
- **The keep time** of the backup comes back with the database. Nothing is deleted by age until you have confirmed it in the
  app (or chosen another one).
- When the NAS does not answer, nothing is lost: neod tries again every minute. Until it is done it takes nothing from your
  computers, does not move the conversations and deletes nothing by age.
- Where the conversations are is remembered outside the backup: a backup from before a move to the NAS does not send neod
  back to its own disk. On a new machine that memory is gone and the backup's place counts.

**Sessions that began after the backup** are not in the older database, and a project first stored after it has lost its key
with it. Their files stay where they are, sealed, and are not shown. A restore never deletes them.

## Limits

- Only Claude Code, on macOS and Linux, 2.1.326 or newer. The question has been tried in the terminal; the VS Code extension
  and the desktop app may not show it.
- Sessions that Claude Code deletes on a computer (after 30 days by default) while neod is away for that long are lost.
- A very long message or output is cut, and the app says so.
- A session resumed on a second computer is stored once; its second part counts as that computer's.
- Two checkouts of one repository that both have stored conversations stay two projects.

## Who is called

Computers send to your neod only, at its private name over HTTPS. Memory makes two calls outside: the download of the search
model from `huggingface.co` (below), which sends nothing of yours, and, only while **Draw facts** is on, the calls to
`api.anthropic.com` described under [Facts](#facts), which send conversation text.

## The search model

Search by meaning needs a language model that runs on neod: Granite Embedding 107M Multilingual by IBM (Apache 2.0). neod
downloads it once, about 437 MB, from `huggingface.co`, when Memory is switched on. It takes only the exact files it was
built for (size and checksum), and nothing about you or your conversations is sent. A download that breaks off goes on where
it stopped. neod does not start it unless 2 GB stay free beside the model.

When neod cannot reach `huggingface.co`, put the files there yourself. Download `model.onnx`, `tokenizer.json` and
`tokenizer_config.json` from
<https://huggingface.co/ibm-granite/granite-embedding-107m-multilingual/tree/d6cffd338414d6a1c1f5decfad5fec62eebc90d5>, copy
them to neod, and in their folder run:

```sh
to=/var/lib/neo/memory-model/granite-107m-d6cffd33
sudo install -d -o neo -g neo -m 700 /var/lib/neo/memory-model "$to"
sudo install -o neo -g neo -m 600 model.onnx tokenizer.json tokenizer_config.json "$to"/
sudo systemctl restart neo
```

neod checks them and uses them. `NOTICE` in that folder names the source and the licence.
