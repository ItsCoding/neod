# Memory from a Mac

To bring the projects of a Mac into neod's memory, many at once. The full page is
[Memory on your computers](memory-computers.md).

## Before

- Claude Code 2.1.326 or newer, signed in.
- The Mac opens neod's private name, at home or through Tailscale.

## Steps

1. In neod: Memory, Computers, **Add a computer**. Run the copied line in Terminal.
2. If it says that `~/.local/bin` is not in your `PATH`, add the line it names to `~/.zshrc` and open a new window. Or call
   the command by its full path.
3. `neod memory`. Tick the projects with Space, press Enter, read what is sent, press Enter again.
4. In neod: Memory, Computers. Confirm the list.
5. `neod memory import`. Ctrl-C stops it; run it again to go on.

## Worth knowing

- A project whose folder is gone cannot be ticked: it cannot be checked for secrets.
- macOS may ask whether the terminal may read a folder (Desktop, Documents, Downloads, iCloud Drive). A folder it may not
  read is listed as one that cannot be read. Allow the terminal app under System Settings, Privacy & Security, Files and
  Folders, then run `neod memory` again.
- The Mac may sleep during a long import. It goes on when you run it again.
- `neod remove` takes the computer's access, the plugin and the command away again, and says what stays.
