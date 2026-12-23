# Saved ssh servers

neod keeps a list of computers you sign in to over SSH, next to this server, its machines and its containers. A saved server has a
name (`web-02`), an address (`192.168.1.50`), a port, a user, at most one jump host, the host key you trusted and one way to sign
in. A terminal session on it is opened like any other.

The screens for this are not built yet. Until they are, the servers stay out of the list of terminal targets; adding
`terminal.servers` to `NEO_FEATURES` shows them there.

## Host keys

Adding a server first asks it for its host key, without sending anything secret. You compare the fingerprint with the server's own
(`ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` on it) and only that key is accepted from then on. When a server answers with
another key, neod does not connect and sends nothing: compare the new fingerprint and trust it, or find out why it changed. A new
address or port clears the trusted key and the saved password; a new user clears the saved password.

A jump host is a saved server itself, with its own host key and sign-in. It cannot have a jump host of its own.

## Signing in with a key

Each server gets an ed25519 key of its own, or uses one of yours from Security & keys. The line for the server's
`authorized_keys` is `restrict,pty <key> neod-<id>`: a terminal and files, no port or agent forwarding. You add that line yourself,
or neod adds it after signing in once with the account's password, which it does not keep, and then signs in with the key to
see that it is there. An `authorized_keys` that is a link to
another file is not changed.

When the key of Security & keys that a server uses is deleted there, choose another one for the server; it then has to be put on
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

Once the login was taken, nothing that comes later marks it: a command that hangs, a session that drops, or a server behind a
jump host that is switched off. So a jump host that stands still during its own login is marked, and one that let neod in is not.
Closing a tab while a slow server is still checking the password marks it: neod cannot know what the server would have said. One
case is not caught: when neod itself stops while it is checking a login, the mark may not be written down, and the next start
sends that password once more.

Five wrong passwords from one address within ten minutes are refused for a while.

## Sessions: tmux on the server, or kept by neod

- With tmux on the server, a session runs in neod's own tmux server there (`tmux -L neo`). It survives a closed browser, a lost
  connection and a restart of neod. Your own tmux sessions are not touched.
- Without tmux, or when the server is set to "keep sessions in neod", the session is a login shell that neod holds. It survives a
  closed browser, and ends when the connection drops or neod restarts.

Removing a server, or changing its address, port, user or jump host, ends the sessions that neod holds: their ssh stops and they
show as ended. Sessions in tmux stay on the server.

While a server has sessions kept in tmux, neod reads their list. A server that does not answer keeps its sessions and is asked
again after 30 seconds, then less often, down to once in ten minutes. What a server answers is limited: neod takes only the
sessions it made itself, at most 200, and leaves out a line it cannot show.

A session that a list does not name is asked for by name. It is shown as ended only when tmux says that it does not have it, or
that no tmux server runs; a session that was shown as ended and turns up in a later list runs again. While a computer takes more
than 5 seconds to answer, its sessions are tagged "Slow to respond", and while it gives no certain answer "Not responding ·
retrying". The same holds for this host, machines and a second box.

neod takes tmux for missing only when the server's shell looks for the program and does not find it; a tmux that is there but
cannot be started (a computer short of memory) counts as no answer. A server without tmux gets sessions held by neod. Sessions
that were in tmux there before are not shown as ended for that: they stay "Not responding · retrying" and cannot be opened until
tmux is back and the server has been tested again; "Forget…" in the row's menu takes one off the list. The tag is on those
sessions only: the shells neod holds on the same server work and do not carry it.

## What neod leaves on a server

- the `neod-<id>` line in `~/.ssh/authorized_keys` (key sign-in),
- `~/.config/neo/tmux.conf` and a tmux socket,
- files you pasted into a session, in `~/.neo/uploads`; those older than a day go at the next paste.

Removing a server ends its sessions in neod's list and deletes its keys and password here. It can also take neod's line off the
server; when that does not work, neod says which line to remove.

## What is refused

- The Assistant and API tokens have no access to saved servers, and no tool of theirs takes one.
- Files of a saved server are not served yet.
- "Open in VS Code", the Claude chat view and its plugin are not offered for a session on a saved server.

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
