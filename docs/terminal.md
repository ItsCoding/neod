# Terminal

Sessions run in tmux (on the host, a machine, another computer or a saved ssh server); a shell in a container, and on a
server without tmux, is kept by neod. See `ssh-servers.md` for saved servers.

## Starting a session

**+** in a window's title bar starts a session at once where the terminal in front runs: the same host, machine, other
computer, saved server or container. It copies the place only, never the folder or the command. With no terminal in front
(the start screen, or an ended session) it takes the place a session was started on last. Where that cannot be used
(stopped, away, not listed any more, not allowed from this network), nothing is started and the list behind the arrow opens
and says why. A double click or a slow answer starts one session.

The arrow beside it lists the places: the one **+** would take, the others, **Containers…** (which opens the panel of the
place field), your quick starts, the start screen and **New session with options…** (name, start directory, start
command).

### Picking a place

On the start screen, in the options and on a phone, a place is picked in one field. It shows the chosen place; up to three
places used before stand under it, and choosing one of them starts nothing yet. **Start session** beside it does.

Open, the field has a search over every place (name, stack, kind, a server's address), the kinds with how many places each
has (All, Hosts, Machines, Containers, Servers) and the places: containers under their stack, what is not running last,
each with the reason and, where neod knows one, the way to put it right (a stopped machine's page, the Servers page). With
the keyboard: arrows, Home and End move, typing searches, Enter takes the place, Escape closes and gives the field the
focus back. On a phone it is a sheet, the kinds are chips and a stack folds open.

### The start screen

It shows when a window has nothing open, from **Start** in the sidebar and from the arrow. From top to bottom: the place
field, a search (Enter does what the line under it says), **Waiting for you**, **Open**, **Recent**, your quick starts and,
closed at first, "How sessions work".

- **Waiting for you** holds the sessions where Claude Code asks you something, and no others.
- **Open** lists what runs, one row each: the place, what runs there and in which folder, and how it stands (**Working**,
  **Quiet for …**, **Open on your phone**, **Read-only by …**, or why it cannot be reached). neod does not watch the
  output: "quiet" counts from the last time the session was attached or typed into. From two places on, chips show one
  place at a time. The row opens the session; taking over, mirroring, the history and the rest are in its menu. A session
  that is open in a window says which; opening it brings that window forward.
- **Recent** holds only sessions that ended without you: the shell was left, or its machine restarted. **Start again**
  opens a plain shell on the same target, in the folder neod last saw it in; neod keeps no start command, so none is run
  again. **Remove** takes one away, and after 24 hours they go by themselves.

A session **you** end (a tab, the close question, a menu, the side bar, a phone, on any device) is gone from every list at
once, and its tab with it: there is nothing to remove afterwards. Where the end did not happen, the session stays and says
so. The audit log keeps the entry; a link to the session says that it has ended. Sessions that were already ended before
this version go after 24 hours like the others.

neod says "ended" only where it knows that you ended the session, and it knows this until it restarts. Else, for a session
taken off the list or a link from before a restart, it says that the session is no longer in the list. A tab on a session
that ended by itself keeps its last screen until you close it, also after the day is over. That screen lasts while the tab
stays in front. **Remove** and **Clear all ended**, in any window or on any device, close such a tab at once.

**New session with options** chooses its place once, when it opens, and does not change it by itself. A link that names a
place which cannot be used chooses none: pick one. The start screen's place field does the same: it takes the place used
last when the screen opens, and then only you change it, by picking or by starting something from that screen. When the
place it shows is gone, it is empty until you pick one. The start screen asks about Claude Code only while it is on show,
and not where a shell would be refused: on a network that may only look, or over plain HTTP. The Claude Code card in
Settings asks nothing there either, and says what to open instead.

### Quick starts

A quick start is a name, a place, and optionally a folder and a command. Tick **Keep as a quick start** in the options to
make one (12 at most); rename or remove it from its menu. It is stored with the Terminal's settings, so it is in neod's
backups, readable for neod: think twice before a password goes into the command.

Only the panel writes and reads quick starts; an API token and the Assistant cannot. A browser that has not seen a quick
start's command as it is now shows it in full and asks before it runs it.

## Keys

In a Terminal window on the desktop (Option and Shift on a Mac):

| Keys | What |
| --- | --- |
| Alt+Shift+T | New session, as **+** |
| Alt+Shift+P | Choose where |
| Alt+Shift+] and Alt+Shift+[ | Next and previous tab |
| Alt+Shift+Page Down and Page Up | Move the tab right and left |
| Alt+Shift+U | Move the tab to a new window |
| Alt+Shift+X | Close the tab (asks if the session runs) |
| F2 on a tab | Rename |
| Alt+Shift+W | Close the window |

They work while the terminal has the keyboard. An open dialog in the window holds them back.

## On a phone

The Terminal opens on the sessions: the place field with **Start session** under it, what waits for you, what is open and
what ended without you. The options (name, folder, command) are behind **+** at the top. In a session, tap its name for the open sessions: hold the handle and drag to reorder, swipe a row to the
left to close it. A swipe across the header goes to the neighbouring open session; a swipe down on the terminal opens its
history.

A session's header has back, its name, **Detach** (**Leave** where this phone only watches) and **More**: Files, Attach
file, Clipboard history, History and VS Code. Beside the Chat and Terminal switch, and on a phone narrower than 360 px,
Detach is in **More** as well, so that the name keeps its room.

## What a session is called

A name you gave a session (in "New session with options" or with Rename…) always stays. A session nobody named is called by what runs
in it:

| In the session | Title | Second line (sidebar, sessions list) |
| --- | --- | --- |
| only a shell waits | the machine's, host's, container's or server's name, with the session's number from the second on: `dev-box`, `dev-box 2` | none |
| a program runs, in a Git repository | `program · repository`: `npm · site` | the machine's name |
| a program runs elsewhere | `program · folder`: `htop · log` | the machine's name |

- Each session gets a number when neod first has it: the smallest one no other running session of that machine has. The
  number of a running session never changes. A session that had ended and is listed again keeps its number, unless a
  running one has it by then: it then gets a free one.
- Where a name you gave is the same as the title a waiting shell would get, the shell shows a higher number that no other
  waiting shell there has.
- A program's title says the number only while another session of that machine (an ended one still in the list counts too)
  runs the same program in the same repository or folder. The two must be told apart, so each shows its number, and number
  1 is left out: the one with the higher number shows it from then on (`npm · site 2`), also when it had the plain
  `npm · site` alone before. The plain title is then the other one's.
- A tab has one line. When two open tabs would have the same title, the machine's name is added: `npm · site · dev-box`.
  Where that does not tell them apart (a waiting shell and an ended one with its old number), the newer gets another number.
  A notification does the same among the running sessions.
- The program is the name tmux knows it by (`node`, `python3`), not the command you typed.
- A shell kept by neod (a container, a server without tmux) shows only the machine's name: neod cannot see what runs there.
- Sessions from before this existed count as named by you, unless their name is one neod made up ("Session ab12", or the
  machine's, container's or server's name, with or without a number). So if the machine was renamed since, their old name
  stays as if you had given it. Those that still run get their number when they are next listed, oldest first; those that
  had ended get one with the update.

The same titles are used for the window's title and in notifications.

### How the repository is found

In the same ssh call that lists the sessions, neod looks for a `.git` in each pane's folder and above (32 levels, the first
200 sessions). It runs no `git`, opens no second connection and signs in no more often. The list is printed before the look,
so whatever happens to the look (a dead network mount, a machine with no process left, the call's time limit) the list is
what tmux said. A look that does not return is left behind after 2 seconds. After a look that did not finish, that target is
listed without one for 10 minutes, then 20, 40 and so on up to a day, until one finishes. A call that is cut off or breaks
before the list is out pauses the look too, but does not make the pause longer. An unreachable machine, a refused sign-in,
a lost connection, no tmux and no running tmux server pause nothing.

## When a computer does not answer

A machine, another computer or a saved server can go to sleep or be switched off while a session on it is open. A
terminal that was connected when neod found the computer not answering, and whose line has not broken since, stays in
sight under a line at the top, "Waiting for <name>…", with **Close session**. Otherwise a card covers it, "<name> does not
answer": when the line to it broke and did not come back within 3 seconds, and, while neod has the computer as not
answering, as soon as its line breaks and for a session opened during that time. A new try to connect does not take the
card away before the computer has answered. An attached terminal notices a dead line after 15 to 20 seconds.

- **Wait for it** shrinks the card to that line. neod keeps trying and reconnects by itself; a saved
  server is asked again when a terminal's connection to it holds, without waiting for the next try.
- **Close session** takes the session off neod's list and closes its tab, without a second question. It may still run on
  that computer. neod does not end it later. If the computer is asked again and lists it, it comes back as for "Forget…".
- When the computer answers again and the session is gone, the card says so and offers **New session here** and **Close**.

Where neod knows more (a changed host key, a refused password, a tmux that is gone), that card stays and has **Close
session** too, as "Cannot connect" has. A shell that neod holds is killed, not forgotten.

In the close question, **Cancel** and **Leave running** work at any time, also while a kill is under way; what came of the
kill is then said in a short message. When the computer does not answer, or the kill did not reach it, there is no kill to
choose: the question has **Cancel**, **Leave running** and **Close session**, which does what the card's button does. A
window asks the same way when none of the sessions it could kill is on a computer that answers. "Kill session…" in the
sidebar, the sessions list and a tab's menu goes by the same rules. neod refuses to close a session on a computer that
answers and still has it: that one is killed. A computer that neod does not know to be silent has 3 seconds to say so, and
one that was slower the last time it was asked has a second more than it took then, at most 10 seconds.

## Colours

A tab has a border in the colour of what runs in it: a machine's own colour, else its computer's; a saved server and this
server their own; a container its computer's. The open tab has the wider border and a faint tint. The sidebar, the sessions
list, the status line, the frame of the terminal and, on a phone, the session's name at the top carry the same colour. A
session whose target does not respond shows a small triangle where its dot is (its tab, the sidebar, the sessions list, the
phone's header), with or without a colour. With one computer and no colour picked no colour is shown, apart from saved
servers, which always have their own. How colours are picked: `second-box.md`, "Names and colours".

## Menus

Right click (or Shift+F10, the menu key, or a long press) on a tab, a session in the sidebar or a row of the sessions list;
the row's ⋮ has the same entries. Which ones show depends on the session:

- **Open**, **Open in a new window** (the desktop): not on a tab, which has "Move to …" and "Close tab".
- **Rename…**: in place on a tab and in the sidebar. An empty name is refused.
- **Detach**: every device lets go; the session keeps running.
- **Kill session…**: asks first. A tab does not offer it while another device controls the session.
- **Forget…**: only for a session neod cannot reach; takes it off the list, nothing is stopped.
- **Remove**: a session that ended without you.
- **Take over**, **Mirror** (only while another device holds it) and **History**: a row of the sessions list.

A machine's heading in the sidebar, and a saved server's entry, offer **New session here** and **Files** (the machine's or
the server's files in the Files app, no session needed: `docs/files-browser.md`, "Files in a machine"); a server also
**Test**, **Edit**, **Sign-in**, **Host key** and **Remove**. The arrow keys reach a heading as they reach a session, and
Shift+F10 or the menu key opens its menu. Everywhere else the browser's own menu stays.
