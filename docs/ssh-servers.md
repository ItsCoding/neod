# Saved ssh servers

neod keeps a list of computers you sign in to over SSH, next to this server, its machines and its containers. A saved server has a
name (`web-02`), an address (`192.168.1.50`), a port, a user, at most one jump host, the host key you trusted and one way to sign
in. A terminal session on it is opened like any other.

The screens are part of the default features (`terminal.servers` in `NEO_FEATURES`); without it the Terminal offers no saved
server. An update switches it on once, also in a list you edited; take it out afterwards and it stays out
([Features](../install/README.md)).

## In the Terminal

- **Terminal › Servers** lists the saved servers with their state: reached, not reachable, host key changed, not signed in.
  A row opens a session; its menu tests the server, shows its details (address, sign-in, host key) and removes it.
- **Add a server** asks for the address, shows the host key to compare, asks how to sign in, and tests the login. A saved
  password is kept only when that login worked; a server with a key can be saved before the key is on it.
- A server's sessions are in the sidebar, the sessions list and the tabs, with the server's colour. New session lists the
  servers last. A server that neod starts nothing for (not signed in, a refused password, a changed host key) is greyed there,
  and its open tab does not try to connect until you have settled it in the details.
- A session that neod holds itself (no tmux on the server) has a dashed dot on its tab and a line under the terminal.
- Adding, trusting a host key and everything about a password ask for your password (and code). Setting up neod's key while
  adding asks twice: once to save the server, once to put the key on it.

What a session is called, and the menus on tabs, sidebar and lists, are in `terminal.md`. A server's colour can be any of
twenty or one of your own; before you go back to an earlier release, read "Names and colours" in `second-box.md`.

## Host keys

Adding a server first asks it for its host key, without sending anything secret. You compare the fingerprint with the server's own
(`ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` on it) and only that key is accepted from then on. When a server answers with
another key, neod does not connect and sends nothing: compare the new fingerprint and trust it, or find out why it changed. A new
address or port clears the trusted key and the saved password; a new user clears the saved password.

A jump host is a saved server itself, with its own host key and sign-in. It cannot have a jump host of its own.

## Signing in with a key

Each server gets an ed25519 key of its own, or uses one of yours from Keys & tokens. The line for the server's
`authorized_keys` is `restrict,pty <key> neod-<id>`: a terminal and files, no port or agent forwarding (while "VS Code" is
switched on for the server it also has `port-forwarding`, see below). You add that line yourself,
or neod adds it after signing in once with the account's password, which it does not keep, and then signs in with the key to
see that it is there. An `authorized_keys` that is a link to
another file is not changed.

When the key of Keys & tokens that a server uses is deleted there, choose another one for the server; it then has to be put on
the server again. A key that neod put on a server stays there, and neod keeps it, when you later switch the server to a saved
password; removing the server can take it off.

## Signing in with a saved password

neod can keep the account's password instead. A key is the better choice where the server takes one:

- a password works for whoever learns it, from anywhere the server accepts it; neod's key is limited and belongs to neod alone,
- you can take one key off one server without changing anything else,
- a key login asks no question a server can change.

A saved password is stored sealed with neod's vault key. It is given to ssh only when ssh asks for it, over a private channel: it
is never in a command line, an environment variable, a file, a log, the audit or an answer to the browser, and no call returns it.
A server that has a password can send it back in any shape, so where a password signs in neod repeats none of the server's words
in its messages: it says what it made of the failure (refused, closed, a changed host key, unreachable, the exit code). What a
command there answers (the system's name, the session list, a folder) is searched for the password before it is shown. What a
server writes into a terminal is shown as it is.

A server that signed in with a password once and uses a key afterwards counts as a key server again, its words included. It
has seen the password: change it if you no longer trust the server.

**One try.** neod takes a password as accepted only when its own ssh says so: right after a login was taken, ssh leaves an empty
file in the connection's private folder. When a server got the password and there is no such file once the connection has ended,
neod marks the sign-in as refused, whatever ended it: a refusal, a one-time code or another question, a request to change the
password, a cut connection, silence, a closed tab. It then does not send the password again: not on a reconnect, not when it reads
the session list, not on Test, and not for another server behind the same jump host. Your sessions in tmux keep running on the
server. The mark goes when you enter the password again or ask neod to try the saved one once more. neod answers no other
question, and it sends each server only its own password.

**One first, then side by side.** As long as neod does not know that a saved password works, one connection signs in with it
and the others wait; a tab says that neod is waiting for another sign-in. neod does not know it after its own start, after you
saved the password or asked it to try it again, and after an ssh to that server failed (a dropped connection, a changed host
key). Once the login is taken, everybody who waited signs in side by side, and nothing waits from then on. When it is refused,
none of those who waited is started. So a wrong password that you saved is sent once. A password that was changed on the server
while neod still takes it for good is sent once by every connection that neod starts before the first refusal is back (several
tabs reloaded at once, say), and not again after that.

**30 seconds for each login.** A login with a saved password has 30 seconds from the moment the server was given the password.
After that neod ends the connection and marks the password, as it cannot know what the server would have said; it is not tried
again until you say so. A connection whose server never asks for the password is ended after 30 seconds without a mark, and the
next one that waits may try. Behind a jump host with a saved password, each of the two logins has its own 30 seconds, and a
server there that does not answer is reported after 45 seconds.

Once the login was taken, nothing that comes later marks it: a command that hangs, a session that drops, or a server behind a
jump host that is switched off. So a jump host that stands still during its own login is marked, and one that let neod in is not.
Closing a tab during the sign-in does not mark it: neod lets that ssh run on until the login is there, or to its 30 seconds. A
tab that was still waiting leaves, and nothing is sent for it.

A stop of neod during a sign-in can go either way. The mark may not be written down, and the next start then sends that password
once more. Or a good password is marked, as the ssh that was signing in was ended with neod: enter it again or ask neod to
try the saved one once more.

Five wrong passwords from one address within ten minutes are refused for a while.

## Sessions: tmux on the server, or kept by neod

- With tmux on the server, a session runs in neod's own tmux server there (`tmux -L neo`). It survives a closed browser, a lost
  connection and a restart of neod. Your own tmux sessions are not touched.
- Without tmux, or when the server is set to "keep sessions in neod", the session is a login shell that neod holds. It survives a
  closed browser, and ends when the connection drops or neod restarts.

Removing a server, or changing its address, port, user or jump host, ends the sessions that neod holds: their ssh stops and they
show as ended. Sessions in tmux keep running on the server. neod lists them only while it finds them with the server's settings,
and not at all once the server is removed or set to "keep sessions in neod". The details and the question before a removal say
so before you save.

While a server has sessions kept in tmux, neod reads their list. A server that does not answer keeps its sessions and is asked
again after 30 seconds, then less often, down to once in ten minutes. What a server answers is limited: neod takes only the
sessions it made itself, at most 200, and leaves out a line it cannot show. A server is asked only while a session on it runs in
neod's list: when "Forget…" takes the last one off, that session does not come back by itself, even if it still runs on the
server. A shell that neod holds has no "Forget…": it is killed.

A terminal that is attached gives a line that says nothing 15 to 20 seconds (ssh's `ServerAliveInterval` 5 and `CountMax`
3), then attaches again; transfers, backups and the shells neod keeps have longer limits, about a minute. What the terminal
shows while a server does not answer, and how to close its sessions, is in `terminal.md`.

A session that a list does not name is asked for by name. It is shown as ended only when tmux says that it does not have it, or
that no tmux server runs; a session that was shown as ended and turns up in a later list runs again. While a computer takes more
than 5 seconds to answer, its sessions are tagged "Slow to respond", and while it gives no certain answer "Not responding ·
retrying". The same holds for this host, machines and a second box.

neod takes tmux for missing only when the server's shell looks for the program and does not find it; a tmux that is there but
cannot be started (a computer short of memory) counts as no answer. A server without tmux gets sessions held by neod. Sessions
that were in tmux there before are not shown as ended for that: they stay "Not responding · retrying" and cannot be opened until
tmux is back and the server has been tested again. The list offers no Attach for them and says why; "Forget…" in the row's
menu takes one off the list. The tag is on those
sessions only: the shells neod holds on the same server work and do not carry it.

## Claude Code on a server

neod can tell you what a Claude Code on a saved server is doing. It is off for every server until you switch it on in the
server's details (**Claude Code**), and switching asks for your password (and code). With it on, a session there has the chat
view: you read the conversation, write to Claude, and answer its permission dialogs, questions and plans from neod
(`claude-view.md`, "On a saved ssh server").

- **What you need on the server:** `claude` for the server's user, `perl` and `tmux`, and sessions kept in tmux (not "keep
  sessions in neod"). neod checks and says what is missing. `jq` should be there too; without it neod learns less of each event.
- **Switching on** installs neod's plugin for that user (`claude-view.md`, "Install the plugin") over the normal ssh
  connection. When neod has a newer plugin the section offers **Update**; neod never installs without your click.
- **While a session runs there**, neod keeps one more ssh connection that runs a small Perl program. It listens on two sockets only
  that user can open (`~/.local/state/neo/claude/events.sock` and `approve.sock`), passes on what the plugin's hooks say, and
  gives the approval hook the answer you gave. Claude Code needs no forwarding, no other key and no new permission of neod's key
  (only the "VS Code" switch allows forwarding). The program ends with the connection.
- **That connection is shared** (OpenSSH connection multiplexing): the program above, what an open chat reads and types, and
  "VS Code" (below) use it, so they sign in once. At most 8 programs run over it at once, more wait in line. When the server
  allows fewer (`MaxSessions` in its `sshd_config`), or scripts that hang there still hold them, neod says that no session is
  left on the shared connection; the listening program stays. A dialog that waits and VS Code's forward take none of those
  places. Its control socket is in neod's private runtime folder on this computer. A process that uses the connection cannot
  sign in by itself. The connection ends when nothing of the two needs it any more, when the server's settings change, and
  with neod.
- **Another way to the server** (address, port, user, jump host, trusted host key or sign-in, also any of these of its jump
  host) ends what neod holds there: the shared connection, every session switched on to answer dialogs, what was heard from the
  hooks so far, and VS Code's forward (open VS Code again). That is so whatever happened in between, for example when the server
  was blocked by a changed host key or a refused password first. A saved password entered anew counts as another sign-in. A
  server that only slept, or "Try the saved password again", changes nothing.
- **Answering dialogs** is off until you switch it on for a session in its chat (**Answer dialogs from neod**), and needs `jq`
  on the server. While the connection is down nothing can be answered: Claude asks in the terminal there.
- **When the connection is down** (a server that sleeps), the hooks keep the events in a file there and neod reads them when it
  is back. A server that is away is not an error and sends you no message. neod tries again with growing pauses, up to 10
  minutes. It does not try at all while the sign-in is refused or the host key changed, and while the session list gets no
  answer from the server it waits for that and then connects at once. When you are there yourself (you open the chat, send or
  answer something, or type in the session), neod tries at once instead of at the end of its pause, at most every 15 seconds;
  "Open in VS Code" does the same.
- **For a computer that sleeps, sign in with a key**: with this switched on neod signs in more often, and a saved password
  is marked as refused when the computer falls asleep in the middle of a sign-in.
- **What you see:** "Claude is working", "Claude needs you" or "Claude is finished" on the session. The messages to your devices
  are those of Settings > Notifications: "needs you" for a permission dialog or a question that stayed open for 20 seconds
  ("waits for you" when only that switch is on), "finished" and "stopped with an error". They name the session and the server,
  never a command or a text, and open the session's chat. They share the 10 an hour of the other Claude Code messages, and
  one server can send at most 5 of them. A session switched on to answer dialogs sends the approval message instead, which
  carries the first line of a Bash command, as on a machine; how many of those saved servers may send is in `claude-view.md`,
  "Push messages".
- **Switching off** stops the listener and removes the plugin and `~/.local/state/neo/claude` from the server (not when the
  plugin was there before, see below). When the server cannot be reached, it is off in neod at once, and the section says that the plugin may still be there, with a button to remove
  it. **Removing a server from neod does not remove the plugin from it: switch off first.**

neod hears only Claude Code running in its own terminal sessions. What the server says is not trusted: it can speak only for the
sessions that run on it.

If the same account is also this computer or one of neod's machines, do not switch it on as a saved server too: both would want
the same socket. When neod's plugin is there already as you switch it on, switching off only stops the listener and leaves the
plugin and the state folder, and the section says so; that is also so for a server you removed from neod and added again. A
plugin that the other side installs later cannot be told apart, and switching off removes it.

## VS Code on a server

"Open in VS Code" works for a session on a saved server as for one on a machine: the same button, the same progress, the same
idle stop, a window of the Desktop view behind the gateway. It is off for every server until you switch it on in the server's
details (**VS Code**), and switching asks for your password (and code). "On this computer" (your own VS Code over
`vscode://`) needs no switch: it uses your own ssh, not neod's.

- **What you need on the server:** Linux on x86_64 or arm64, `tmux` (or `systemd --user` with lingering), `curl` or `wget`,
  `tar`, `sha256sum` or `shasum`, about 1.5 GB free in the home directory and access to github.com for the first start. neod
  checks all but the space and the network when you switch it on.
- **Switching on** installs nothing yet. When neod signs in with a key of its own, it changes the options of its own line in
  `authorized_keys` from `restrict,pty` to `restrict,pty,port-forwarding`. No other line changes, none is added, and a line
  you changed by hand or a file that is a link is left alone (the section says so). With a key of yours or a saved password
  nothing is changed on the server: if the server refuses the forward, neod says so. When the line changed, the shared
  connection is ended and signs in anew, as sshd reads the option at sign-in; an open approval card goes back to the
  terminal then. When switching on breaks off while the line is being changed, VS Code stays off and the section says that
  the line may already allow forwarding, with a button to take that back.
- **What that permission allows:** sshd cannot grant the forward to one socket only. While the option is there, whoever holds
  neod's key for this server can forward ports through it (to the server itself and whatever it can reach). neod opens only
  the forward to VS Code's socket, and only while VS Code is in use.
- **The first start** downloads the pinned `code-server` release on the server (about 230 MB, from GitHub, checked against a
  SHA-256) into `~/.local/share/neo/code-server`. It listens on a unix socket only that user can open, never on a TCP port,
  and it stops when nobody has used it for the idle time (Settings > Terminal & Claude Code).
- **A server that sleeps** is not an error. The editor's page keeps trying and reconnects when the computer is back; neod
  opens the forward again then; pressing "Open in VS Code" opens it at once. A server that neod has given up on after the idle
  time with no window open is started again by the button. After a restart of neod while the computer sleeps, open VS Code
  again. From its start until it is stopped, VS Code keeps the shared connection open (above), also with "Claude Code" off.
- **The page comes from a computer neod does not manage.** It runs on its own name (`code-srv-<id>.<your zone>`), its own
  origin in the browser. It cannot read the panel, its answers or its sign-in: the panel's cookies are bound to the panel's
  name, none of neod's cookies is passed on to the server, and the panel refuses every change and every WebSocket from an
  origin that is not its own. Towards other apps (this host's VS Code too) the gateway refuses its requests and WebSockets
  (it may only send the browser there as a link does). Its window has the frame sandbox of every desktop app.
- **Switching off** stops VS Code there, removes `~/.local/share/neo/code-server`, `code-server-data` (the editor's settings
  and the extensions you installed in it) and `code-server-run` when they are this server entry's alone (below), and takes `port-forwarding` off neod's line again (a
  connection that "Claude Code" holds open at that moment is not cut: it keeps the permission until it ends, and neod opens no
  forward over it). A VS Code
  or `code-server` of your own is not touched; `code-server` may leave `~/.local/share/code-server` behind. When the server
  cannot be reached, it is off in neod at once, and the section says what may still be there, with a button to remove it
  later. **Removing the server** does the same first; if the server cannot be reached, the message says what stays.
- **An account that somebody else uses too** (this computer, a machine, a second saved server for the same account, another
  neod) has one set of these folders and one running VS Code for all of them. Each leaves an empty file with its own id in
  `code-server-data/used-by/` when it starts VS Code or finds it running. neod removes the folders only when this entry's
  file is there and no other, and only when they were not there already as you switched it on. In every other case they
  stay, and the section (or the message of the removal) says so; delete them by hand if nothing needs them. Switching off
  still stops a VS Code that this entry has open, also when another one was using the same program: open it there again.
  Folders that are there without any such file (used before these files existed) get one that says so, also after you
  changed the server's user or address, and no saved server removes them. Another neod of an older version leaves no such
  file: if it first uses the folders after this entry did, neod cannot see it.

## What neod leaves on a server

- the `neod-<id>` line in `~/.ssh/authorized_keys` (key sign-in; with `port-forwarding` while "VS Code" is on),
- with "VS Code" switched on and used: `~/.local/share/neo/code-server`, `code-server-data`, `code-server-run`, and, only
  while it is used, the VS Code server itself (the folders stay when the account's VS Code is used by somebody else too),
- `~/.config/neo/tmux.conf` and a tmux socket,
- with "Claude Code" switched on: neod's plugin in that user's Claude Code settings, `~/.config/neo/claude-marketplace`,
  `~/.local/state/neo/claude`, and, only while a session runs, the listening program,
- files you pasted into a session, in `~/.neo/uploads`; those older than a day go at the next paste,
- what you save or upload there over files. A `.neo-save-*.part` or `.neo-upload-*.part` file can stay when the connection was lost during a save or an upload and neod was restarted before it connected to that account again, when neod was killed, or when the server did not let it be removed in time. You can delete such a file by hand.

Removing a server ends its sessions in neod's list and deletes its keys and password here. It can also take neod's line off the
server; when that does not work, neod says which line to remove.

## What is refused

- The Assistant and API tokens have no access to saved servers, and no tool of theirs takes one.
- Zip, unzip, copy, search and the folder size are not offered for files on a saved server. neod serves those files over SFTP and the Files app shows them (`docs/files-browser.md`, "Files on a saved server").
- "Open in VS Code" (in neod) is refused for a session on a saved server until its "VS Code" switch is on (above).
- No bridge into Claude Code (neod's mod): a message is typed into the terminal. With "Claude Code" switched off there is no
  chat view and nothing can be answered.

Saved servers follow the "Terminals and consoles" row of the network access rules, and the terminal's transport rule. Adding or
removing a server, trusting a changed host key, putting the key on it and everything about its password ask for your password and
code again.

This computer, or a box, can be saved as a server too. It is then a saved server like any other: the "Terminals and consoles" row
governs it, not the "Host terminal" row.

Taking `terminal.servers` out of `NEO_FEATURES` again hides the servers from the list of targets. Sessions that exist can still be
opened, and their servers are still asked; close them, or remove the server, to stop that.

## Backups

neod's own backup (`docs/backups-disaster-recovery.md`) holds the servers with their keys and saved passwords, sealed. Whoever has
the backup and its repository password can open them, as with every other secret neod keeps. A restore brings them back.
