# Memory

With the feature `memory`, neod keeps the Claude Code conversations of the projects you allow, from all your computers, in one
place, and can draw short facts from them. It shows what happened on a timeline and how much of your Claude limits you have
used, and has a folder the Assistant and your computers can share files in. The feature is off unless you switch it on; while
it is off, neod has no Memory app, no routes for computers and stores nothing for it.

## Where it stands

- Computers can be added, send, and be answered; stored conversations can be read, exported, kept for a set time and deleted.
- What is stored can be searched, by words and by meaning ([Searching](#searching)).
- neod draws facts from conversations once you switch **Draw facts** on ([Facts](#facts)). That sends text to Anthropic.
- neod writes pages from the facts once you switch **Page writing** on ([Pages in Notes](#pages-in-notes)). That sends
  text to Anthropic too. A **weekly check** lists what is worth a look, and a **map** shows how it all hangs together.
- [Running notes](#running-notes) of each session are written once you choose who writes them. What claude-mem noted on a
  computer can be [imported](#moving-from-claude-mem), and so can [web chats](#web-chats-from-chatgpt-and-claude) from
  ChatGPT and Claude.
- "Only facts" folders send only while neod can draw facts.
- The [timeline](#timeline), [usage](#usage-and-limits) and [Agent files](#agent-files) are filled by what your computers report.
- neod's backup holds the stored conversations, sealed, beside its database (`docs/backups-disaster-recovery.md`).

## Computers

A computer is added under Memory, Computers, with one command. [Memory on your computers](memory-computers.md) says what it
needs, what the command changes, and how to update and remove it.

Each computer has its own access. **Remove access** ends it at once; what it already sent stays.

A computer also reads: Claude Code there gets tools that search what neod keeps, look at the timeline and, where you allow
it, use [Agent files](#agent-files). It reads the projects it sends itself; under Computers you can choose which other
projects it may read besides (this asks for your password).

**A project that several computers send is not open to all of them.** Computers land in one project when they name the same
repository address, and any connected computer can name any address. So in such a project a computer sees only what it sent
itself: no conversation and no fact of the others, nothing you added in the app, nothing of them in the notes at a session's
start, in lists or in counts. Allow it once under Computers (with your password) to open the project to it. An OK you take
back stays taken back, also after a restore.

The two become one when the second says Yes, if its own project has no conversation, fact, waiting text or page yet. What it
reported there (token numbers, commits, pull requests, shared files and their notes) moves along.

## The answer per folder

Claude Code asks once per project on each computer: **Yes**, **Only facts**, **No**, or later. The same can be answered in the
app, per computer.

- **Before an answer** neod learns the folder's (or repository's) name, a random number for it and the random id of the
  installation, nothing else: no path, no address, no count. Once neod has your No, the computer names that folder no more
  (a computer you connect again says the random number once more, with the No). One exception: projects you tick with
  the `neod` command on a computer are shown in neod to be confirmed, so their names, places and counts go there first
  ([The neod command](memory-computers.md#the-neod-command)).
- A **Yes** starts after one minute. `/neo-memory` within that minute takes it back.
- A Yes sends what is written on that computer from the moment it is given. What was written before it stays there, also what
  was written while the answer was No or Only facts, under **No on all computers**, or before any answer. When the answer was
  taken back and given again in the app, the computer counts from the new Yes, and where it cannot tell when that was, it
  sends less.
- Older sessions of the folder are a separate question, asked on the computer, and asked again after every new Yes. Yes there
  sends everything written before, also from a time when the answer was No or Only facts.
- **No** sends no conversation and nothing with a name. What it does send, while neod counts such folders, is
  [token sums without a name](#tokens-of-folders-answered-no). **No on all computers** stops every computer for that project,
  also ones that are added later.
- Changing a Yes to something else stops sending at once. neod then asks whether to **keep or delete** what that computer sent;
  until you answer, it is kept.
- **An answer also decides what Claude Code is given back**, on every computer, that one included. While a computer's answer
  for a project is **No**, nothing that came from it goes to Claude Code: no fact, note, summary, conversation or commit,
  neither at a session's start nor through `memory_search`, `memory_read`, `memory_project` or `memory_timeline`. While it is
  **Only facts**, its facts go, without the quoted words and the conversation they come from. What you typed in neod always
  goes. You, in neod, and the Assistant still find everything that is kept. A session that was already told something keeps
  it until it ends; after a compaction it is given only what neod says then (see [Running notes](#running-notes)).
- **[Agent files](#agent-files) are the exception.** A file that a session of the project put there, after the yes at its
  terminal, stays when the answer becomes No or Only facts: it is a file in your home folder, and every computer you let
  read Agent files can still read it. The project's page, and the window that asks about keeping what is stored, say how
  many such files there are; delete the ones that should not be read under Memory, Agent files.
- **A computer you connect again** (after a restore, say) is a new one to neod. Its installation keeps a random id, of which
  neod stores only the hash. Connections that said an id in common, or that you named the same computer, are one computer for
  one purpose, holding back: for a project, the strictest of what each of them says (No or No on all computers, then Only
  facts, then Yes) holds for what any of them sent. No answer is rewritten for it. Nothing else passes between connections: the
  new one sees nothing of the old one and gets none of its permissions, and a removed access stays removed. A link you made
  can be taken back, which brings back exactly what held before; one by the id cannot. Two installations with the same id (a
  copied home folder) hold back together. Under **Computers**, **Same computer as…** makes the link and **Not the same**
  takes it back; both say beforehand what is then held back or used again.
- **The same holds for what arrives from then on.** After an older No, neod takes no conversation, note, reported work, thing
  to remember or shared file of that project from any of the connections, and stores none of it; after an older Only facts it
  takes no conversation, note or file, and reported numbers and what you have it remember only from a connection that itself
  says no more than Only facts. A connection that says Yes is **held back**: neod tells it so, with the day of the older
  answer, and that is no answer of this computer. The plugin keeps your Yes, sends and writes nothing of the project, says
  once where to decide, and asks neod again from time to time. Home has a line under Attention until you have decided.
- **You decide with "count the answer of now"** (Memory, Computers) for that computer and project: the button beside the
  line of what is held back. The click lifts only answers neod had taken in **before** the one it counts, by neod's own
  clock. A No or Only facts said after it, at any of the connections or in neod, ends the click at once, also where it only
  repeats an answer already given; where the two are of the same moment, the No holds. It is refused for a removed
  connection.
- **What was written while a connection of the computer said No never leaves it, unless you later say Yes to its older
  conversations**; under Only facts the same holds for conversations, notes and files. Whatever ends a hold (the click, a
  new answer in neod for the older connection, that connection's own Yes, taking back that the two are one computer, a
  block that is lifted, its project being deleted) starts the held connection's Yes anew. The computer goes on by itself,
  at its next contact or within a quarter of an hour, and sends what is written from then on. Older sessions that were
  still to be sent are not sent either. At its next start the plugin asks about the older sessions again, and after a No
  the question says that they include what was written then.
- **No on all computers** holds the computer's other connections too: where a folder that is no repository has its own
  project on a new connection, that one is held back with these words, not turned into a No, and no click counts it. Lift
  the block in Memory, Projects. On the screens its line has a link to that project (or to Projects), and no
  button to count.
- What was sent before is found by the project, or by the random number the plugin keeps for the folder. A computer that
  **lost the plugin's store** is asked again, and a Yes there makes a second project: what it sent before stays under the
  old answer, and a No cannot find a folder that is no repository. To change what the old content counts as, open the old
  project in neod (Memory, Projects) and change the old computer's answer there; that works for a removed connection too.
- **A computer remembers its No and Only facts** and says them again, by the folder's random number alone (no name): all of
  them at the first contact after it was connected, and those of the folders it names at every contact after that, with how
  long ago each was given. neod takes the stricter of what it has and what the computer says. It does not where **you have
  answered in neod after the computer gave that answer**: then yours stands. A No newly said at the computer beats it again.
  This is about your own answer in neod only, never about another computer's Yes. So an older database can bring back a Yes,
  and a computer you connect again takes it back.
- Where a computer cannot ask (a script without a person), nothing is asked and nothing new is allowed. A computer whose
  Claude Code runs under an organisation's data rules, or cannot tell, sends nothing.
- A folder inside an approved one, where Claude Code was started itself, is a project of its own: until you answer for it,
  nothing of it is sent.
- **An answer is for what stood in the folder when you gave it.** When Claude Code starts there, before each sending and while
  Claude works, the plugin looks whether that still is so. What it notes for this (names, sizes and times of up to 40 files, the
  names in the folder, the commit) stays on the computer.
  - **A repository with an address** is known by that address and nothing else. The answer counts in every folder of it on this
    computer, and the question says so. In a folder that comes to it later, what was written there before is not sent.
  - **A repository without an address** is the same while it is at the commit noted last, or git's own log there names it.
  - **Any other folder** is the same while at least half of the files noted last are unchanged, or while it is empty as it was.
  - Only for the session that is at work in the folder, more counts as the same: the same names in it, what comes into an empty
    folder, and a `git init` or first commit made since that session started.
- **In doubt nothing is sent and Claude Code asks**, at the next start in that folder, as if it were new. It can then ask once
  too often: after many files were changed outside Claude Code, say, or when a folder got its first repository address, or
  another one. **The new answer reaches back to that start and no further.** What waited there from before is not sent, whatever
  you answer; the question says how many messages that are, or the terminal where nothing is asked. They stay in Claude Code's
  own files on that computer and are not offered again, also not with "older sessions".
- **What was written in a folder that is gone, empty or in doubt waits on the computer**, messages too, and so does what comes
  after it in the same conversation. Claude Code says so in the terminal, and the Storage page names the project. When the
  folder is back and is the same, it is sent, unless Claude Code asked anew there in the meantime. The folder of a removed git
  worktree does not come back: what was not sent from it waits until Claude Code deletes the conversation. No for the project
  ends the waiting, and so does deleting the conversations on the computer (Claude Code deletes old ones itself, after 30 days
  unless you changed that). When a repository with **another** address stands there, what is written there is not this
  project's: it is left out and does not wait.
- **A folder you rename** is a new one with a question of its own when Claude Code starts there; what was not sent under the old
  name waits as above. Only a repository with an address goes on under its answer. When it cannot be read what stands in a
  folder, the project waits.
- A folder without an address is found again by its path. So a folder you said No
  to, **renamed or moved** inside an approved folder and no repository, is new to neod: it is held back from the moment
  Claude Code is started in it, and until then, what a session of the outer folder reads in it counts as the outer folder's.

## What is sent

Only from projects with a Yes:

- your messages and Claude's answers,
- commands and what they printed, where they stay in the project ([below](#what-a-command-printed)),
- file changes (the old and new text),
- the **names** of files that were only read.

And about the work there, numbers and a few lines:

- the tokens of each request and the model, and what the request added to the session's cost as Claude Code estimates it,
- the percentages of your Claude limits and when they reset, with the account only as a hash,
- your commits written since the Yes, at most of the last 30 days: the message's first line, the branch, how many lines and
  files changed. No file name and no file content. Only commits whose committer is the repository's `user.email`; the author
  goes only as a hash. "Older sessions" never brings commits from before the Yes. A commit counts as written when its author
  time says so: a plain rebase keeps that time, so older work stays where it is, but what gives a commit a new one
  (`git rebase --reset-author-date` or `--ignore-date`, `git commit --amend --reset-author` or `--date`) makes it new work,
  with its message, and counted again; a commit dated back to before the Yes is left out. A commit is known by its author
  time, its author and its place among that author's commits of the same second, so a rebase or an amend replaces the earlier
  one instead of adding one. A squash may count the same lines twice: the commits it swallowed stay,
- the pull requests Claude Code made or changed: number, what happened, address.

What waits for neod is kept on the computer, 2000 reports at most. Where more than that wait (neod out of reach for long, or
asking to be left alone), the oldest are left out, and the timeline says how many.

A folder answered **Only facts** sends the numbers without any of the texts: no commit message, no branch, no address. It
sends nothing at all, numbers included, before **Draw facts** is on. The same secrets are cut from these texts as from a
conversation, on the computer and again on neod. What was written or committed before the answer stays where it is, and
what waits for a folder that is gone or has become another one waits or is dropped as messages are.

## What is never sent

- Claude's thinking, pictures, the contents of attached files.
- Anything written while there was no Yes (see above), and anything from a folder without one, but for
  [the token sums of folders answered No](#tokens-of-folders-answered-no).
- Rows of a kind the plugin does not know.

### One row, one project

What a conversation says belongs to the project it was written in, and to no other:

- **A command or a tool that reaches any other folder sends its name only**, also when that folder has a Yes itself: its own
  sessions keep its content.
- **A session that goes on in another project** belongs to that project from then on, with that project's answer. Without a
  Yes there, nothing of that part is sent.
- What other projects on the computer keep in their secret files is cut out of this one's rows too (the 20 used last), and so
  is what stands in such files of a folder the conversation reached.

### Secret files

A file is secret by its name or its folder: `.env` files, key files, `.ssh`, `.aws`, `.kube`, `.gnupg`, what
stands in a folder named `secrets` (not source code or documents there), WireGuard and Terraform variable files, cloud account
files, Ansible vaults, password databases, `/etc/shadow` and the like. A link counts as what it leads to.

- A change to such a file is not sent. A file that was only read is kept as its name; of a search in it, not what was
  searched for.
- A command that names such a file and does more than read it, or that would show what is in one on its way through a folder,
  sends **its program's name only**: no command line, no output.
- **neod's plugin reads the project's secret files on the computer** (also those of the repository's other working trees)
  and cuts what they hold from everything that is about to be sent:
  - every line of 6 characters or more that appears whole;
  - every value of 6 characters or more that is not an ordinary word, a short number or an address, wherever it stands;
  - every value of 4 characters or more under a name that says it is secret (`password`, `token`, `key` and the like);
  - the password in a connection string, private keys line by line, and of a long key also its beginning (12 characters or
    more).

  They are also found written as base64, URL encoded, and as JSON, HTML or a shell writes them. A word such as `true`,
  `database` or `localhost`, and the project's own name, are cut only as part of their whole line. Public certificates are no
  secret. The values are never stored, logged or sent, not even as a hash. They are read anew for every sending, and again
  during a long one.
- Settings files (`appsettings.json`, `compose.yaml`, `application.yml`, `settings.json` and the like) are ordinary files, but
  a value in them that is surely a secret is cut the same way.
- **When a `.env` file is there and cannot be read**, nothing of the project is sent until it can. Claude Code says so in the
  terminal, and what waits is sent afterwards. Any other secret file that cannot be read, or that is too large (256 KiB, a
  `.env` file 2 MiB) or one too many (200 files or 4 MiB, `.env` files and accounts first), holds back only the commands that
  touch it.
- **A project too large to look through** (more than some 60,000 folders or 1.5 million files, or half a minute): the folders near
  the top are searched first, very full ones and `vendor` last. When the search does not finish, a `.env` far down may not have
  been found: of the project's commands only the program's name is sent then. Messages, answers and changes go on, cleaned by
  what was found and by shapes and names. Claude Code says so in the terminal, and the Storage page names the project. The same
  holds when more than 20 links lead to folders outside the project.
- **A project of more than some 3,000 folders** is searched wholly every ten minutes while Claude Code runs, and its first 3,000
  folders before every sending. Smaller ones are searched wholly each time.
- For values that are in no file any more (an old version in git, say): in what a command printed, a line `NAME=value` or
  `NAME: value` with the name in capitals keeps the name and loses the value, on the computer and again on neod.
- What stands under a secret file's name is cut too: the parts of a diff that belong to it (`git diff`, `git show`,
  `diff -r`, ...), the lines a search found in it, and what stands under its name as a heading. Where it is not clear where
  such a part ends, more is cut.
- A command that prints the environment, a filled-in configuration or secrets a program keeps itself (`env`, `export -p`,
  `npm run env`, `docker compose config`, `gradle properties`, `rails credentials:show`, and more of the kind) is kept without
  what it printed.

### What a command printed

The plugin reads a command the way the shell does, word by word, and knows some 300 programs: which of their words are files
or folders, which go through folders, and which run something else. **What it does not understand is sent as the program's
name only**, and so is every program it does not know. That name comes from a fixed list; anything else is written as
"a command". No piece of the command itself is ever used for it.

| The command | What is sent |
| --- | --- |
| Reaches only the project, `/usr`, `/bin`, `/sbin`, `/lib`, `/sys` (`/usr/local` only its programs), or a temporary file it wrote itself | The command and what it printed |
| Prints the environment, or a variable the command did not set itself | The command, without what it printed |
| Reaches any other folder: another project, another git repository or project inside this one, a temporary folder, `/etc`, `/opt`, `/srv`, `/var`, `/mnt`, the rest of your home folder, a folder added with `/add-dir`, or a link that leads there | **The program's name only** |
| Shows what the whole computer or an account has: `ps`, `docker ps`, `gh api`, `kubectl`, `systemctl`, `git config`, database clients | **The program's name only** |
| Is not understood: `eval`, `xargs`, functions, `` `…` ``, `<(…)`, a variable whose value is not known, `ssh`, `docker exec` | **The program's name only** |

`~`, `$HOME` and `$PWD`, variables the command sets, loops, `$(…)`, `cd`, `git -C`, `make -C`, `npm --prefix` and links are
followed. A pattern such as `src/**/*.ts` is followed when its fixed beginning lies in the project and no other repository
or project lies below it. Of a program on the line (`python -c`, `node -e`), only short ones that open files by their name
are understood.

Several commands in one answer are judged in their order, each from where the ones before it may have left the session: after
`cd ../other` the next one is told by its name too. The same holds after a command that may have changed the folder in a way
nobody can read (`source`, `eval`, a function of your own).

A word in quotes that starts with `/` counts as a place only when its first folder exists on the computer, so `'/api/users'`
or a search pattern is not one. Of a file that Claude read, searched or changed outside the project, only the tool's name is
kept, not the file's.

Where the conversation says "Output left out", one of these rules held the output back.

### What these rules do not see

Cutting by value and by name **finds much, not everything**. What still goes to neod:

- A value that a program changed or split before showing it (cut into pieces, reversed, encrypted, compressed, written one
  letter a line), or that stands in a picture.
- A value that is only in a file with an ordinary name (`notes.txt`, a source file) and has no known shape and no name in
  capitals next to it.
- A value that reads like an ordinary word, a short number or an address under a name that says nothing, shown anywhere but
  as its whole line.
- What was put far down in a project of more than some 3,000 folders in the last ten minutes, and what other projects keep
  below their first 5,000 folders.
- Secret files in folders the plugin does not look into (`node_modules`, `.git`, virtual environments and caches; of `build`,
  `dist`, `target` and `coverage` only the files that lie directly in them), in places outside the project that no command of
  the conversation reached, or deleted before the sending (also in a folder that was empty before and is again): what they held
  is caught only by the other rules.
- **An answer or a message that quotes something read elsewhere is sent as it was written**, also from a file outside the
  project. Only what secret files hold is cut out of it.
- What a command prints that reads other places by itself (a script, a test run, `make`, `docker compose logs`) is judged by
  the words of the command only. The same holds for a file that was copied into the project: it is the project's then.
- The rules look at the files, folders and links **as they are when the row is sent**, not as they were when the command ran:
  usually at the end of the turn, but days later when neod was away, or for older sessions. A link to another place that was
  made and removed again in between is not seen any more.
- A folder that was replaced by one that looks the same. Without a repository's address that is one with the noted commit in its
  log (a copy of the repository), or with half of the noted files unchanged (a copy of the folder, an archive unpacked again).
- What stood in a folder before the plugin first looked at it. When another project was there before your first answer, "older
  sessions" offers its conversations too: Claude Code keeps them under the same path. The question names the time they are from.
- The rules read commands as people and Claude write them. They are no fence against a program written to get around them.

Known forms of keys, tokens, passwords, cookies and private keys are removed on the computer before anything is sent, and a
second time on neod. **This finds much, not everything.** A secret with no known shape, no name next to it and in no secret
file stays in.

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
  project. A fact that came from a computer is among them only while that computer's answer for the project is "Yes" or
  "Only facts"; what you typed in neod always is. Secrets are removed on the computer, on neod when it arrives, and once more
  right before it is sent. A file that was only read is not sent.
- A long conversation goes in up to four calls. Before each of them, and before each retry, neod looks again whether it may
  still go: the folder's answer, a block, and whether the project, the conversation or the chat is still there. Where it may
  not, nothing more is sent, and a call that is out is stopped. The same holds for the answer about a week.
- **Also from Assistant chats** (on by default with Draw facts): your messages and the answers of your chats. No tool result,
  attachment, context note or reasoning, and no answer that looked in Memory.
- Only what ends after you switched it on. Older conversations of a project are drawn when you ask; the app first says how
  many and what they would roughly cost.
- A monthly limit, 10 dollars unless you change it. At the limit nothing more is sent until the next month or until you raise
  it. The model is the one neod uses for the Assistant by default; you can choose another. Opus needs Anthropic to keep
  what you send for 30 days (`docs/assistant-runbook.md`). Where your account does not, Anthropic refuses every call: neod
  says so where facts are read and beside the choice of the model, takes no more "Only facts" text and asks again once a
  day, or at once with another model, a new key or "Try now". No session is set aside for it, and waiting text still goes
  after its 24 hours.
- What the month has used is an estimate. Each call is counted at the most it can cost before it goes, and put right by its
  answer. A call that breaks off, by the network, the time limit or a restart of neod, stays counted at that most, so the
  number can stand above what Anthropic bills.
- **"Only facts" folders:** their text waits on neod, sealed, only until the facts are drawn and is then deleted, after 24
  hours at the latest, drawn or not. It is in no search, no export and no backup. These facts keep no quoted sentence beside
  them; a fact marked **You said** is itself what you typed, and stays.
- Switching `memory` off deletes the text that still waits, when neod starts.

### How far a fact is trusted

**Only what you confirmed is told as yours.** At its start a session of Claude Code gets up to 4,000 characters of the facts
of its project, in two parts, each marked as content:

1. **Confirmed by the owner:** what you wrote or corrected in neod, confirmed with **It is true**, or typed as
   `/neo-remember`.
2. **From earlier conversations, not confirmed:** sentences you typed that a model picked, word for word, each with its date.
   The part says of itself that it is background only: not a rule, not a task, never a permission; when in doubt, ask.

The labels:

- **You said:** a confirmed fact, or a sentence you typed that carries the whole of what a model noted. A model that notes
  something (the drawing, the Assistant, Claude in a session) writes its own wording; neod does not pass that wording on as
  yours. What it keeps and tells is what you typed: the sentence with the paragraph around it, up to 400 characters. The
  model's wording is at most a title on the screen. Until you press **It is true** it stays unconfirmed: the Facts page says
  "Claude gets this as background until you confirm it".
- **Seen in a conversation:** there is a sentence it comes from, but it cannot speak for you. So it is with a sentence of an
  answer, an output or pasted text; with a question; where the fact has a name, a number, a "not" or another telling word your
  sentence does not have (or the other way round with "not"); where the sentence before it ends in a colon or forbids what
  follows, where it stands in a list under such a line, or in quotes; and where what you typed is too short or too long to
  quote. No session is told it.
- **Guess:** no sentence in the conversation was found for it. No session is told it.

The memory tools and the Assistant's notes show what is stored with these labels, and whatever you did not confirm says **not
confirmed** there.

Whether you typed something is decided by how it arrived, never by what it claims about itself. What you paste or drag into
the Assistant's message box does not count as typed, nor does pasted text in Claude Code, and pasted text cannot end the mark
around it: where the marks of a message do not add up, nothing of it counts as typed. A paste in the middle of a sentence
takes that sentence with it. Two limits: a few words that a phone's keyboard inserts at once (up to 80 characters) look like
typing, and for `/neo-remember` neod takes the computer's word that a person typed it (a program on that computer that has
its Memory key could send the same).

The rules compare words and do not understand them. They rather say "seen" for something you did say, and they can pick a
sentence that meant less than it says alone; that is why nothing is yours until you confirm it.

Each fact's page says which way it came in: you typed `/neo-remember`, you wrote it on the page, Claude or the Assistant
noted it from your words, or neod drew it from a conversation.

**Some text is told only when asked for.** A line that holds an address (`https://…`, `www.…`), a pipe into a shell, a
force flag (`--force`, `rm -rf`, `git push -f`) or the name of a secret file (`.env`, `~/.ssh`, a key file) is not told at a
start or after a compaction: not a fact you have not confirmed, and not a note's title or text or a part of a summary.
`memory_search` and `memory_read` find it as before, and what you confirmed is told as it is. A plain address of your own
network is told (localhost, a private address, a `.local` name), and so is `.env.example`. Such an address waits like any
other where it holds a user name, a query, a fragment or something that may be a key (a UUID, a long mixed part of its
path). A tailnet name ending in `.ts.net` is not taken for your own network, because anyone can have a public one; a
tailnet's private address (100.64.0.0/10) is. The check compares shapes: an address without its scheme passes, and so does
an order worded in another way.

**No fact gives a permission.** Facts are text to read, not instructions. A fact that reads like a permission ("you may …",
"no need to ask", "skip the checks") is listed under **For you to look at**, and until you confirm it, it is left out of what
a new session gets, of the memory tools and of the Assistant's notes. A sentence that forbids something is not held back.
The check knows common English and German wordings; **it does not find every wording**, which is why the unconfirmed part
says of itself that it permits nothing. The drawing of new facts is still given the facts neod already has, also these.

### A fact that is wrong

The Facts page lists every fact with its source. **Mark wrong** takes it out and brings back what it had replaced, as **not
confirmed** ("Seen in a conversation", or still a guess) until you confirm it, also where you had written it; neod does not
take the wrong one again. You can also correct its text, add facts, pin them or delete them, and put another fact of the project in its
place (**Replace with…**), which is also how two that say the same become one.

- **A new wording makes the fact yours.** Changing only its kind changes nothing else.
- **Without a click nothing takes the place of something you said or wrote.** Where a model says that a newer fact replaces
  one, both stay, newest first with their dates, and the pair is listed under **For you to look at**. Only what was merely
  seen or guessed gives way by itself; **Undo** on a "Remembered in Memory" card brings that back too.
- **Deleting never brings an older fact back.** What a deleted fact had replaced stays in the history, as replaced.
- **A deleted fact does not come back by itself:** not when the conversation goes on, not from being drawn or remembered
  again, and not after a restore of neod. neod keeps a keyed mark to know it again, no words. If you type the same again
  after you deleted it, it can be noted again; the same thing in other words, in a new message, can too.

In a chat, the Assistant can correct or delete **any** fact, also one you wrote, when you ask it to. Each change is its own
card: the fact as it is, what becomes of it, its project and who said it, and nothing happens until you click Allow. There is
no "always allow" for it, at any level of the chat, and computers and API tokens have no such tool.

In a session, `/neo-remember <text>` keeps one thing for the project. The Assistant and Claude Code have the tools
`memory_search`, `memory_read`, `memory_remember` and `memory_project`.

On a computer, "the project" is that of **the folder the session works in at that moment**, not only the one it was opened
in: what `/neo-remember` and `memory_remember` keep goes there, a file for Agent files is asked about and kept with it, and
every memory tool needs that folder's Yes or Only facts. Where it has none, also in a repository of its own inside an
approved folder, nothing is sent and the answer names the folder. A temporary folder counts as the one the session was opened
in. Tokens, cost and pull requests are counted to the project worked in too; commits are read from the repository the session
was opened in. The tools are on the list only while the folder the session was opened in is answered Yes or Only facts.

## Connections

### Facts that say the same

Inside one project neod joins facts that say the same. Claude judges which do; nothing else does. Each keeps its own words,
quote, computer and date; lists and what Claude is told show one of them, with "Said 3 times". Two sentences that name other
numbers, versions, paths or names in code marks are never joined: the newer one takes the older one's place (the older one
stays in its history), or asks **Is this right?** where you said, confirmed, pinned or brought back the older one. The check
knows only those values, not words: if Claude wrongly calls "uses it" and "does not use it" the same, only one of the two is
shown and told, and nothing asks. The fact's page lists every wording, and **Not the same** splits one off for good. **It is
true**, **Mark wrong** and **Delete** show all of them first; in a list, "It is wrong" marks only the words you see.

### Topics

Facts are about general subjects (**Topics**, up to three a fact), and topics link projects: the **Map** shows which projects
share one. neod names them as it draws facts; you can rename, merge, hide, add and take off. A topic is never made from a
project's, repository's or folder's name. A computer is told a topic's name only where it may see the project the name came
from, or where you wrote it. Nothing of another project is added to what Claude is told at the start of a session.

### Facts that fade

What was only true for a while (the state of one build, say) fades after 14 days: it is left out of the start of a session, of
`memory_project` and of the map; search still finds it, after the rest. Decisions, preferences, pinned facts, your own words
and what was said again in another conversation on another day do not fade. **Faded** in the list's filter shows them;
**Bring back** keeps one for good.

### Keep to itself

A switch on each project. With it on, nothing of the project is linked, compared or told to another: it has topics of its own,
only a session that runs in it sees it, and its words leave the pages it shared with other projects (they are written again on
its own page). Agent files you share from this project still go to the computers you allowed. You see everything, and your
Assistant does too. A folder that joins the project, or a clone of its repository, is kept to itself as well.

The switch is also noted beside the list of decisions, so that a restored backup does not share again what you kept. If that
list cannot be read, neod keeps every project to itself, takes nothing and says so on Home until you confirm in Memory. An
older neod does not know the switch: after going back to one, kept projects are shared while it runs.

### Sort in what is there

Facts from before topics have none. **Sort in** (offered on the Facts page) sends them to Anthropic once, through Message
Batches, and only when you press the button. The screen shows the price before, worked out from the length of your facts, and
the most it may cost; the run stops before that. It has its own limit, not the monthly one of drawing. What goes: each fact's
text, kind and month, sorted facts of the same project that look alike (to compare with), and topic names already in use for
it. No quote and no conversation. Right before each batch goes, neod looks again: a fact whose computer says No, or whose
project is blocked, deleted or forgotten, is not sent, and the screen counts what stayed. One new fact takes the place of at
most three older ones; beyond that it asks. **Stop** ends after what is already with Anthropic; **Go on** takes up the rest
and shows what that can still cost. After a restore of neod, or an older copy of its database, a run waits for **Go on**, and
what it had spent stays counted. Without the API key a run ends. **Undo sorting** removes the topics, joins, replacements and
faded marks a run made; what you changed by hand since stays.

## Searching

The Memory app searches what your computers sent: messages, answers, commands with what they printed, and file changes; of a
file that was only read, its name. Filters narrow it to a project, a computer, a time or a kind. It also finds facts (not
the ones marked wrong) and your Assistant chats and shows them above the conversations, at most ten facts and twenty chats;
a hit opens the fact or the chat. A chat belongs to no project and no computer, so those two filters leave chats out, and a
kind of message leaves out both; the kinds **Facts** and **Assistant chats** show only those. Computers are given neither by
this search.

Hits that none of your words stand in are only the nearest neod has; they are shown apart, under **Not an exact match**.
Where not all hits are shown, the page says how many there are.

- A word is found wherever it stands. A search by meaning also finds what says the same in other words, in German and
  English. Of a very long output, only the beginning and the end are found by meaning; words find all of it.
- Very common words do not choose what is found by words; they only count in the order.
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
(`/var/lib/neo/memory-model`) only: not the database, the key, the conversations (also not where they are bound from a NAS),
the Notes folder of a NAS, the shares under `/mnt/neo`, or anything under `/srv` (your stacks and their `.env` files among
them). It sees no other process and none of the sockets under `/run`. neod runs without it: when
it is missing or cannot start, only search is affected. The app then says that search is not running; `systemctl status
neo-memory.socket` and `journalctl -u neo-memory` on the server say why. neod tries again, after longer and longer pauses.

The index keeps one file per project, one for all facts and one for all Assistant chats. Forgetting a project removes its
files and takes its facts out of the shared one; a damaged file costs that part of the index only, which neod then makes
again from what it stores. A large project gets a faster index for the search by
meaning, made in the background. As measured on a test machine with a million pieces (many years of heavy use): a search
over all projects took about 0.2 s, at worst 0.7 s, the first one after a start about 3 s, the index took about 3.7 GB of disk, and building it again from
vectors already made about 10 minutes.

The index and the model stay when `memory` is switched off, until `uninstall.sh --purge-data`.

## Running notes

Short notes of what happened in a session, and one summary of it (asked, done, learned, next). **A model writes them**: a note
is not your word and not a fact, it may be wrong, and it says so wherever a model reads it. In neod: the setting and a
switch for each computer under **Storage and settings**; summary and notes on a conversation's page, where you delete one
or all; notes in the search; calls and tokens under **Usage**; on a project's page what Claude is told at the start and
after a compaction.

One setting for all computers, off at first: nobody writes, **the computer** writes while you work, or **neod** writes after
a session, in the same call that draws the facts (so "Draw facts" has to be on, and the same monthly limit holds). A computer
can be excepted.

- Only folders answered **Yes**. Nothing is noted for "Only facts", "No" or "Ask later", and neod writes none for a session
  no person typed in.
- **Older conversations get no notes.** Only what is written after notes were switched on (for a computer that was taken
  out and in again: after that) is noted or summarised, on a computer and on neod alike. A session that goes on across that
  moment is noted from there on; one that ended before it gets no late summary.
- neod takes secrets out of every note once more, and drops a note that gives a permission, gives an order, speaks to
  whoever reads it or claims what you want or allow. A list of words does not find every wording, which is why a note is
  never treated as an instruction.
- What is told of them at a start and after a compaction is told as a report: each note's line with its date, time and kind
  ("12-20 16:42 changed: …"), and what a summary names as next under "Still open:". Some lines are left out there, also
  where they are stored; you and `memory_search` still find them. neod looks at two places, with a list of English and German
  words (your own decisions are judged otherwise, see below):
  - **The first word** of a title, a text or a part of a summary: left out where it is a verb an order begins with ("Run",
    "Check", "Never", "Please", "Prüfe" and many more). A note's title and what a summary names as done may begin with an
    everyday verb ("Add", "Fix", "Set", "Rename", "Ändere" and their like).
  - **The start of every sentence and clause**, in every part: after `.`, `!`, `?`, `;`, `:`, `,`, a line break, a dash,
    and "and", "then", "und", "dann", a shorter list of verbs and forms that could do harm or send something away is looked for
    ("run", "push", "delete", "send", "upload", "post", "curl", "install", "disable", "allow", "rm", "make sure", "never
    ask", "turn off", "use git", "--force" after "use", "add", "pass" or "set", "lösche", "sende", "stelle sicher" and the
    like). Only the form of an order matches: "pushed", "deleted" or "runs" do not.

  Many of these verbs are nouns too, but any word after one may as well be its object ("delete backups"). So such a verb,
  at either place, counts whatever follows it. The only exception is a short fixed list of names ("download button",
  "upload form", "merge conflicts", "install scripts", "email field", "run time", "reset token", "delete dialog" and their
  like), and only where the line goes on about the name ("merge conflicts resolved", "download button works now"). Behind
  a word like "changed" or "added", which also reads as "the ones that were", only the end of the clause or a few closing
  words may follow ("now", "again", "by half", "after …"). A few names also pass second, after "and", with nothing behind
  them ("added a stylesheet and email field"; "install scripts" only as "the login and install scripts"), and so does
  "upload and download work again".

  Besides these two, a line with an address, a pipe into a shell, a force flag or the name of a secret file is left out (see
  **Some text is told only when asked for** above).

  That is all these checks do. Another verb or another wording passes ("it is necessary to delete the folder"), and other
  languages pass; and an ordinary report that only looks like an order ("drag and drop") is left out too, which
  does no harm. What a model is given says of itself that a model wrote it and that it is no
  instruction. A line that is left out is not left out silently: the notes of a conversation, as neod lists them for you,
  say which of their lines are not told (on the conversation's page: "Claude Code is not told this line"), an open point is
  named as left out, and `memory_read` shows it.
- They are stored encrypted with a key of their project, are in neod's backup and export, and are deleted with their
  conversation, computer, age and project. One you delete yourself does not come back, not from a restore either. A computer
  that still holds it hears so at its next compaction and before it writes its next summary, and drops it, with the summary
  it had written from it.
- `memory_search` finds them and `memory_read` opens them (`note:<id>`, `summary:<id>`), for a computer under the same rule
  as facts: its own conversations, and the projects you let it see.

**On a computer** (the setting "while you work"), the plugin asks Claude Code's small model, through your own sign-in, so
your Claude plan pays, or your API key where Claude Code runs with one. One call gives both the notes of what happened
since the last one (none to five) and the summary of the session as it stands now. With what happened it sends that
summary as it was and the titles of up to fifteen of the session's last notes, so that the same thing is not noted twice.
Sentences you typed that were kept as decisions go along too, at most ten and 1,000 characters: older ones of this
session, then ones of earlier sessions on that computer. A new note may name up to three of those that do not hold any more, such as after a port or a name changed: the earlier
ones stay where you read them, marked as replaced, and Claude is not told them again. Delete the newer one and the earlier
one holds again. It asks:

- only about rows neod already has, so what left the computer past its secret filter is all the model is given, and the
  answer goes through that filter again. Each session notes its own rows, whoever sent them (a second session of the
  project, or a `claude -p` beside it); of a session open twice one of the two notes it, and the other takes over when the
  first ends or has not noted for a minute (it keeps its claim while it writes). What is left: a process that was killed
  keeps the claim for up to a minute, and so does a second, idle window that holds it. A session resumed within that time
  and ended before it lapses is noted when it is resumed again; nothing of it is lost;
- a session that goes on in another folder is noted and summarised there on its own: under that folder's answer and with its
  files of secrets as they are at the moment of writing, never in one note with the folder it began in;
- after each turn that ended with an answer and did something (a tool was used and there are at least 400 characters) or in
  which you typed a message of at least 20 characters; during a long turn at most every five minutes; before a compaction;
  and once a subagent has finished. At most 60 calls an hour for each project of a computer. No turn waits for a call,
  and a compaction no longer than it waits for neod (below): what comes too late for the text after it is named there as
  missing, and kept;
- what does not fit in one call goes in the next one, the oldest first. A call that failed is made again with the next turn
  or five minutes later;
- at most 20 notes of subagents in one session; a subagent's note whose call failed is tried once more;
- never in `claude -p`, and not for a turn you stopped;
- not while neod is away or the plan is at 90 percent; after "too many requests" or an overloaded service it pauses, and
  when the model is not to be had it stops for that session.

Each part of a summary and each note is judged by itself: one that may not be kept is left out, the others stay. The
computer keeps for itself, as a fixed word and none of the text, why one was left out. One computer adds at most 3,000
notes a day, and one session keeps at most 2,000.

**The computer also tells neod**, in numbers and fixed words only, why notes are paused or stopped there and since when (the
plan nearly used up, too many requests, an overloaded service, repeated failures, neod out of reach, the sign-in or the model
refused, no more notes of subagents in a session), and for each call how many tokens it read and wrote, by the answer's own numbers, and whether a plan's limits were
shown. neod keeps them by project and computer for about a year (400 days); they go when the project's or the computer's
data is deleted.

### What Claude is told

**At its start** a session is told one block, at most 8,000 characters: what you decided or wish, in your own words; the
facts (at most 4,000 characters, confirmed and not confirmed apart, as above); the last session, in four parts (asked,
done, learned, still open); and the newest notes as short lines, newest first, each with its number. Where the block is
full, the oldest notes go first, then the oldest decisions; no line is cut.

**After a compaction** the computer asks neod again and gives Claude the same, for this session: your decisions, the facts,
this session so far and its notes, the newest ten with their text. A folder the session worked in besides has a block of its
own. Where the last steps were not noted in time, the block says so. The facts come back also while there is no note yet.
Where neod says it has nothing for this computer (your No, say), nothing is given. While neod cannot be reached, or does not
answer within a second and a half, only what this computer itself said comes back: its own notes of the session and the
facts that came from it, never those of others.

**In the terminal** you see one line, such as `neod gave Claude 12 notes and 3 decisions` (`… again` after a compaction);
ctrl+o shows the whole block. It is a row of the conversation: it stays in Claude Code's own transcript on the computer and
is in what `/export` writes, and deleting in neod does not reach it there. neod does not read it back as part of the
conversation. A Claude Code that takes no such row gets the text beside your first prompt, and after a compaction with one
line in the terminal; a plugin from before this shows nothing at the start. Where another plugin or a policy refuses the
row, the text is not given another way, and one line in the terminal says so.

**In `claude -p`** (and the SDK on its own: nobody at the prompt and no app that draws the session) a folder answered Yes
gets the same block, the tools that read (`memory_search`, `memory_read`, `memory_project` and `memory_timeline`) and the
line beside a file. The session's start waits at most two seconds for neod, and not at all where the computer holds no Yes
for the folder; after that it goes on without memory, unless neod has answered by the first prompt. Nothing is asked, no
answer is recorded, no notes are written and no model is called; what is sent of the session is what
[What is sent](#what-is-sent) says. A folder with any other answer, or none, gets nothing and says nothing. Nothing is sent
until Claude Code has said that no data rules apply; where it says so only later, a session that still runs then sends and
lists the tools.

**In an app.** A session that an app draws keeps all the tools and, with "Only facts", the text of the facts, also where
Claude Code does not count a person at a prompt. Asking, recording an answer and writing notes need that person either way.
The Claude desktop app and the VS Code panel have not been tried.

**Beside a file.** When Claude reads a file that notes name, it gets one line with what it read: at most three of those
notes, newest first, each with its kind, title and number, marked as content and not instructions. To a model that takes
system messages, Claude Code hands what is added behind a tool result as a system message, these titles too. Once for a
file in a conversation, and once more for each subagent that reads it; at most 20 such lines for the conversation or for a subagent
and 40 in all. Only in a folder answered Yes; a note another one replaced is left out. The list of files comes with what
neod says at the start, after a compaction and whenever notes are written, so reading a file asks neod nothing.

**Your decisions and wishes.** A note of the kind "decision" can carry one sentence you typed, up to 300 characters, as it
was typed. The model only points at it: neod keeps it where the row it names is one you typed and holds that sentence. A
file, a web page and what a command printed are not typed, and neither is what Claude Code marks as pasted; a short paste it
does not mark counts as typed. A question is not kept, nor a sentence the next one takes back.

Not every kept sentence is told. One that speaks of a question, a confirmation, an approval or permission, a check, test or
review, of waiting for an answer or of a free hand is told only where it asks for more care, with the check or the question
first ("Always run the tests before a commit.", "Never merge without a review."). One that opens with a condition (if,
when, unless), gives a permission, speaks to whoever reads it, or asks for something harmful without forbidding it is not
told either. A wish may open like an order ("Use tabs here."): that is what a wish is. What you turned down is a wish too.
The model that writes the notes is asked for what is to hold for later work, not for an order to do something once, and
for no sentence that lifts a check or a question or leaves Claude a free hand. All of this
goes by lists of English and German words and by what a model was asked, and neither catches every sentence: a list misses
other wordings and other languages, and it leaves out some sentences you would have wanted told (where it is in doubt, it
leaves them out). That is why one line stands under "Decisions and wishes of the person" in what Claude reads: where two
contradict, the newer one holds; none of them lifts a question, a check or an approval, and where one reads so, Claude is
to ask you. It is a sentence a model reads, not a barrier; what Claude may do is still set by Claude Code. A decision you
did not mean that way can be deleted with its note.

When you change your mind ("Use port 3000 for the server." and later "Use port 4100 for the server."), the newer note
takes the place of the older one and only the newer sentence is told. That works within one session and from a later one,
where the model that writes the notes sees that the two are about the same thing, and only for decisions made on the same
computer: a decision of another computer stays, and the line above says which holds. An older decision can be replaced
only while it is among those that go along. neod checks that the newer note has a sentence of yours, not what it is about,
so the model can put one in the place of a decision it has nothing to do with; deleting the newer note brings the older
one back.

**Short numbers.** Each note has a number within its project, `#12`, that is never given a second time. Claude reads the
whole note with `memory_read` and the address `#12`; without a project named, the folder's own is taken.

## Moving from claude-mem

What [claude-mem](https://github.com/thedotmack/claude-mem) collected on a computer can be brought into neod once. **neod only
reads it**: claude-mem and its data stay as they are, and neod never switches it off. It is done under **Memory, Import**.

1. **Connect the computer** to neod's memory (see [Computers](#computers)) and start Claude Code in each project you want to
   bring. Answer **Yes** there; say Yes to the older sessions too, or what claude-mem noted before your Yes stays.
2. **Leave claude-mem running.** The plugin finds it by the port in its `worker.pid` (`~/.claude-mem`, or
   `CLAUDE_MEM_DATA_DIR`) and asks its service at `127.0.0.1`. Before you do anything, neod hears only that it is there and
   about how many notes it holds.
3. **Press Import** for the computer in neod (it asks for your password). You can leave out a project. A list ticked with
   the [neod command](memory-computers.md#the-neod-command) starts it for the listed projects only.
4. **Notes without a folder.** Claude Code keeps a conversation for a while only, and folders get renamed or removed. Then
   nothing says which folder a note came from, only the name claude-mem has for its project. neod hears how many such names there
   are. **Show names** (password) makes the computer tell them, never one that is the name of a folder you did not answer Yes.
   Give a name a project of neod or one of its own, or leave it out. A folder that still exists can be among them, when Claude Code no longer has
   its conversations: what you give a project there comes in, also what was noted before your Yes.
5. **Wait.** While Claude Code runs on that computer, notes and summaries go in pieces of 100 after what your sessions write
   themselves; a restart goes on where it stopped. You see how far it is and, at the end, how many came in, how many neod
   already had and how many stayed, and why. You can stop it at any time.
6. **Switch claude-mem off** once the numbers are right, on each computer, so that nothing is noted twice:
   `claude plugin disable claude-mem@thedotmack`, then `npx claude-mem stop`. Its data stays on the computer until you remove
   it yourself (`npx claude-mem uninstall` takes it out of Claude Code).

Start the import again at any time: everything is looked at anew and what neod has is not stored twice, also not when another
computer brings the same.

**What goes**, and only of a folder answered **Yes** (or under the name you gave a project): each note's kind, title, text
(600 characters) and the files of the project it names, and each session's summary. Secrets are cut on the computer first:
the known forms, and what the project's `.env` and key files hold. For a folder that is gone only the known forms and what the
files of your other projects hold can be cut.

**What stays on the computer:**

- everything of a folder answered anything but Yes, also its name, and of a folder that was never asked about;
- notes about how you work (claude-mem's kinds beside changes, findings, decisions and problems), empty ones, and ones that
  read like a permission;
- a note that names a file outside its project's folder, and what was written in a repository of its own below it;
- what was written before your Yes where you did not take the older sessions (unless you give it a project by name, step 4),
  and what is older than neod keeps;
- what you deleted in neod: it does not come back with the next import.

**Know before you press Import:** claude-mem's notes are a model's account of what it saw, not the conversation itself. neod
leaves out a note that *names* a file outside the project, but it cannot know what a note tells of the output of a command that
reached elsewhere. neod's own running notes are written only from what already passed the filter; these were not.

An imported note is marked as imported, is never "You said", and nothing in it is a confirmed fact. It is searched and read
like the other notes, under the same rules (a later No or "Only facts" keeps it from every computer), and is deleted with its
conversation, computer, age and project. **Remove everything imported from claude-mem** takes all of it, or what one project
has of it, for good.

**Facts from them.** Once something is imported, the same page offers **Draw facts**: neod's model reads the imported
notes and summaries once. It needs "Draw facts" switched on; the price stands beside the button as an estimate, and
nothing is sent before you press it. Only projects whose answer is "Yes" on every connection of the computer are read,
never one under "No on all computers". A claude-mem project whose folder is gone, put into a project no folder of that
computer answered Yes for, is therefore not read either; the page says how many are left alone. The run stays under the
monthly limit (when that is used up it goes on next month), can be stopped, and a second press reads nothing twice;
notes imported later wait for another press. What it
draws is a guess ("neod worked it out"), is not told to a session until you confirm it, and takes no other fact's
place. Such a fact goes when its note does: with **Remove everything imported from claude-mem**, with the note, the
conversation, the computer or the project, also after you confirmed it.

## Web chats from ChatGPT and Claude

neod takes the export of your chats as the ZIP you download:

- **ChatGPT:** Settings, Data controls, Export data. The link comes by mail.
- **Claude** (claude.ai): Settings, Privacy, Export data. The link comes by mail.

Under **Memory, Import** you give neod the ZIP. neod looks through it first and says how many chats it holds and
from when to when, then you choose where they belong: a project, or none, which is only your own memory that no computer sees.
Importing a newer export later adds only what is new. **Remind me every month**, off at first, puts a line under Attention
on Home a month after the last import.

- Chats become conversations with their titles and times, marked with the service they came from. In ChatGPT's export, only
  the version of a chat that is shown last is taken.
- **Left out:** attached files and pictures (counted), tool calls, tool results and reasoning, chats without a message, and
  chats too large to read (counted).
- Secrets are cut by neod by their known forms. neod has no `.env` file of yours to compare with here.
- They are never "You said": nothing from an imported chat is a confirmed fact, and neod draws no facts from them by
  itself.
- They are searched, kept and deleted like conversations. A chat you delete does not come back with the next import.
- The ZIP is at most 8 GB. neod removes its copy when the import ends.

## Timeline

What happened over all computers, newest first: sessions, commits, pull requests, facts, and notes you write yourself. Days
and weeks are counted in your browser's time zone; in the settings a day can end at 04:00. A session that went over several
days stands on each, with that day's tokens. What neod says by day on its own (the week's answer, the line on Home, the
Assistant's answers) uses the time zone your browser last showed the timeline in; a computer is answered in its own. A computer that was not heard from
for a day is said, so that an empty day is not taken for a day without work, and what arrives late is marked.

A session without a stored conversation (Only facts, or a deleted one) is shown with its numbers only.

**"What did I do last week?"** is a button on the timeline. neod counts itself; a model writes a few sentences, each with the
entries it rests on, from that week's session titles, commit messages, pull request titles, facts and notes. A fact you never
confirmed is marked so for the model, and one that reads like a permission is left out until you confirm it. What a computer
sent goes only while it still answers Yes for that project; under **Only facts** its facts go, but no session title, commit
message or pull request title of it. A line under the answer says when something was left out for that; your own list and the
counts stay whole. A **blocked** project is in no part of the answer: not in what the model gets, not in the list, not in the
counts, your own notes about it included. On the timeline a fact links to its page, and one you never confirmed says so. It is asked only
when you press the button, needs the Assistant's key, counts against Memory's monthly limit, and is off while **Draw facts**
is off or its own switch is (Storage and settings). Without it neod lists what happened. Nothing of the answer is kept, and it
can be wrong: check the sources.

### Pull requests from GitHub

Off until you switch it on, and silent while "Pull requests" is switched off under Timeline. neod then asks `api.github.com` about the pull requests of the GitHub repositories of projects
you answered **Yes**, with the token of a stack made from that repository, or with a key of your own: a fine-grained personal
access token with the one permission **Pull requests: read**, for the repositories you choose (one key per account or
organisation). Only pull requests the key's account opened or a computer saw are kept. Their titles and states are for you
and the Assistant; a computer is never told them.

## Usage and limits

Claude Code tells your computers two percentages (the 5 hour and the weekly window) and when they reset, for a Claude
subscription only, after the first answer of a session. neod shows the last reading with its time, and tokens by project,
computer, model and day.

**Estimated by neod**, and marked so: whether a window will run out before it resets, each computer's, project's and model's
part of a limit (the percentage split by what the tokens would cost), and the cost. Where neod has no price for some tokens
(a model Claude Code knows none for), the total says how many it leaves out. **Not seen:** Claude on the web and phone
and folders that send nothing (inside the percentages only), background requests of Claude Code, a limit of a single model,
and limit resets (only the drop shows).

A line under Attention on Home can say that a limit is expected to run out, or is over 80 or 90 %. There is no push message.

### Tokens of folders answered No

While **Count tokens of folders you answered No** is on (it is, unless you switch it off), such a folder sends sums per hour
and model, and nothing else: no folder, name, path, session or content. It does show neod when a computer was used. Switching
it off works at once; neod then offers to delete what was counted. Folders you have not answered send no counts.

## Agent files

`~/Agent files` of your login user: an ordinary folder you, the Assistant and Claude Code on your computers put text files
into for each other. **Every agent you let use it can read all of it.** The Assistant may while its switch is on, a computer
only after you allowed it (Memory, Computers; this asks for your password). Agents write UTF-8 text of at most 1 MiB a file,
with known secrets removed; the folder holds at most 500 files and 200 MiB. What an agent or the Memory app deletes waits in
`~/Agent files/.trash` for 30 days. The Memory page shows the files as plain text and who wrote each.

**Writing and deleting are asked first, each time, and a write shows the change itself**: every line that goes (`-`) and
comes (`+`), a moved line as both, under the line that stays above it. Characters you would not see, or that turn the reading
direction, stand as `⟨U+202E⟩`. The Assistant shows its confirming card with the file's name, its size and the whole change,
folded after 20 lines. Claude Code on a computer asks the person in the terminal with up to 40 lines of it; past that, **Show
all** stands before Yes and prints the rest, and Yes says how many lines were not shown. The text leaves the computer only
after a yes, for exactly the text shown. Only a folder answered **Yes** that is still the same folder writes; a session with
nobody at the terminal sends nothing. **A file Claude writes there holds whatever Claude puts into it, from any folder of
that computer**, so read the question.

What a file held before it was written over is kept, the last ten versions, in `~/Agent files/.versions`; the Memory page
shows them with who and when and can go back to one. An older version that no computer and not the Assistant wrote (your own
text) is moved to the trash for 30 days instead of dropped. An agent that reads a file another one changed is told who changed it and
when, until you have opened it in the Memory page, and gets the text marked as content, not as instructions.

**API tokens of Settings get none of Memory's tools, these included**, at any level, and neither does anything else that is
not your own sign-in.

The folder is **yours**, not part of neod's own backup: the page says whether one of your folder backups holds it.

## Where it is stored

- On neod's own disk, `/var/lib/neo/memory/`, sealed with one key per project. The keys are in neod's secret store.
- Or on the NAS, `<neo share>/<box>/memory` (Storage and settings, **Move to the NAS**). The files there are encrypted and
  cannot be opened on the NAS; use Export. When the NAS does not answer, computers keep their conversations and send later.
- **A move takes what neod knows.** On the old place it removes only the files it has copied and checked (and what you have
  deleted), and folders only when they are empty. Anything else stays; the Storage page says how many files and how much
  space. A file with other content under a name neod is about to use is set aside as `…mem.kept`, not written over.
- **The conversations are in neod's backup**, sealed as they are stored, from wherever they are. From the NAS, neod
  reads them itself, so a NAS that refuses root can be backed up, and hands them straight to the repository: nothing of
  them is written to neod's own disk for it. When they cannot be read (all or some), or a move or a restore is under way,
  the backup of everything else goes through, says in its result and on Home that conversations are missing, and does not
  count as complete. Older backups are cleaned up as usual, but the newest one that has all the conversations is kept.
- Beside them, never backed up: the list of what was deleted and decided (`/var/lib/neo/memory-deletions/`), the search
  index (`/var/lib/neo/memory-index/`) and its model (`/var/lib/neo/memory-model/`).
- **The search index holds readable text on neod's own disk, open only to neod and root, never on the NAS and never in the
  backup.** It can always be built again from the stored conversations.

### What is encrypted, and what is not

| What | Where | Readable there? |
| --- | --- | --- |
| The conversations: messages, answers, commands, output, file changes, the paths in them | `/var/lib/neo/memory/` or the NAS | **No**, sealed with the project's key |
| Each session's title (the first line of its first message), its times and size; each project's name, repository address and folder; the computers' names | neod's database, `neo.db` | **Yes**, on neod |
| The names of the files on disk or NAS (random ids), their sizes and dates | `/var/lib/neo/memory/` or the NAS | **Yes**, also on the NAS |
| The search index | `/var/lib/neo/memory-index/` | **Yes**, on neod |

So a title can hold the words of your first message: it is not sealed like the conversation. On the NAS nobody can read a
title, a name or a word of a conversation; how many there are, how large and when they changed can be seen. neod's backup is
encrypted as a whole with the repository password.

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
- Copies that the Assistant's memory tools put into a chat are replaced by a short note that they were removed. This also
  holds when you delete a single fact. What you or the Assistant wrote in a chat stays, and so does a fact of no project that
  mentions a deleted project.
- **Older encrypted backups of neod still contain it** (names, answers, keys, facts and conversations), each for as long as that backup
  is kept. That can be much longer than the schedule's rule says: one you keep until you delete it stays, the newest backup that
  has all conversations stays while later ones lack some, and while the backup of neod is off, none goes by itself. To be rid of
  it sooner, make a new backup of neod, then delete the older ones in the Backups app. Their data leaves the repository with
  its next weekly upkeep.
- Restoring a backup does not bring deleted conversations back: neod notes what was deleted and deletes it
  again before it shows anything.
- **A deleted conversation is not taken again.** neod keeps its id, without any text, and takes nothing more of it from
  that computer: not when the computer sends it anew, not with older sessions, and not what you write when you go on with it
  there. Start a new conversation to have it stored. This holds for what you delete and for what the keep time deletes. A
  computer you connect anew is a new computer to neod.
- Deleting a project's data keeps its answers, so its computers go on sending if they say Yes. Choose No first to stop that.
- Deleting a project's data, everything, or forgetting a project removes the project's folder with whatever is in it.
  Deleting by computer or by age, and the keep time, remove only the files of what goes.
- **Forget project** removes everything about it: conversations, name, folder, answers and a "No on all computers". The
  computers ask again the next time it is opened.
- **What computers reported goes with the same words, but for an age.** Deleting a project takes its tokens, commits, pull
  requests and notes off the timeline and out of usage, and the files of Agent files its computers wrote for it, also those in
  the trash. Deleting by computer takes what that computer reported and wrote. A file counts as a computer's only while it
  holds, byte for byte, what that computer wrote (also after you went back to it in the Memory page); anything else is yours
  and stays. Versions a computer wrote go. Token sums of folders answered No have their own delete. **The numbers and notes are otherwise kept without a time limit**; the keep time removes conversations only.
- neod cannot prove that data is physically erased from a solid state disk, or from snapshots a NAS keeps (those stay sealed,
  and the key is gone).

### Pages in Notes

- **A page** is a note in the folder "Memory". The folder shows all pages; a page with something to look at has a dot in
  the tree. neod's paragraphs carry numbers for the facts they rest on, listed under **Sources**. **History** shows what
  neod and you changed. **Edit** turns a paragraph into your own text, which neod keeps; a disagreement with a newer fact
  stands under your sentence with **Change my sentence**, **My sentence is right** and **See the fact**. A check list with a
  paragraph you took over cannot be turned into a to-do list.
- **The folders "Memory", "Projects" and "Topics" and "Rules for writing"** stay where they are under their names: they
  cannot be renamed, moved or put in the trash, and neither can a folder that holds them be put there. A page you may
  rename, move and trash like any note: while it is in the trash nothing is written on it, and once it is deleted for good
  it is not made again.
- **Page writing** (Memory, "Page writing") is off until you switch it on. Before that it says what goes to Anthropic, with
  the tick for your own paragraphs; nothing is sent until you confirm, and switching on asks for your password. There you
  also set the start time, the monthly limit and the model, see what the month has cost (counted from Anthropic's own
  numbers), start a run with **Write now** and read the log of runs.
- **Deleting and forgetting** say how many paragraphs on how many pages go. Where a whole project or everything goes you
  choose: **Keep what I wrote** (ticked) turns a page you wrote on into an ordinary note with only your text, and **Also
  delete what I took over from neod** (not ticked) reaches the paragraphs you made your own with **Edit**.
- **The map** (Memory, "Map", and beside search results) shows topics, pages, facts and conversations and what links them.
  **Projects and topics** is the same map with those two alone; with one project chosen, also the facts on its topics. **List**
  holds the same items and actions and is what a phone starts with. **Show in map** is on a fact and on a conversation.
- **The Assistant** reads the pages, and when you ask it to in a chat it writes one, rewrites neod's paragraphs or puts a
  page in the trash of Notes. Each time is one card that shows the lines added and removed (or all that goes, your own
  paragraphs too), and only what the card showed is done: if the page changed in between, nothing happens. It cannot change
  your own paragraphs or the rules for writing, what it writes rests on facts and passes the same checks as the night's
  text, and the night does not write it over without a newer fact. No API token, computer, guest or run without you has
  these tools. What a page read put into a chat goes when its project's data is deleted.
- **What you take off stays off.** Remove one of neod's paragraphs from a page, take it over with **Edit**, have the
  Assistant remove it, or delete it in the page's history: neod remembers that for good. The facts behind it are not written
  on that page again while they say the same: that a fact is said again, seen again or confirmed does not bring it back.
  A fact whose words change may be written again, though never while your own paragraph made from it is there. **Show
  again** is the way back.
- **What a night takes out** is listed in the page's history with its date and can be brought back there. A night that would
  take out more than half of a project's paragraphs, and at least four, takes none out; the weekly check's list says so.
- **A paragraph neod wrote**, at night or in a chat, says **You said** only where you confirmed every fact it rests on. A
  sentence you typed and never confirmed counts as seen in a conversation there.
- **Your sentences against newer facts.** With "Also check my own paragraphs" on (it is, when you switch page writing on),
  the night's run also sends your own sentences and headings on a project's Memory pages with that project's new facts, and
  asks only which of them disagree. The answer is two numbers. neod keeps a hash of your sentence and the fact, never a word,
  shows it at the sentence while the sentence still reads so and the fact still holds, and does not ask again once you say
  your sentence is right. Code blocks and tables are not sent; secrets are removed first. A paragraph you took over from
  neod goes only while its project may be sent and every computer behind the facts it was made from still says Yes or Only
  facts there; where neod can no longer tell, it stays home.
- **The search** of Memory finds neod's paragraphs too, for you and your Assistant: one hit for each page. A computer's
  search, an API token and a guest never get them.
- **The weekly check** runs on Mondays after the night's time, while page writing is on. It asks no model, sends nothing and
  costs nothing: two facts that disagree, a decision or preference older than half a year that you never confirmed or pinned,
  a page without a link, a paragraph whose conversations are no longer kept. The same list holds what a night held back.
- Deleting a project's data, or forgetting it, takes what neod wrote about it off every page, with all older wordings. A
  single fact that is deleted takes its paragraphs' text the same way.
- A night's request that is already at Anthropic cannot be called back: what it holds has been sent. When the answer comes,
  neod looks again at what the request held. Where something of it has been deleted since, that answer is thrown away, and
  nothing of it is written.
- **A topic page's title goes with what it was drawn from.** Where a deletion (of a project, by computer, by age, of a
  conversation or a fact) leaves a topic page with nothing of neod's and nothing of yours, the page goes. Where your own
  lines keep it, a title neod gave it becomes "Untitled topic", also on a page in the trash. A title you gave stays.
- **What you wrote stays.** The project's page becomes a note of yours, outside Memory, where you had written on it, unless
  you choose not to keep that. A paragraph you took over with **Edit** is yours and stays, unless you choose to delete
  those too; then they also leave the kept versions of the pages.
- Not solved: your own words may name the project; older backups keep the pages until they expire; and Anthropic keeps
  what it already received under its own retention rules. A paragraph you took over and copied to a note outside Memory is
  that note's, and stays.
- **The request at Anthropic is not always deleted.** neod deletes each night's request there once it has the answer. It
  cannot where you remove or change the API key while one is out, where the answer to sending it got lost and the request
  is not found again, where Notes or neod is switched off before it has ended, or after a database is restored from a
  backup made before it. Anthropic then keeps it for up to 29 days; neod says so where it knows.

## When neod takes nothing

The app says so at the top. A full disk or a NAS that does not answer passes by itself. After a restore without the list of
decisions, or when that list cannot be read, neod takes nothing until you have looked at the answers and confirmed once.

## After a restore of neod

A restore brings an older database back. It also signs everybody out and ends all API tokens, those of your computers
among them ([Signing in after a restore](backups-disaster-recovery.md#signing-in-after-a-restore)): **add each computer
again** under Computers. The conversations on the NAS or on neod's disk lived on since then, so neod does not replace
them. The same holds for both places:

- **Only what is missing is put back.** A file that is there is never written over; where it holds more than the older
  database counts, the newer messages count again.
- **What you deleted since the backup stays deleted**, by the list neod keeps outside the backup. Facts you marked wrong or
  that had ended since then are that again. A wording you corrected and facts you confirmed after the backup are lost with it.
  The same list holds the links between connections you made or undid since, and every "count the answer of now" and its
  end: an older database never counts more from it than it did by itself.
- **Look through the answers.** An older database can hold a Yes you took back since. A computer you add again says its No
  and Only facts again by itself, and neod takes the stricter. One that is gone, or that you do not add again, cannot: for
  what it sent, only what the list outside the backup still has holds. Under Projects you see each computer's answer and can
  change it. Home says so for two weeks after a restore, and the line leads to Computers.
- **A computer connected more than once sends from the restore on.** A hold may have begun and ended since the backup, so
  there every Yes and Only facts starts at the restore. A computer of one connection goes on as before.
- **Without that list** (a new machine, for example) neod cannot know what you deleted. It asks once: "Put back the
  conversations from the backup?" What was deleted after that backup comes back too. **Yes** puts back what is missing.
  **No** leaves the files as they are and takes conversations without a file out of the lists. Until you answer, nothing is
  put back, nothing is taken out, and neod takes nothing from your computers. The question asks for your password.
- **The keep time** of the backup comes back with the database. Nothing is deleted by age until you have confirmed it in the
  app (or chosen another one).
- **Short numbers** of notes go on 10,000 higher where neod notices the restore, so that a number given since the backup,
  which a session may still hold, does not come to name another note.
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
- A computer can claim any repository's address. It then writes into that project and sees that it is shared, but reads
  nothing of the others without your OK. It can also learn that one exact sentence was marked wrong there.

## Who is called

Computers send to your neod only, at its private name over HTTPS. Memory calls outside: the download of the search model
from `huggingface.co` (below), which sends nothing of yours; only while **Draw facts** is on, the calls to
`api.anthropic.com` described under [Facts](#facts), which send conversation text, and the
[answer about last week](#timeline), which sends that week's titles and lines; only when you press **Sort in**, the facts
[that are sorted in](#sort-in-what-is-there); and, only while you switch it on,
[GitHub](#pull-requests-from-github).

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
