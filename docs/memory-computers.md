# Memory on your computers

With the feature `memory`, Claude Code on your own computers can send a project's conversations to your neod. Every computer
is connected the same way, over neod's private name, at home and through Tailscale. Private names have to be set up.

## What a computer needs

- macOS or Linux, with `curl`.
- Claude Code 2.1.326 or newer.
- neod's private name resolves there and its certificate is accepted. With neod's default (a public certificate) there is
  nothing to do. If neod uses its own certificate authority, add that authority to the computer's trust store first (Keychain
  on macOS, `update-ca-certificates` on Debian). No certificate check is ever switched off.

## Add a computer

In neod: Memory, Computers, **Add a computer**. Copy the command and run it in a terminal on that computer:

```sh
curl -fsS https://<neod's private name>/memory/connect/<code> | sh
```

The code is good once, for 10 minutes. The command adds neod's plugin list to Claude Code, installs the plugin `neo`, and gets
the computer its own access, which goes into Claude Code's plugin settings (the token in the Keychain on macOS, in
`~/.claude/.credentials.json` on Linux). Besides, it writes one file, `~/.config/neo/installation`: a random id by which neod
knows this computer again when you connect it once more, so that a later No also holds for what it sent before
([The answer per folder](memory.md#the-answer-per-folder)). The plugin itself writes no file: it keeps an id in its own store,
at first the one of that file, or one of its own where the file is missing (a machine neod manages), and neod knows the
computer by each id it has said. The command runs nothing as administrator and changes nothing else.

Machines neod manages (the host, VMs, boxes) do not need this: installing the Claude Code plugin from neod sets the address
and an access of the machine's own while Memory is on.

The plugin a computer gets from this command only holds the memory part: it has no hooks for events or approvals.

## What Claude Code gets from neod

In a project with a Yes (or Only facts), the plugin also gives Claude Code:

- at a session's start, up to 4,000 characters of what you said or wrote about the project; with running notes on, one
  block of at most 8,000 characters with your decisions, those facts, the last session and the newest notes, which you see
  as one line in the terminal and can open ([What Claude is told](memory.md#what-claude-is-told)),
- the tools `memory_search`, `memory_read`, `memory_remember` and `memory_project`,
- `memory_timeline`, which says what happened on given days,
- `agent_files_list`, `agent_files_read`, `agent_files_write` and `agent_files_delete` for the folder
  [Agent files](memory.md#agent-files). They refuse until you allow this computer to use it (Memory, Computers). Writing
  and deleting ask you in the terminal first, and only in a folder answered Yes,
- the command `/neo-remember <text>`, which keeps one thing for the project.

With running notes on, Claude also gets one line beside a file it reads that notes name. In `claude -p`, where no person
is at the prompt and no app draws the session, a folder with a Yes gets the block at the start, the tools that read and
that line beside a file; the other folders get nothing ([What Claude is told](memory.md#what-claude-is-told)).

With "Running notes" set to "While you work, on this computer", the plugin also has Claude Code there write short notes of
the session with your own sign-in, and gives this session's notes back after a compaction
([Running notes](memory.md#running-notes)).

A computer sees what it sent itself. What other computers sent to the same project it sees only after you allowed it under
Computers ([Computers](memory.md#computers)). The timeline it gets holds nothing that neod asked GitHub.

## What it reports about the work

In a project with a Yes, also the tokens of each request, the Claude limits, the estimated cost, your commits (first line of
the message, branch, numbers of lines and files) and pull requests; with Only facts the numbers only. For the commits the
plugin runs `git log` in the project's folder, with the repository's own programs switched off. In a folder answered No it
sends token sums per hour and model, without any name, while neod counts them
([Tokens of folders answered No](memory.md#tokens-of-folders-answered-no)). Folders not answered send nothing of this.

## Newer versions

Claude Code does not update plugins of other sources by itself. Either switch updates on (`/plugin`, Marketplaces, `neo-os`),
or run:

```sh
claude plugin marketplace update neo-os && claude plugin update neo@neo-os
```

then start Claude Code again (or `/reload-plugins`).

## Remove it

On the computer, one command removes the plugin, the address and the token:

```sh
claude plugin marketplace remove neo-os
```

What stays there is the plugin's own small store (`~/.claude/plugins/store/neo_neo-os-*.json`: your answers per project, folder
paths, how far each transcript was sent; no conversation and no token) and the id in `~/.config/neo/installation`. Delete
them if you want that gone too.

In neod, **Remove access** on the computer ends its token at once. The plugin then says so, sends nothing, and names the two
ways on: a new command, or the removal above. Removing the plugin from a managed machine, or removing the VM or box in neod,
does the same for that machine. What a computer already sent stays in neod until you delete it.

## Who is called

Only your neod: the command, the plugin list and the plugin come from it, and the plugin sends to it. With running notes
written by the computer, Claude Code there also asks Anthropic, through your own sign-in. The command keeps Claude
Code's own optional traffic off for its calls (`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`); what Claude Code does when you use
it is between you and Anthropic, as before.
