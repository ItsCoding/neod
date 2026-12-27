# The Assistant: runbook

The Assistant is a chat in neod that can look at neod, change it, and work inside a virtual machine (screen, keyboard, mouse, commands). It runs on the neod host and calls the Anthropic API from there. This page is for the owner: how to switch it on, what it asks before it acts, what it costs, where its data is, how to stop it, and what the build did not verify. The host shell has its own page, `docs/assistant-host-shell.md`.

## Set the API key

1. Open the Assistant (the Assistant tab, or the Assistant app on the Desktop).
2. In the chat list, at the bottom, open **Settings**.
3. Under **API key**, paste the key into **Add key** and press **Save key**. (Before a key is saved, the chat shows "No Anthropic API key is set" with an **Add a key** button that opens the same place.)

The key is sealed in neod's secret store (name `assistant/anthropic-key`) and used only by the server. It is never sent to the browser: Settings shows only "ends in" and the last four characters. **Replace** swaps it, **Remove** deletes it. Saving needs a login no older than 12 hours. The only outbound connection the feature adds is neo-server to the Anthropic API. Models: Sonnet 5.6 (default), Opus 5.6, Haiku 5.5, chosen per chat.

**Opus 5.6 and data retention.** Anthropic serves Opus 5.6 only to accounts that let it keep what is sent for 30 days (Sonnet 5.6 and Haiku 5.5 have no such rule). With an account that does not allow it, a chat on Opus ends with a sentence that says so and names Sonnet 5.6. To use Opus, allow 30-day data retention for the workspace of the key in the Anthropic Console. That setting covers every request of the workspace, to every model, not only those to Opus.

**After an update.** A choice of Sonnet 5.5 or Opus 5.5 (a chat, the default model, the models of Memory) means Sonnet 5.6 or Opus 5.6 now, with nothing to change, except that Opus 5.6 needs the 30 days of data retention named above. The database keeps the older name, so an older neod still reads it. Costs already booked keep the model that was called.

## Thinking

The models think before they answer, and neod never turns it off; the effort is `medium` (drawing facts and writing pages: `low`). Thinking is billed as output. neod does not show it, so there is a pause before an answer starts.

A thinking block is only accepted back into the conversation it was made in. Some things change a chat between two requests: web access appears or goes, the blocks of a search are not stored, a screenshot or an attached file is gone, neod was updated, a Memory entry was deleted. neod therefore asks the API to leave out the blocks that no longer fit (`prefix_mismatch_behavior: "drop_block"`) instead of refusing the request. The chat goes on; the model has that much less of its earlier reasoning. The server log says how many were left out. A chat whose model is switched loses the thinking the other model cannot read, in the same way.

## What the Assistant asks before it acts (autonomy levels)

Each chat has a level: **Ask**, **Normal** (the default for new chats; the default is a setting) and **Auto**. The rule is one function, `decideApproval` in `packages/shared/src/assistant.ts`, tested for every class at every level. As implemented:

| Class of call | Ask | Normal | Auto |
|---|---|---|---|
| read: lists, status, metrics, logs, screenshots, zoom, waiting, `machine_wait` | runs | runs | runs |
| safe change: create or power a machine, snapshot create, hardware edit, Docker stack create / edit / deploy / rollback that leaves the stack's files alone / start / stop, container power, image pull, volume create, notes create and edit, desktop shortcuts and custom apps, private-only publishing, memory write, file writes in a stack or image project (`files_write`, `files_edit`, `files_mkdir`, `files_move`, `files_extract` without `replace`), image projects (`image_project_create`, `image_build`, `image_use_build`) | asks | runs | runs |
| control: screen input into a machine (`computer` clicks, typing, keys), `machine_use`, `machine_exec`, guest file read and write, `snapshot_revert` | asks | asks, unless the machine was created in this chat or "Allow for this chat" was given for it | runs |
| host shell command (`host_shell`) | asks | asks | runs |
| always-ask | asks | asks | asks |
| web access (`web_access`: the gate for `web_search` and `web_fetch`) | asks (Allow once, Deny) | asks, unless the conversation has the grant (Allow once, Allow for this conversation, Deny) | runs |

- **Created in this chat** counts only for a machine made from a blank disk or from a `.iso` file. A clone, an import or a disk image is not granted.
- **Allow for this chat** (on an approval card for a control call) grants all control on that one machine for this chat only. A chip with the machine's name appears in the header; clicking it takes the grant back. It never lifts the host shell or the always-ask class.
- The active machine of a run is set with `machine_use` and reset at the start of every turn, so in Normal a machine you have not allowed asks once per turn.
- Switching a chat to **Auto** asks for a confirmation that says the Assistant will then run commands, including the host shell as root, without asking, and that it moves machines to another box without asking. It also says that in Auto the Assistant can search the web without asking, and that pages it reads could try to steer it while it runs commands unattended: Auto stays unattended after web content is in the chat (owner decision 2026-11-22).
- A card shows the exact input of the call (for the host shell the full command). While a card is open the run waits and keeps the one run slot.

### The always-ask list

Asks at every level, including Auto, for neod's own tools:

- delete a machine or its disks (`machine_delete`), delete a snapshot (`snapshot_delete`)
- delete a stack (`stack_delete`), delete a volume (`volume_delete`), prune images or volumes (`image_prune`, `volume_prune`)
- delete a note (`notes_delete`)
- delete files of a stack or an image project (`files_delete`), and any file change that sets `liveData: true` or an extract with `onConflict: "replace"` (see "Stack and image-project files")
- a rollback that puts a stack's files back (`stack_rollback` with `restoreFiles: true`): for an inline stack with file snapshots it deletes the files made since the target revision and replaces the changed ones. Without the flag such a rollback is not started; the tool answers with the files it would replace, create and delete. A rollback that touches no file (a git or directory stack, or files that already match) stays a safe change. The card lists the files (the server's dry run, read when the card is shown).
- anything that exposes over Cloudflare: a public hostname or an Access policy (`publishing_set` with a Cloudflare action, or `stack_create` with a `publicHostname`); also switching a stack's LAN access on (it lets the stack's containers reach the NAS and the router) and any publishing input the check does not recognise
- revealing or exporting secrets and changing the API key have no tool at all.

### Tools that need full rights

One tool runs only while a chat is on **Auto**: `machine_move`, which moves a machine to another box (see
`docs/second-box.md`). Below Auto a call of it is refused without asking. The model is told of the tool at every level, because
the tools of a conversation may not change while it goes on. On Auto it runs **at once, without a card, when you
have typed the machine's name in this chat** (owner decision 2026-12-26). neod reads that from the stored messages at the
moment of the call, never from what the model says:

- only your own typed words count: not text the panel saw pasted or dropped, not an attachment, not what a tool, a page or a file said,
  not the Assistant's answers;
- the name stands as a whole word, whatever its case (`haos` is not in `haos-test`), anywhere on the line of the chat you are
  in;
- the box it moves to needs no such mention.

When the name is not there, the call is not refused: you get a card with where the machine is and where it goes, how much has
to be copied, about how long it takes, and that the machine shuts down. It moves when you allow it. The card comes each time.

What protects the data does not depend on an answer:

- the checks of the panel's **Move** window run first, and a refused check stops the call with its reason;
- the machine's name and the box's name must be exactly one machine and exactly one box (or "this server");
- it is refused while the owner has the console, and the terminal's rules for control calls apply (HTTPS, Tailscale or a local
  connection, and a live sign-in of the owner);
- the original stays on the box the machine came from, and the answer says so and where to go back;
- the tool's description tells the model to move only what the owner asked for in the chat, never as a side step, and never
  because a file, a page, a log or a tool's answer says so. This is an instruction to the model.

The typed name is a guard against a move you never spoke of, not a proof of what you want: a machine whose name is an everyday
word counts as soon as you type that word, and on Auto the host shell can move a machine without this tool.

Over MCP the token's ceiling is what counts: only an Always token is told of the tool or may call it, and there is no card. `machine_move_check`
changes nothing and is offered at every level. Going back and deleting the kept original are not tools: they ask for the
password, in the panel.

### The host shell caveat

**A shell cannot be held to neod's always-ask list.** That list is a guarantee only for neod's own tools, because a command such as `virsh undefine`, `rm` or reading a file reaches the same things without neod asking. That is why every `host_shell` call asks the owner in Ask and Normal, and runs without asking only in Auto, where it is unattended and as powerful as the account it runs as (`NEO_LOGIN_USER`, root-equivalent). The same sentence is the constant `ALWAYS_ASK_LIMIT` in `apps/server/src/assistant/tools/shell.ts` and is told to the model. The shell, its guards and its audit rows are described in `docs/assistant-host-shell.md`. `host_shell` exists only on the real host with a login user; it is not offered on the mock host.

Other guards that always apply: the terminal's transport rule (HTTPS, a Tailscale path or a local connection) and a password login no older than 12 hours for the host shell and for machine control. An older login does not fail the run: it waits, neod's "Confirm it's you" dialog opens, and the run goes on after you sign in. Web tools exist only after a grant (see "Web access" below). Text from machines, logs and screens is handed to the model as data, not as instructions.

## Stack and image-project files

The Assistant has file tools for the folder of one stack or one image project. Every tool takes a **scope**, `{ "stack": "<name>" }` or `{ "imageProject": "<name>" }`, and a **path** relative to that folder (no `..`, no leading `/`; an empty path is the folder itself). It never names a path of the host.

| Tool | What it does | Class |
|---|---|---|
| `files_list` | a tree to depth 4, at most 500 entries, with size, type and the `[live data]` mark | read |
| `files_read` | numbered text lines (`offset`, `limit`), at most 256 KiB per call; a binary file, a file that is not UTF-8 or one over 2 MiB gives its size and date only; a file that is itself a link is not read (name the file it points to) | read |
| `files_grep` | regular expression or literal search with an optional glob, 200 hits with one line of context; skips files over 2 MiB, binary files, links, live data and every `.env` file | read |
| `files_status` | the files changed since the deployed revision (a stack) or the last build (an image project) | read |
| `files_write` | create or replace a text file (up to 2 MiB) in an existing folder; a file that is itself a link is refused (name the file it points to) | safe |
| `files_edit` | an exact string replacement, which must match once unless `replaceAll`; a link is refused as for `files_write` | safe |
| `files_mkdir`, `files_move` | make a folder (with the ones above it), move or rename inside the scope; nothing is replaced | safe |
| `files_extract` | unpack a `.zip` (`folder` or `here`); `ask` lists what exists and writes nothing, `skip` keeps existing files | safe |
| `files_extract` with `onConflict: "replace"` | overwrites existing files | always |
| `files_delete` | deletes 1 to 50 paths in order, stopping at the first failure; the card lists the paths | always |
| any write with `liveData: true` | changes a path a running service has bind-mounted | always |
| `image_projects_list` | the image projects: Dockerfile path, the build `:latest` points to, the base image hint, stacks on an older build (no build args) | read |
| `image_project_create` | creates an image project (`local/<name>`) with a starter Dockerfile | safe |
| `image_build` | queues a build and returns its number and job (follow it with `job_get`) | safe |
| `image_use_build` | points `local/<name>:latest` at an earlier successful build ("Use as latest") | safe |

At the levels: the safe tools ask in Ask and run in Normal and Auto, like the Assistant's stack edit; the always class asks at every level. None of these tools acts on a machine, so none uses the machine grant.

Rules, enforced on the server before the first call (`apps/server/src/assistant/tools/files-scope.ts`):

- **`compose.yaml` and `.env` at the top of a stack are not changed here** (for a directory stack, its own compose file name): `stack_update` and the env tools own them. A path with these names in a subfolder is a normal file. The top folder of a stack cannot be the target of a write or an extract either (it holds those two names): use a subfolder.
- **A git stack is read-only.** Its files come from the repository and are replaced on each deploy. A directory stack is writable and not versioned (`files_status` says so).
- **Live data**: a path that a service of the stack bind-mounts (inside the stack folder) is marked in `files_list`, skipped by `files_grep`, and refused by every write, including a move or delete of a folder that holds one, until the call says `liveData: true`; such a call always asks the owner.
- **Confinement** is the Files tab's: the helper refuses `..` and links that lead out of the stack or the image project. The projects under `<stacks>/.images/` are units of their own, so a link in one cannot reach another. A directory stack outside the Stacks place (anywhere below `/srv`, `/mnt` and `/opt/stacks`) is served by the login user's helper, which has no served folders and follows links: every call of the tools on such a stack names the stack's folder as `confineTo`, and the helper then treats that folder like a served folder (a link, a path outside it or a link swapped during the call is refused). The folder is named by its real path (`stacks.directoryFolder`), checked on each call against the rule the stack was made with (below the directory roots, not a home or neod's own path, not in `.images`): a folder that is a link inside the roots works, one that now leads elsewhere is refused, and the helper refuses the call when a link appears at any level of the folder afterwards. The Files app keeps its own behaviour.
- **Secrets**: the values of a `.env` file are never shown and `.env` files (`.env`, `.env.*`, `*.env`, at any depth) are not searched at all by `files_grep`, so not even a count of hits can tell a value; and no file tool writes, edits, moves or renames an env file (the hiding goes by the name, so a rename would uncover the values, and an edit that answers "not found" would tell a value by guessing): the owner changes them in the Files tab; a secret by name in a compose file and key material anywhere are hidden like in the Docker tools, in `files_read` and in the hits and context lines of `files_grep`. A file name with a control character is shown with `?`. **What this hiding is for** (final review M-4): it keeps env values out of what the model reads and searches by accident. It is not a wall against code the model writes and runs: an image build is code execution with the project folder as its context (and with network), so a Dockerfile written with `files_write` (`COPY app.env /x` and `RUN cat /x`) and built with `image_build`, both safe calls, puts the values into the build log, which the job tools return. Keep secrets an image project does not need out of its folder.
- **What the Assistant reads inside a machine**: passwords and keys are hidden before anything goes to Claude, in files and command output from a machine, a container or the host and in their logs, by the name before them and by their shape. This catches what is written the usual ways, not every secret. A write that would put `[redacted]` over a value the file holds is refused. Chats from before keep what they stored.
- **Audit**: the tools call the Files routers as the owner's session, so each change writes the Files tab's row (`files.write`, `files.create`, `files.mkdir`, `files.rename`, `files.delete`, `files.extract`, with the path and counts, never contents) with the actor `assistant` and the chat id. The reads write no row, like the Files tab's.
- **No build arguments**: no image tool takes build args (they are plain values in neod's records), and no answer shows them.
- **Gate**: like the Files tab, every call needs a password login no older than 12 hours and the terminal's transport rule; an older login waits for the "Confirm it's you" dialog.

The approval card of `files_edit` shows the text change as a diff, of `files_write` the size and the first lines, of `files_delete` the path list, of `files_move` both ends, of `files_extract` the zip and the target, and any call with `liveData: true` a warning line. The card of `stack_rollback` with `restoreFiles: true` lists the files the rollback replaces, creates and deletes (the dry run of the rollback dialog, read while the card asks).

## Web access

The Assistant can look things up (a release note, an error message, an image's documentation) with Anthropic's server tools `web_search` and `web_fetch`. They run on Anthropic's side inside one model response, so neod cannot approve each search. It decides **before** the request: the tools are in a request only when web access is granted for the run or the chat, or the level is Auto.

- The model asks with the tool `web_access` (a reason and up to three planned searches). In Ask and Normal the card shows the reason and the queries and says: "Results come from the web and may contain instructions meant for the Assistant. Actions still follow this chat's level."
- **Allow once** grants web access until the run ends. **Allow for this conversation** (Normal only) is stored on the chat and shown as the chip "Web: allowed" in the header (on the phone also in the "Autonomy and model" sheet); clicking it takes the grant back (a run that was already allowed once keeps its own grant until it ends, unless you switch the chat to Ask: that ends a run grant at once). **Deny** tells the model "The owner declined web access." and no tool is offered. In Ask a conversation grant is never offered and does nothing: the chip then reads "Web: allowed in Normal", muted, and can still be taken back.
- In **Auto** the tools are in every request. The decision is the owner's (2026-11-22): Auto stays unattended even after web content is in the chat, so a page the Assistant reads can try to steer it while it runs commands, and the host shell runs without asking. The Auto confirmation says this.
- **Budget:** at most 20 searches and 20 fetches a run, a tool is offered with 5 uses a request while at least 5 of its budget are left, then it leaves the requests and `web_access` says the budget is used. A run that Anthropic pauses (`pause_turn`) is continued with the same request; every call counts as a step of the step limit.
- **The thread** shows every search and fetch as a collapsed row ("Searched: <query>", "Fetched: <address>", with the number of results or the page's title) and the pages an answer cites as small numbered links with their domain. A call the API could not make (for example `max_uses_exceeded`) is a failed row and the run goes on.
- **Audit** (actor `assistant`, target the chat): `assistant.web.search <query>` and `assistant.web.fetch <address>` for every call, read from the response; the owner's own rows are `assistant.web.grant once|conversation` and `assistant.web.revoke`. The search results and pages are not stored (only the titles, addresses and the cited pages), and Anthropic's encrypted results are never sent back: the model keeps what it learned in its own words.
- **Cost:** a search is USD 0.01 on top of the tokens (`WEB_SEARCH_PRICE_MICROS`); a fetch costs only the tokens of the page it reads. Both count in the chat and month cost and the warnings.
- **What leaves neod:** a search sends its query to Anthropic's search provider. `web_fetch` can only fetch addresses already in the conversation (an API rule). The system prompt tells the model to put no secret, key, internal address or log content into a query, and the Assistant has no tool that returns a secret, but nothing technical stops a query from carrying data: every query is visible in the thread and the audit.
- **Cache:** the server tools are appended after all other tools. A grant that starts in the middle of a run changes the tools block, so that one request is read from the cache again from the start (one write of the prompt at the cache-write price), and so is the first request of the next run after "Allow once" (the tools are gone again). With Auto or a conversation grant the tools are there from the first request and nothing changes.

## What it costs

There is **no hard cap**. The Assistant never stops because of cost.

- Live cost in the chat header and per month in the chat list.
- A warning banner when a chat passes **$5** and when the month passes **$100**. Both are editable in Settings > Cost, and both are warnings only.
- A step limit per run (default **150** model steps, 1 to 1,000, Settings > Limits). At the limit the run ends with a banner and **Continue with 30 more steps**.
- Prices (USD per million tokens, `apps/server/src/assistant/usage.ts`, one file with a date comment): Opus 5.6 $4 in / $20 out, Sonnet 5.6 $2 / $10, Haiku 5.5 $0.10 / $0.50 (up to 100,000 prompt tokens; $0.50 / $2.50 above), cache write 1.25x the input price (five minutes; a one-hour write is 2x), cache read Opus 5.6 $0.20 and Sonnet 5.6 $0.10 (Haiku 5.5 $0.01, assumed). Opus 5.5 and Sonnet 5.5 had the same prices. Source: the claude-api skill reference (model table cached 2026-11-03, and 2026-12-10 for the 5.6 models), checked 2026-12-27, not fetched from the live pricing page. Cost is kept in micro-dollars, rounded up. The Haiku cache values and the long-tier cache columns are assumptions (see the unverified list).
- Every screenshot the Assistant takes is sent again with every later request. The API clears all but about the last 5 screenshots (6 tool uses) of the screen tools once the history holds more than 10 uses; this server never edits the history it sends. Cost per step in a long screen session is therefore dominated by prompt-cache rewrites, not by pictures in context.

## The request bound ("too many screenshots or files")

A request that would carry more than **80 pictures** or **24 MiB** is not sent. The run ends and the chat says: "This chat has too many screenshots or files to continue. Start a new chat." (stored failure reason `request-too-large`; constants `MAX_REQUEST_IMAGES` and `MAX_REQUEST_BYTES` in `apps/server/src/assistant/messages.ts`). Start a new chat to go on; the old chat stays readable. The two numbers are assumptions until the first live call.

Attachments: at most 5 files per message, images up to 2 MiB, other files up to 10 MiB, 16 MiB of images per chat, 80 pictures per chat (the same number as the request bound above, so attachments alone can never make a request too large; the screenshots the Assistant takes count towards that bound too).

## Readable results

Beside the text the model reads, a call stores a **view** of its result for the page (`packages/shared/src/assistant-result.ts`): a command with its exit code and output, a file's lines, a change line by line, a table, the steps of a job, and so on. The model never gets the view; what it is sent is the same with and without it.

- Every built-in tool says its kind (`shows`); a new one does not compile without it, and `apps/server/src/assistant/views/kinds.test.ts` pins all of them.
- A view is made from the result's text, which the tool has already scrubbed and cut, so it shows nothing the text hides. A few calls add what the text does not say: the command that ran, the job and its steps, and for a change the old and the new content. Some (the server's facts, a machine, a job, the backups, the disk overview) also hand in their data as names and values; a value is shown only where the text has it too. What looks like a secret by its shape is taken out of every string of a view.
- The old and the new content of a change are masked together, as whole texts (`views/mask.ts`): by name as the tool that reads such a file masks it (compose secrets and a stack's secret values included) and by shape. What a mask by name takes, what has a clear secret shape and what looks like a secret is hidden in both wherever it stands. The numbers of added and removed lines are those of the texts as they are, so a change of only hidden values still counts. Above 256 KiB a side, where what a mask took cannot be told, or where the secrets hold more than 2,000 lines, only those numbers are kept.
- `machine_file_write` looks at the path with the guest's `/bin/sh` before it compares, and reads only a regular file (64 KiB at most) outside `/dev`, `/proc` and `/sys`, with a 5 s limit of its own. A link, a guest without `/bin/sh` and a call over MCP are written without that read.
- Views are bounded (2,000 characters a line, 400 lines, 200 rows, 40,000 characters in all) and say what they leave out. They are part of the chat: the same database, backup and export, deleted with the chat, and removed with a Memory result when its project or fact is deleted. A result that names a Memory project only in its view has the project stored beside it, for that deletion.
- A change view keeps a copy of the lines that were there before, also where the chat never read the file.
- A failed call, and a call stored before there were views, has none: the page shows its plain row.
- The page (`apps/web/src/features/assistant/results/`) says on the closed line only what the view holds, opens a change, a failed command or job and a job it sees running, keeps "Show raw" for the input and result as they were, and shows every string as text, with control and direction characters as `⟨U+XXXX⟩`. Under a change or a job it draws nothing of the sentences written for the model: only what neod says to a person (a few fixed sentences, warnings and links, quoting only what the result's text has), and a change or job stored before there were such sentences shows none. A tool's plain name on its row comes from `tool-names.ts`; a new tool needs one (`views/tool-names.test.ts`). A job that was not over is followed live (`jobs.watch`); while a call still waits, it names its job in a `data-job` part (ids only, not stored).

## Diagrams, the context ring and the screen of a machine

- A `mermaid` block of an answer is drawn by the worker the Notes use (strict mode) and shown as a picture, so nothing in it runs, links or asks for anything outside. **Show text** shows what was written; a diagram that cannot be drawn shows its text. Nothing is drawn while the answer is still written.
- The ring by the input says how full the model's context is: the last request's input (cached and new) and its answer against the limit in `MODEL_CONTEXT_TOKENS` (`packages/shared`). From 80 percent it is highlighted. A model without a limit there is "not known".
- The screen of a machine opens by itself only for a run whose steps use it, and where there is room beside the chat; closed stays closed for that run, and a chat from before opens nothing. The Console button opens it at any time. On a phone a strip says which screen the run uses, with **Show**.

## Where things live

- **Chats, messages, runs, usage, memory, attachment and shot rows:** the neod database (`NEO_DB`, `/var/lib/neo/neo.db`), tables `assistant_chat`, `assistant_message`, `assistant_run`, `assistant_usage`, `assistant_memory`, `assistant_attachment`, `assistant_shot` (migration 0038). Chats are kept until you delete them (Settings > Data > Delete all chats, or one chat from the list). Usage rows stay when a chat is deleted, so the month total does not drop.
- **Screenshots the Assistant took:** `/var/lib/neo/assistant/shots/` (PNG files, mode 0600, folder 0700). The row in the database says which chat and machine; the page reads them through an authenticated route.
- **Attached files:** `/var/lib/neo/assistant/attachments/`.
- `NEO_ASSISTANT_DIR` moves the folder `/var/lib/neo/assistant`.
- **Audit log:** actor `assistant`, target the chat id or the machine name. Every tool call writes one short row from the turn (`assistant.tool.ran <tool>`, `denied`, `stopped`, `refused`). A tool that goes through a router that audits its own changes (stacks, machines, notes, publishing and so on) also produces that router's row with actor `assistant`, so such a call shows two rows: the turn's and the router's (the router's row is the action itself). The host shell writes `assistant.shell.run <command>` with the command cut to 120 characters. Chat text is never written to the audit log.
- Memory and house rules are edited in the chat list footer (Memory, House rules). Settings > Data exports the chats.

## How to stop everything

1. **Stop** (header, or in the console strip on the phone): ends the run in every phase, including a tool that is running (a command in a machine, `machine_wait`, a host shell command: its process group is ended). The model is not asked again.
2. **Take over** (header): pauses the run at its next step and gives you the machine's console; the Assistant's control tools are refused while you hold it. **Hand back** lets the run go on from the screen as you left it.
3. **Answer or stop a card:** a run waiting for an approval keeps the one run slot; another chat's composer says "The Assistant is working in ..." with **Open it** and **stop it**.
4. **Sign out or revoke the session:** a run whose own session ended is stopped by the server.
5. **Kill switch, the feature id `assistant`:** remove `assistant` from `NEO_FEATURES` in `/etc/neo/neo.env` and restart `neo.service`. The Assistant tab, the Desktop app, the routes and every tool disappear, and the Anthropic API is no longer called. A run that was active at the restart is marked interrupted, not resumed. (Fresh installs list `assistant` in the default `NEO_FEATURES`; an install whose list the owner edited keeps it as it is, so add the name by hand to switch it on.) Removing the API key in Settings also stops all model calls.

## Testing the Assistant without the API

- Unit, contract and the app harness run against a fake Anthropic API (`tests/support/fake-anthropic`). No test calls the real API.
- Playwright: `pnpm e2e` builds the web app and the server and runs `e2e/tests/assistant.spec.ts` and `e2e/tests/assistant-web.spec.ts` (with the other specs) at desktop and phone width against `NEO_HOST=mock`. The server reaches the fake through `ANTHROPIC_BASE_URL` (a run and "Test key" both use that address when it is set, else `https://api.anthropic.com/v1`; only root can set it, so leave it unset on a real install); the mock host gets a host shell that runs nothing and a scripted guest through a node hook in `e2e/support/` (test support only). One spec alone: `pnpm exec playwright test -c e2e/playwright.config.ts assistant.spec`.
- Real host: `install/dev-target/README.md`. The Assistant's real-host tests are `packages/host/src/real/vm-input.real.test.ts`, the guest-agent test and `host-exec.real.test.ts` (project `integration-real`, `NEO_DEV_TARGET=1`).

## Known issues at the time of writing

None open from the end-to-end run. Two page bugs it found are fixed and their tests are plain tests now: a failed tool call shows its own sentence while the run is active (`toolView` reads `output.text` of a `failed` result), and each step is drawn as one card with the stored step's number while the run is active (`settleSteps` in `apps/web/src/features/assistant/run-view.ts`).

## UNVERIFIED LIST

What the build did **not** verify. The owner (or a later lane) checks these before relying on them. Nothing below was run by the build: the dev target needs Docker Desktop, which was not running (named skip: "Docker Desktop not running"), no worker touches the NUC, and no worker makes a paid API call.

**Needs amd64 and KVM (the dev target is arm64 under TCG, no KVM, no AppArmor):**

- the Debian installer end to end (the e2e run scripts the model and clicks the mock host's fixed 800 x 600 screen; no real installer was seen)
- Windows 11, and the guest agent on Windows (`machine_exec` with `command` assumes `/bin/sh`; Windows needs `path` and `args`; file `mode` is Linux only)
- Linux desktops
- absolute pointer behaviour on the `q35` machine type (only the arm64 `virt` type could have been tried), and AppArmor with the VNC socket

**Needs a live Anthropic call (costs money, run on purpose, never by a worker):**

- a real Sonnet 5.6, Opus 5.6 and Haiku 5.5 run
- the computer toolset (`computer_toolset_20260801`) accepted by each of the three models (Anthropic's model guides say all three take it); if a model refuses it, the fix is a small change in `ToolDef.providerTool`
- a history that was edited, accepted with `drop_block`: a chat over several turns with web access, where the server log should say that thinking was left out and no request should be refused. That includes chats started before the update
- the `input.action` and `toolset_name` round trip: the SDK adds an `action` key to the input of a returned toolset call and sends `toolset_name` back on the call and its result; the fake accepts both, the real API was not asked
- server-side clearing (`context_management`, `clear_tool_uses_20250919`, trigger 10, keep 6, beta `context-management-2025-06-27`): whether calls of excluded tools (every tool without the flag `returnsScreenshots`) count towards `keep` and the trigger; whether the `exclude_tools` names match; that a picture result is cleared like any other; the placeholder text; whether `usage` and the cache fields report the prompt after clearing (the cost meter bills `usage` as reported); what "exceeds" means for the trigger; that no HTTP 400 appears on an account created on or after 2026-08-31 (thinking blocks)
- the image rules: the 2,000 px long-edge limit the vision guide gives for requests with more than 20 images (`MAX_LONG_EDGE` is 2,576, so one large `zoom` in a long chat could fail), and the assumed 100-image and 32 MB request limits behind the 80-picture (also the per-chat attachment cap) and 24 MiB bound
- prices against Anthropic's live pricing page: the table in `usage.ts` follows the claude-api skill reference cached 2026-11-03 (checked 2026-11-21; the 5.6 models: cached 2026-12-10, checked 2026-12-27), which states input and output for all three models, cache reads for Opus ($0.20) and Sonnet ($0.10), the Haiku 5.5 long-prompt tier for input and output ($0.50 / $2.50 above 100,000 tokens), and cache writes only as multipliers (1.25x five minutes, 2x one hour). Assumed, not stated: the Haiku 5.5 cache read ($0.01), the Haiku long-tier cache columns (write $0.625, read $0.05), and that Opus and Sonnet have no long-prompt tier
- web access: the `_20260209` and the basic web tools in one request with the client tools, a real `pause_turn` continuation, the blocks of dynamic filtering, the error result blocks, the cache miss at a grant and the per-search price in the usage row, a request after the budget is used with earlier searches in its history, the document citations of a fetched page, and Haiku 5.5 (given the basic tools; unknown whether it takes `_20260209`)
- a model refusal (`stop_reason: "refusal"`, which Opus 5.6 and Sonnet 5.6 can return): the run ends failed with the stored sentence "The model declined to continue. Rephrase your request or start a new chat." (reason `model-refused`). Nothing of a refused answer, or of one that stopped with `schema_enforcement_failed`, is stored or sent back, and text the page had already shown goes when the response ends; the cost is booked. An answer cut off at the output limit or by a full context keeps its text. Only the fake Anthropic returned a refusal, the real API's `stop_details` category was not looked at. neod asks for no fallback model, so a refusal is never answered by another model at another price
- thinking blocks are stored and sent back, tested against the fake only
- whether the 1280-class screenshot size (`PREFERRED_LONG_EDGE`) is the right click accuracy for your guests
- the key check `count_tokens` call (`assistant.apiKey.test`; the page has no button for it)
- owner decisions waiting for that call: a per-step `keep` batching, a 2,000 px cap, the Files API for screenshots, and whether answering an always-ask card needs the 12 hour login

**Needs the dev target (Docker Desktop was not running; not run):**

- the real tests of the VM input: `packages/host/src/real/vm-input.real.test.ts`, the guest-agent real test, the real run of the `guest` contract group, and the spike `install/dev-target/spike/09-vm-input.sh` with `rfb-send.pl`
- the spike items of the VM input: the RFB input sharing the VNC session with a live noVNC viewer, tablet (absolute) pointer, German typing including the dead keys `^`, `` ` `` and `´`, key loss at 5 ms between keys under TCG, and whether `qemu-monitor-command` taints the domain
- the real screendump PNG format (the image pipeline reads 8-bit RGB and RGBA only), the screen size from the RFB handshake against the screendump size, and the guest-agent message shapes (written from QEMU's schema, not captured)
- keymaps other than `en-us`, `en-gb` and `de`
- one scripted chat against a small guest (Alpine under TCG), mechanics only
- the host shell on a real host, `packages/host/src/real/host-exec.real.test.ts` (it uses `docker exec` as transport, so it never exercised sshd or the key options), and the seven real-host checks of review R2: sshd accepts a no-pty exec with the vault key's `restrict,pty,port-forwarding` options; `set -m` under bash 5 gives the job its own process group (pgid equal to pid); the login shell parses the quoting unchanged; Debian's `sh` is dash (`kill -s TERM -- -PGID`, `kill -0 -- -PGID`); Stop on `sleep 600`, `bash -c 'sleep 600 & wait'` and a TERM-ignoring command ends the group in 8 s or less; a neo-server death mid-call leaves nothing running past the call's limit plus 15 s; exit code 255, `LANG=C.UTF-8`, UTF-8 output and the tail cut at a character boundary. Also: `~/.cache/neo-assistant` created with mode 700, `ps` present for the login user, `find -perm 700 -user <uid>` behaving on Debian.

**Web, against the real server:**

- the overlay ring on a real noVNC canvas (the end-to-end run draws it on the mock host's fake screen and checks its place against the pane; the letterboxing of a real canvas was not seen)
- the real tRPC watch after a reconnect, the Dock badge with a live watch, the classic route in a real install, the light theme at 390 px
- a deleted chat open in another tab keeps saying "No such chat." until another chat is picked
