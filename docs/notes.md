# Notes

A notes app inside neod: pages in folders, with tags and search, written in a rich-text editor. Several of your devices can have the same page open and see each other type. It is a built-in app of neod's shell (a window on the desktop, a full-screen app on the phone; address `/notes`), behind the panel login like everything else. Feature name `notes`; it is on in a fresh install, and switched off by taking `notes` out of `NEO_FEATURES` in `/etc/neo/neo.env` and restarting neod (the app disappears, and the server answers 404 to everything under it).


## Using it

- **Pages and folders.** "New page" and "New folder" in the sidebar; a new item goes into the folder of the page you have open. Rename with the pencil or F2, move by dragging or with "Move to..." in the row's menu (the keyboard way), reorder with Alt+Up and Alt+Down. The tree is an ordinary keyboard tree: arrows, Home and End, Enter, Right and Left to open and close folders.
- **Page width.** The arrows button beside Rename switches the open page between the usual centred column and the full width of the window. Each page keeps its own width, and a new page (also one the Assistant makes) starts with what you chose last. A phone always uses the whole width, so the button is not there. The width is not part of the JSON backup.
- **Tags.** On the open page: type a tag and press Enter (lowercase letters, digits, spaces, `-` and `_`, up to 32 characters, up to 20 tags per page). The tag chips above the tree filter by tag.
- **Search.** The field above the tree searches titles, tags and the text of pages. Escape clears it.
- **Trash.** Deleting a page or folder moves it (and what is in it) to the Trash, with an Undo in the message. The Trash view restores it, or deletes it for good after a question. Deleting for good also removes the attachments of those pages and cannot be undone.
- **Last page.** Each browser remembers the page it had open and opens it again. `/notes/<id>` is a link to one page; in the Desktop view `/desktop?open=/notes/<id>` opens the Notes window on it.

### The editor

Type `/` for the block menu (headings, lists, to-do lists, quote, code block, table, callout, toggle, columns, divider, image, file, embed), or use the toolbar above the text; select text for the floating toolbar (bold, italic, link and so on). `#`, `-`, `1.`, `[]`, three backticks and the other Markdown shortcuts work as you type. Blocks can be dragged by the handle at their left. There is no AI anywhere in it.

- **Images and files.** Paste, drop or use the toolbar button. Pictures (PNG, JPEG, GIF, WebP, ICO) show in the page; PDF, MP4, WebM, ZIP, plain text, SVG and HTML are attached as a file you download (SVG and HTML are never shown or run). Anything else is refused. One file is at most 50 MiB, at most 50 uploads a minute. Files are kept on the NAS or the machine's disk, see below.
- **A picture's menu.** Copy image, Download (under the file's name) and Open large: right click the picture (or the menu key / Shift+F10 with the picture selected), where they come before Delete, Duplicate and the rest; hold it with a finger on a phone or tablet; or use its toolbar. With the picture selected, Tab moves into that toolbar instead of indenting (Escape goes back to the text); on a picture that is a list item Tab still indents. A page in the Trash has the browser's own menu only. Copy image puts a PNG on the clipboard, which needs https; without it, or when the browser refuses, a message says so: use Download.
- **Copying text with pictures.** Copy (or cut) a selection that has pictures and the clipboard holds formatted text with the pictures inside it, which mail and documents take, and plain text with a line per picture, `[Image: caption or file name]`. One copy takes at most 10 pictures and 20 MB; what does not fit, and a picture that has not loaded yet, is left out of the formatted text, keeps its line, and a message says so. Pasting into a note works as before and uploads nothing again.
- **Pasting it into neod's terminal** uploads the pictures like pasted files and puts their paths where their lines are, with no Enter at the end (a program such as Claude Code can then read them); one message says how many went in, or why some did not, with "Copy paths". Cmd+V (Mac), Shift+Insert and the browser's right click > Paste bring the formatted text. Ctrl+Shift+V in Chrome and Edge brings the plain text only: so it takes the pictures only in the tab where they were copied: neod keeps that one copy in memory until the next copy or cut in any neod tab of this browser, or until you are signed out. A copy made in another program is not noticed. Otherwise the `[Image: ...]` lines are pasted and a message says to press Shift+Insert (on a touch device and on a Mac: that the pictures were not pasted). A device that only watches the session types nothing, and a shell in a container takes the text without the pictures. Other terminals only take the plain text: use Copy image there.
- **Links:** only `http`, `https` and `mailto` addresses are links (anything else, such as a `javascript:` address, stays text). **Embeds** show only pages of neod's own zone (a gateway service) in a frame, because the panel's content security policy allows no other frames; other addresses stay plain links.
- **Code blocks** are highlighted (the common languages).

### Several devices at once

Everything you type is sent to the server as you type and appears on every other device that has the page open, with that device's cursor and selection in its colour and labelled with its name. The chips in the page header list the other devices that are in the page right now (a device with several tabs is one chip with a number). The text of a page is kept by the server, so closing the browser loses nothing that had been sent.

- **Device name.** The gear at the bottom of the sidebar opens "Notes settings". "This device's name" is what the other devices show for you (Mac, PC, Phone, or anything you type, up to 24 characters); it is kept in this browser, and empty goes back to the automatic name.
- **Offline.** When the connection drops a banner says so; you can keep typing, and what you typed is merged into the page when the connection is back. It is kept in the open tab only: closing or reloading the tab before the connection returns loses it (nothing of a note is left in the browser on purpose, so signing out leaves no text behind). If a page is opened while offline it stays empty until the connection is back.
- **A page that is trashed or deleted** on another device switches to read-only with a message.
- A page is limited to 32 MiB of text and edits; a bigger one is refused ("This note is too large to sync"): split it.
- The list of pages (tree, tags, trash) is read again every 10 seconds and when the window gets focus, so a page created on another device shows up within that time.

## Where things are kept

| What | Where |
|---|---|
| The text, tree, tags, page widths | neod's database on the host (`/var/lib/neo`). This is the live copy. |
| Attachments | `<storage>/files/<random>.<ext>` |
| A lossless backup of every page | `<storage>/<folders>/<title>.json`, one way (database to files) |

`<storage>` is `<NAS share>/neo-notes` when you have chosen a share, otherwise the host's `/var/lib/neo/notes` (`NEO_NOTES_DIR`), and the status line under the page says which, with a warning for the local disk.

**Choosing the NAS share:** Notes settings (the gear) > Storage. The list holds the shares that are set up for Docker in Disk > NAS shares and writable; "This machine's data directory" is the other choice. It needs your password (a recent login). Attachments already stored are **not** moved: the choice is refused while any page has an attachment, so choose the share before you attach files (or delete the attachments first). The backup needs no move, it is written anew to the new place. A chosen share that is not mounted never turns into a folder on the host's disk: uploads fail with the reason and the copies wait until the share is back.

### The backup (JSON)

Every page is written to a `.json` file about five seconds after the last edit (at most a minute after the first), and everything is looked at again after neod starts. Folders become folders, the file is the page title. The file holds the page exactly as the editor has it (the Plate node tree: colours, highlight, font size, alignment, callouts, toggles, columns, tables, code blocks, links, pictures and anything the editor learns later, nothing is converted or dropped), plus the title, the folders above the page, the tags, the dates, and the list of attachments it links to (id, name, stored name under `files/`). It is plain JSON (`"format": "neo-notes-page"`, `"version": 1`), so it can be read, searched and processed with any tool. Trashed pages are moved under `.trash/`. Titles that collide get ` (2)`; a top-level folder called `files` is written as `files (notes)`. The file `.neo-backup-manifest.json` in the same folder remembers which file belongs to which page: leave it alone, neod deletes only files it lists. If that file is there but cannot be read (a share that answers badly), or is damaged or half-written, the backup stops and writes nothing until it can be read; only a missing file counts as an empty list. If it stays that way, move the file away: neod then writes a new list and deletes nothing. On a share, rename it in Files (it is in the share's `neo-notes` folder; turn on "Show hidden files"). Without a share the folder is `/var/lib/neo/notes`, which Files does not open: in a root shell on the machine, `mv /var/lib/neo/notes/.neo-backup-manifest.json /var/lib/neo/notes/manifest.damaged`. A file at the place of a page that differs from the page goes to `.orphaned/`, and copies of pages deleted or moved before stay where they are until you remove them. The status line shows when the backup last worked or what is failing.

The backup is for keeping safe (the NAS has its own snapshots and backups) and for getting your text out, not a second place to edit: neod never reads a file back into the app while it runs. A file that is at the place of a page and is not the one neod wrote (edited by hand, or from another database), or one neod wrote from a later state of the page than the database had when neod started (the database was restored from an older copy), or one that cannot be read as a backup of the page, is moved to `.orphaned/<timestamp>/` before the page is written, never overwritten. Older versions of neod wrote `.md` files; on the first start with this version each page gets its `.json` and the old `.md` is moved to `.orphaned/<timestamp>/` (it is not deleted; the folder can be removed once the `.json` files look right). A page that cannot be written as a backup (more than 64 MiB, or nested more than 128 levels) is skipped and named in the status line; the other pages go on.

**Restoring from the backup** (the database lost, or a page deleted for good): the text is in the `content` array of the `.json` file; there is no import button yet. The file is valid JSON and every other field is described above, so a script can recreate pages from it, and the attachments are the files in `files/` named in the `files` list.

## What it does not do

No import, no export to other formats, no sharing with other people (everything is behind the owner's login), no comments, no history browser, no offline start (the app needs the server), and no tree updates pushed from the server (a 10 second refresh instead).
