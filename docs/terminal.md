# Terminal

Sessions run in tmux (on the host, a machine, another computer or a saved ssh server); a shell in a container, and on a
server without tmux, is kept by neod. See `ssh-servers.md` for saved servers.

## What a session is called

A name you gave a session (in "New session" or with Rename…) always stays. A session nobody named is called by what runs
in it:

| In the session | Title | Second line (sidebar, sessions list) |
| --- | --- | --- |
| only a shell waits | the machine's, host's, container's or server's name, with the session's number from the second on: `dev-box`, `dev-box 2` | none |
| a program runs, in a Git repository | `program · repository`: `npm · site` | the machine's name |
| a program runs elsewhere | `program · folder`: `htop · log` | the machine's name |

- Each session gets a number when neod first has it: the smallest one no other running session of that machine has. It
  keeps that number, so starting a program or ending another session never moves a name from one session to another.
- A program's title carries the number only when another session on the same machine has the same title: `npm · site 2`.
- A tab has one line. When two open tabs would have the same title, the machine's name is added: `npm · site · dev-box`.
  Where that does not tell them apart (a waiting shell and an ended one with its old number), the newer gets another number.
- The program is the name tmux knows it by (`node`, `python3`), not the command you typed.
- A shell kept by neod (a container, a server without tmux) shows only the machine's name: neod cannot see what runs there.
- Sessions from before this existed count as named by you, unless their name is one neod made up ("Session ab12", or the
  machine's, container's or server's name, with or without a number). So if the machine was renamed since, their old name
  stays as if you had given it. They get their number when they are next listed, oldest first.

The same titles are used for the window's title and in notifications.

### How the repository is found

In the same ssh call that lists the sessions, neod looks for a `.git` in each pane's folder and above (32 levels, the first
200 sessions). It runs no `git`, opens no second connection and signs in no more often. The list is printed before the look,
so whatever happens to the look (a dead network mount, a machine with no process left, the call's time limit) the list is
what tmux said. A look that does not return is left behind after 2 seconds. After a look that did not finish, that target is
listed without one for 10 minutes, then 20, 40 and so on up to a day, until one finishes.

## Menus

Right click (or Shift+F10, the menu key, or a long press) on a tab, a session in the sidebar or a row of the sessions list;
the row's ⋮ has the same entries. Which ones show depends on the session:

- **Open**, **Open in a new window** (the desktop): not on a tab, which has "Move to …" and "Close tab".
- **Rename…**: in place on a tab and in the sidebar. An empty name is refused.
- **Detach**: every device lets go; the session keeps running.
- **Kill session…**: asks first. A tab does not offer it while another device controls the session.
- **Forget…**: only for a session neod cannot reach; takes it off the list, nothing is stopped.
- **Remove**: an ended session.

A machine's heading in the sidebar, and a saved server's entry, offer **New session here** and **Files**; a server also
**Test**, **Edit**, **Sign-in**, **Host key** and **Remove**. The arrow keys reach a heading as they reach a session, and
Shift+F10 or the menu key opens its menu. Everywhere else the browser's own menu stays.
