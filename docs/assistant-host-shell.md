# The Assistant's host shell

`host_shell` runs one command on the machine neod runs on, as the owner's login account (`NEO_LOGIN_USER`), over the same local ssh the terminal uses. It is the tool with the most reach the Assistant has. This page says what it does, what protects it, and what it cannot be made to guarantee. The owner's overview, the autonomy table and the list of what is unverified are in `docs/assistant-runbook.md`.

## What it does

- One call, one command: the command is handed to `bash -c` as a single argument of a fixed wrapper script, never joined with other text. Each call is a new shell: a `cd` or a variable does not carry over (the tool has a `cwd` argument).
- The command has no input (its standard input is `/dev/null`) and a clean environment: none of neod's variables, only `PATH`, `HOME`, `USER`, `LOGNAME`, `LANG` and `TERM=dumb`.
- Standard output and error come back together. Only the last 64 KiB are returned; the result says how many bytes there were.
- A time limit ends it: 120 s by default, at most 900 s (`timeoutSec`).
- The command runs as a job of its own, in its own process group. Stop (and the time limit) send TERM to the whole group, KILL after 3 s, and the call returns when the group is gone or after 8 s at the latest (then the result says that the end could not be confirmed). A background job (`&`) ends when the command returns; something that must outlive the call has to start in a group of its own (`setsid`), which Stop does not reach.
- The key's `authorized_keys` options (`restrict,pty,port-forwarding`) are not changed: `restrict` switches off the pty and forwards, not commands, and the shell uses the plain no-pty exec the terminal's own tmux calls use.

## What guards it

- Autonomy: class `shell`. Ask and Normal ask for every call and the card shows the exact command (the page reads the call's input, not a summary); only Auto runs it without asking. A machine grant ("Allow for this chat") does not lift it.
- The terminal's two rules, checked when the tool runs: the transport rule (HTTPS, a Tailscale path or a local connection) and a password login no older than 12 h. A refusal is audited like the terminal's (`terminal.refused transport`, `terminal.refused recent-login`) and again as `assistant.shell.refused <reason>`, and the model is told in plain words. An old login does not fail the run: it waits for the owner to sign in again.
- Audit: actor `assistant`, target the chat id. Before the run, `assistant.shell.run <command>` with the command cut to 120 characters (control characters replaced by a space); after it, `assistant.shell.ended <how>`: `exit <code>`, `timeout`, `stopped`, `flooded` (with `unconfirmed` when the group was not confirmed gone), `unreachable` (ssh failed before the command started) or `failed`. A refused call has `assistant.shell.refused <reason>` instead. No row has the output. The whole command is only in the stored message.
- The process group's pid file is in `~/.cache/neo-assistant` (a folder of the login user with mode 700, made when missing and refused when it is a symlink, someone else's or open to others: the call then ends with exit 125 and the command never runs). Stop signals a group only if the file is the user's own plain file and its pid leads a process group.
- The wrapper has a time limit of its own on the host, the call's limit plus 15 s: if neo-server dies during a call, the command does not run on.
- An exit code of 255 is the command's own when the wrapper printed its start marker; only a 255 without the marker is reported as ssh failing.

## What it cannot guarantee

A shell cannot be held to neod's always-ask list (deleting a machine, deleting a snapshot, revealing a secret, and the other always-ask actions). That list is a guarantee only for neod's own tools: a command such as `virsh undefine`, `rm` or reading a file reaches the same things without neod asking. Every `host_shell` call therefore asks the owner in Ask and Normal, and runs without asking only in Auto, where it is unattended and as powerful as the account it runs as. The tool's description tells the model the same, and tells it to use the matching tool, so that the owner is asked, for anything the always-ask list covers.

The text is the constant `ALWAYS_ASK_LIMIT` in `apps/server/src/assistant/tools/shell.ts`; the Auto confirmation in the page and the runbook should use the same words.
