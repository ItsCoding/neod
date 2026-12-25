# Claude Code in the chat view

When a terminal session in neod runs [Claude Code](https://www.anthropic.com/claude-code), neod can show that session as a chat:
the conversation, the tools Claude used, what it is doing now and whether it waits for you. From the same chat you can send
messages, press Stop, and answer Claude Code's permission dialogs, questions and plans, which is the part that is useful on a
phone when a long task needs a yes. The terminal stays the real thing: every session is still an ordinary tmux session, and
the chat is a second view of it.

This is a viewer and a remote for a Claude Code that you already run. neod does not start Claude Code, does not sign in to it and
does not store its account or API key. Claude Code talks to Anthropic as usual, on the machine where it runs.

## What you need

- A terminal session on the host, in a virtual machine or on a saved server ("On a saved ssh server", below) that has tmux (the
  terminal sessions neod starts). Shells in containers have no chat view.
- Claude Code installed for the machine's login user (the `claude` command). `~/.claude` of that user is what neod reads.
  Claude Code `2.1.353` is the version the view was tested with (`2.1.348` and `2.1.349` also have fixtures). With a newer
  version the chat still works but shows "View may be incomplete".
- For live status and for answering dialogs, neod's plugin for Claude Code on that machine (below). Without it the chat still
  shows the conversation, a little later.
- `jq` and `perl` on the machine, for the plugin's hook scripts. neod does not install them; the plugin card says when they are
  missing.

## Open the chat

Open a terminal session that runs Claude Code. A **Chat | Terminal** switch appears within about 15 seconds. The chat shows the
thread (your prompts, Claude's answers, tool calls as cards with the command, the diff or the result, thinking folded), a status
line (working, idle, waiting for you, with the reason) and, when Claude uses agents, a strip with the team and the tasks. Long
outputs, diffs and images are loaded when you ask for them, and "Search older messages" looks through the whole conversation.
Switching to Terminal does not detach the terminal or reload the chat.

When a background task or agent ends, Claude Code writes a notification into the conversation. The chat shows it as one muted
line with the task's own summary (never the raw record), not as a message from you. Several in a row fold into one line such as
"3 background tasks finished" that opens to the list. A task that failed or was killed is never folded: it stays visible in the
warning colour.

Reading is as sensitive as the terminal's own history: a conversation holds file contents, command output and anything you typed.
So the chat follows the access rules of the Terminal app (see "Who may do this" below).

## Install the plugin

Settings > Terminal & Claude Code > **Claude Code view** lists the host and every machine with tmux. Each row says what is there:
Installed, Outdated, Modified on the machine, Turned off in Claude Code, Not installed, Claude Code not found or Not reachable.

- **Install** (or Update) puts neod's plugin on that machine with the `claude plugin` commands, as the machine's login user. It
  writes a small marketplace folder under `~/.config/neo/claude-marketplace` and edits that user's Claude Code settings; neod
  shows the plugin by the name `neo@neo-os`, which is the technical name and stays `neo`. Nothing is asked for a password.
- **Remove** undoes it (after a plain question).
- **Load into running sessions** sends `/reload-plugins` into sessions that were already running when you installed, so they
  pick the plugin up without a restart. It only types into a session whose prompt box is empty; a session with a draft or an open
  dialog is skipped, and the toast says how many took it and why the others did not. Nothing is typed unless you press the button.

What the plugin does on the machine: its hooks write one short line of **metadata** per Claude Code event: the event name, the ids
of the session, the tool call, the prompt and the agent, the tool's name, the type of an agent, the names of a teammate and its
team, the id of a task, the tmux pane, the permission mode, the working folder and the path of the transcripts, a few code words
that Claude Code defines (why a session ended or started, which kind of error) and the lengths of texts. Every field must have
its fixed shape, otherwise it is left out: never a command, a message, the text of a prompt or an answer, an error message, or
the sentence a denied tool may carry as its reason. (Without `jq` on the machine the line is shorter: the event, the session and
the plain words neod's state machine reads.) The line goes to a socket that neod forwards, so the
chat knows within a second that a session waits. A second hook answers permission dialogs, but only for a session you switched on (below). A small
module inside Claude Code (the "bridge") lets neod send your prompts and the commands you allowed. All of it is plain files you can
read in `apps/server/src/claude-view/plugin/`; a changed file shows as "Modified on the machine".

If a hook cannot reach neod, it does nothing and Claude Code carries on as if it were not there.

## Send a message, a command or Stop

Sending needs exactly what typing into that terminal session needs: you are signed in, and the Terminal app is allowed to change
things on the network you are on (see "Who may do this"). There is no unlock, no timer and no extra password: the composer is ready
whenever Claude Code is running in the session and neod can reach it. Sending is as powerful as typing into the terminal, because
Claude Code runs commands as the login user.

- A message goes in as if you had typed it. It waits, and the chat says why, while Claude is working ("Waiting: Claude is
  working"), while you have a draft in the terminal or the terminal is in use, or while a dialog is open. It is never typed twice.
- **Stop** presses Escape for Claude Code, only while it works.
- **Commands.** The safe built-ins are `/usage`, `/cost`, `/context`, `/model`, `/compact` and `/clear` (`/clear` asks for a
  confirmation), and you can add plugin commands in Settings > Terminal & Claude Code > Claude Code view > "Commands the chat may
  run". `/exit`, `/quit`, `/login`, `/logout`, `/config`, `/plugin` and `/reload-plugins` can never be run from the chat, and
  neod's own `neo-` commands cannot be allowed. A command that opens a panel in the terminal instead of answering (on the
  tested version `/usage`, `/cost`, and `/model` without a name) is listed greyed out with "Opens a panel in the terminal. Run it
  there." and the plugin's module refuses it, because the panel would stall it. On the terminal route (below) it is typed, and the
  chat shows the panel's screen with a button to close it. `/context` runs and says that Claude Code shows its answer in the
  terminal.
- **Files.** A picture or file you attach is stored on the machine and its path goes into the message, so Claude can read it.
- Two ways of typing: through the plugin's module (the normal way), or, for a session started before the plugin was loaded, by
  pasting into the tmux pane ("Typing through the terminal"). The second way looks at the screen first and refuses to type when
  it cannot tell that the prompt box is waiting for text, when a dialog is open, in vim normal mode, or when Claude is stopped or
  in the background and the pane belongs to a shell.
- At most 20 sends a minute per session, 65,536 characters per message.

## Answer dialogs from the chat

By default Claude Code's dialogs (a tool wants permission, a question with choices, a plan to approve, a form from an MCP
server) stay in the terminal. In the chat, **Answer dialogs from neod** switches that on for **one session**:

1. Choose which tools neod may answer for, **all tools** or **read-only tools**, and switch it on. Nothing is asked
   beyond what the terminal asks. The switch stays on until you switch it off, the session ends or 24 hours pass, and the card
   says until when.
2. When Claude Code asks, the chat shows a card with the real thing: the actual command, path or diff from the tool call, not
   Claude's description of it. Claude's own words are shown apart and labelled. The text is shown as plain text with hidden and
   direction-changing characters marked, and a plan is shown as the exact text first ("Formatting can hide parts of it").
3. You tap **Allow** or **Deny** (a reason you type goes to Claude, up to 500 characters). A question is answered with its
   choices; a plan is approved once, and Claude Code leaves plan mode and goes back to the mode it had before it (the button says
   so; if that mode was `acceptEdits` or `auto`, later tools ask less); an MCP form is filled in. **Always…** offers only what
   Claude Code itself suggested (a rule, a folder, a mode), for this session only.
4. A push message tells you that a session needs you, with the first line of a Bash command (cut at 80 characters, tokens and
   passwords masked). The full command only appears behind your sign-in.

**What an answer means.** An Allow is the same as pressing Yes in the terminal: Claude Code then runs that command as the login
user, with that user's rights. neod never allows anything by itself and has no "approve everything" mode.

Some requests are **critical**. To Allow one you confirm it in a dialog that says what will happen (for a Bash command, the
command line) with **Confirm** and **Cancel**: no password, no code, no passkey. Cancel sends nothing and the card keeps waiting.
Critical are: Bash commands, writes outside the project, edits of files that give permissions or run code (hooks,
settings, shell profiles, `.git` hooks), reads of credential files, MCP tools and forms from an MCP server, a web fetch of a site you have not allowed in this
session before, a plan unless neod saw it begin from the default mode, every "Always", and anything neod does not know. Every one of
them is confirmed on its own, also a command that turns off every permission prompt (bypass).

Everything else is **ordinary**: reading files, also outside the project (the card then says "reads outside the project"), edits
inside the project, questions, a web fetch of a site you already allowed in this session, a plan that goes back to the default
mode. An ordinary answer is one tap, and so is a Deny, even of a critical request: they need nothing more than the terminal's
own access. A URL sign-in requested by an MCP server always stays in the terminal.

If two devices have the same card open, the first answer wins and the other sees who answered. If you answer in the terminal, the
card says "Answered in the terminal". When neod restarts, the session is no longer switched on and Claude Code shows its own dialog
in the terminal. When neod does not answer within 15 minutes, or loses the connection to the machine, that one dialog goes to the
terminal; the session stays switched on (until the 24 hours are over or you switch it off), the card says that neod cannot reach
the machine, and the next dialog comes to the chat again.

In Claude Code's `auto` and `bypassPermissions` modes it asks little or nothing, so few or no dialogs reach neod; the switch says so.

## Push messages

Settings > Notifications has a **Claude Code sessions** card with four switches.

- **Needs you** is the push for an approval in a session you switched on. It is sent whether or not you have the chat open. It
  names the session and the machine and, for a Bash command, the first line of the command (cut at 80 characters, tokens and
  passwords masked); for another tool it says which tool. Approvals have their own limit of 60 an hour. Of those, one saved
  ssh server sends at most 30 and all saved servers together at most 45, so this host and the machines keep theirs; a request
  whose message is held back still shows its card in the chat.
- **Waits for you** (a permission prompt or question that stayed open for 20 seconds), **finished** (a turn of a minute or more)
  and **stopped with an error** (a rate limit or another API error) are not sent while you have that session's chat open. They
  carry only a session name and a machine, never the text of the conversation. Together they are limited to 10 an hour; the host
  has no share of its own, each VM can use at most 5 of the 10, so one VM cannot use up the hour. Backup alerts have their own room.

## On a saved ssh server

A saved server (`ssh-servers.md`, "Claude Code on a server") has a **Claude Code** switch in its details, off by default. With
it on, neod shows the state of a session, sends the messages above and offers the **Chat | Terminal** switch: the conversation,
agents, long outputs, pictures, slash commands, messages, files and Stop, as on a machine, and you can **answer its dialogs**
from the panel. What differs:

- A message is always typed into the terminal. neod's mod is not used there.
- neod reads and types over one ssh connection that it holds while a session in tmux runs on the server (OpenSSH connection
  multiplexing), so an open chat signs in no further time. A session kept in neod has no chat.
- The server is asked less often than a machine: what the plugin's hooks say brings the next read forward, else a new answer
  can take some seconds to show.
- While the server does not answer (it sleeps, the network drops), the chat keeps what it shows and says that the server is
  away; it goes on by itself when the server is back. What you typed and did not send stays. A message is never sent twice: when
  the connection broke while it was being typed, neod says that it cannot know whether it arrived, and you look before you send
  it again.

Answering works as on a machine ("Answer dialogs from the chat", above): you switch it on for one session, neod shows the cards
for permissions, questions, plans and forms, "Always" offers what Claude Code suggested, critical requests are confirmed, the
"needs you" push comes, one dialog waits 15 minutes and the switch lasts 24 hours. A dialog answered in the terminal closes its
card. What differs is the way there, as neod does not forward a socket to the server for this:

- The small program that neod runs on the server over ssh to hear the plugin's hooks also owns the socket the approval hook
  uses (`~/.local/state/neo/claude/approve.sock`). It passes each request to neod over that connection and gives the hook neod's
  one reply. neod writes the files that say which sessions are switched on over ssh as well.
- A session can be switched on only while neod is connected to the server, and the server needs `jq` and `perl` (without `jq`
  the hook does nothing and Claude asks in the terminal).
- When the connection is lost (the computer sleeps, the network drops), the cards close and the dialog shows in the terminal there.
  The session stays switched on, and the next dialog comes to neod again once it is connected. A reply that did not get there is
  lost; it is never turned into a yes. neod cannot know whether the hook took your answer, so the answered card says "Allow
  sent" or "Deny sent", with the device.
- Switching "Claude Code" off for the server, removing the server, or another way to it (address, port, user, jump host,
  trusted host key or sign-in, also any of these of its jump host) switches every one of its sessions off. A server that only
  slept keeps them.
- The server is not trusted: a request from it counts only for a session you switched on on that very server, and it can neither
  switch a session on nor answer for you.
- One server can ask 16 times at once and after that once every 3 seconds. What comes above is left to the terminal there, and
  one audit line a minute says so. A server that sends and does not read what neod answers is cut off when more than 1 MiB
  waits for it.

## Who may do this

- Everything uses the Terminal app's access level, per network, like the terminal itself (the per-network access levels in
  Settings): reading and answering need **change** level on the host's terminal or on the machine's shells, and the connection
  has to be local, over Tailscale or over HTTPS.
- Sending a message, Stop, an allowed command, attaching a file, closing a screen and answering dialogs need **the same access
  as typing into that session's terminal and nothing more**: the same per-network level of the Terminal app (or of the shells, for
  a machine) and the same connection rule. A network where the Terminal app is off or view-only cannot send, stop or answer from
  the chat either. If the Terminal app ever asks for a step-up on a network, the chat asks for that same step-up, because both
  are judged by the same rule. Only what an answer lets through (a critical request, an
  "Always") and `/clear` ask you to confirm, in a plain dialog that needs no password and no code.
- Sending and answering work from a signed-in panel only: never with an API token and never from the Assistant. The Assistant and
  `/mcp` have no tool for this feature.
- Every send, switch-on and answer is written to the audit log with ids, kinds, lengths and outcomes. The text of a prompt, a
  command or an answer is not stored.

## What it cannot do

- It shows Claude Code sessions in neod's terminal sessions on the host and in VMs with tmux. Sessions started elsewhere (your
  laptop, a container) are not found, and neod does not start or resume sessions. Saved servers: "On a saved ssh server", above.
- It does not work with Claude Code's own remote features and does not use the claude.ai account.
- It follows the transcript files Claude Code writes. A Claude Code version that changes that format can make parts of the view
  wrong or empty until the view is updated; unreadable lines are counted at the top. A new version shows a warning.
- Dialogs that Claude Code draws itself outside the hook mechanism (for example its own panels such as `/usage`) cannot be answered
  from the chat. A teammate's dialog in an agent team that is not the lead's is shown as "waits for you" and answered in the
  terminal pane.
- Messages typed through the terminal route can be refused when the screen is not clear. That is deliberate: it chooses not to
  type over typing into a shell.
- The plugin is not a security boundary against the login user itself: any process of that user can read the machine's token and
  talk to the bridge, as it can talk to the user's own tmux.
- A conversation of about 22 MB opens in a couple of seconds; much larger ones are read in pieces. Each text of a card is cut at
  20,000 characters and each tool result at 8,000 in the live view; "Show all" fetches more on demand, up to a stated size.

## Where the code is

`apps/server/src/claude-view/` (parser, followers, sender, approvals, the plugin in `plugin/`, the module in `mod/`),
`apps/web/src/features/claude-view/` (chat, cards, approvals), `packages/host/src/claude-read.ts` (the transcript reader). The
connections it makes are listed in `docs/outside-connections.md`.
