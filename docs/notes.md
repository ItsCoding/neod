# Notes

A notes app inside neod: pages in folders, with tags and search, written in a rich-text editor, and databases (tables whose lines can each have a page). Several of your devices can have the same page open and see each other type. It is a built-in app of neod's shell (a window on the desktop, a full-screen app on the phone; address `/notes`), behind the panel login like everything else. Feature name `notes`; it is on in a fresh install, and switched off by taking `notes` out of `NEO_FEATURES` in `/etc/neo/neo.env` and restarting neod (the app disappears, and the server answers 404 to everything under it).


## Using it

- **Pages and folders.** "New page" and "New folder" in the sidebar; a new item goes into the folder of the page you have open. Rename with the pencil or F2, move by dragging or with "Move to..." in the row's menu (the keyboard way), reorder with Alt+Up and Alt+Down. The tree is an ordinary keyboard tree: arrows, Home and End, Enter, Right and Left to open and close folders.
- **Page width.** The arrows button beside Rename switches the open page between the usual centred column and the full width of the window. Each page keeps its own width, and a new page (also one the Assistant makes) starts with what you chose last. A phone always uses the whole width, so the button is not there. The width is not part of the JSON backup.
- **Tags.** On the open page: type a tag and press Enter (lowercase letters, digits, spaces, `-` and `_`, up to 32 characters, up to 20 tags per page). The tag chips above the tree filter by tag.
- **Search.** The field above the tree searches titles, tags and the text of pages. A database is also found by the names of its entries and by what is in its cells. Escape clears it.
- **Trash.** Deleting a page or folder moves it (and what is in it) to the Trash, with an Undo in the message. The Trash view restores it, or deletes it for good after a question. Deleting for good also removes the attachments of those pages and cannot be undone.
- **Last page.** Each browser remembers the page it had open and opens it again. `/notes/<id>` is a link to one page; in the Desktop view `/desktop?open=/notes/<id>` opens the Notes window on it.

### The editor

Type `/` for the block menu (headings, bulleted and numbered lists, check list, quote, code block, table, fold-out, the five boxes, diagram, formula, tabs, 2 or 3 columns, divider, image, file, embed, mention, live card), or use the toolbar above the text; select text for the floating toolbar (bold, italic, link and so on). `#`, `-`, `1.`, `[]`, three backticks and the other Markdown shortcuts work as you type. Blocks can be dragged by the handle at their left. There is no AI anywhere in it.

- **Images and files.** Paste, drop or use the toolbar button. Pictures (PNG, JPEG, GIF, WebP, ICO) show in the page; PDF, MP4, WebM, ZIP, plain text, SVG and HTML are attached as a file you download (SVG and HTML are never shown or run). Anything else is refused. One file is at most 50 MiB, at most 50 uploads a minute. Files are kept on the NAS or the machine's disk, see below.
- **A picture's menu.** Copy image, Download (under the file's name) and Open large: right click the picture (or the menu key / Shift+F10 with the picture selected), where they come before Delete, Duplicate and the rest; hold it with a finger on a phone or tablet; or use its toolbar. With the picture selected, Tab moves into that toolbar instead of indenting (Escape goes back to the text); on a picture that is a list item Tab still indents. A page in the Trash has the browser's own menu only. Copy image puts a PNG on the clipboard, which needs https; without it, or when the browser refuses, a message says so: use Download.
- **Copying text with pictures.** Copy (or cut) a selection that has pictures and the clipboard holds formatted text with the pictures inside it, which mail and documents take, and plain text with a line per picture, `[Image: caption or file name]`. One copy takes at most 10 pictures and 20 MB; what does not fit, and a picture that has not loaded yet, is left out of the formatted text, keeps its line, and a message says so. Pasting into a note works as before and uploads nothing again.
- **Pasting it into neod's terminal** uploads the pictures like pasted files and puts their paths where their lines are, with no Enter at the end (a program such as Claude Code can then read them); one message says how many went in, or why some did not, with "Copy paths". Cmd+V (Mac), Shift+Insert and the browser's right click > Paste bring the formatted text. Ctrl+Shift+V in Chrome and Edge brings the plain text only: so it takes the pictures only in the tab where they were copied: neod keeps that one copy in memory until the next copy or cut in any neod tab of this browser, or until you are signed out. A copy made in another program is not noticed. Otherwise the `[Image: ...]` lines are pasted and a message says to press Shift+Insert (on a touch device and on a Mac: that the pictures were not pasted). A device that only watches the session types nothing, and a shell in a container takes the text without the pictures. Other terminals only take the plain text: use Copy image there.
- **Links:** only `http`, `https` and `mailto` addresses are links (anything else, such as a `javascript:` address, stays text). **Embeds** show only pages of neod's own zone (a gateway service) in a frame, because the panel's content security policy allows no other frames; other addresses stay plain links.
- **Code blocks** are highlighted (the common languages).

### Boxes, formulas, diagrams, tabs

- **Boxes.** Note, Tip, Warning, Danger and Success, each with its colour and symbol. Type `!note`, `!tip`, `!warn`, `!danger` or `!ok` (or `:::note` and so on) and a space on an empty line, or pick one in the menu. The symbol at the left changes the kind. A press on the title folds the box; that is part of the page, so it is folded on every device. Someone who may only look can open and close it for themselves. Enter starts a new line inside the box; Enter again on that empty line goes on below it. A callout made before the boxes is shown as a Note with its own symbol, and is not changed until you change it.
- **Formulas** are written in KaTeX's TeX, on their own line (`$$` and a space on an empty line) or inside a line (`$$a^2$$`). Press one, or select it and press Enter, to edit its text. A formula has at most 2000 characters and may expand 100 macros, and one nested very deeply (some thirty levels) is not drawn; `\href`, `\includegraphics` and the `\html...` commands are not followed. One that cannot be drawn is shown as its text with the reason.
- **Diagrams.** A code block in the language Mermaid is drawn: the text on the left, the drawing on the right (on a phone below). "Show only the drawing" hides the text for you; it comes back with the next visit. Code blocks that were already in that language are drawn too, unchanged. A diagram has at most 20,000 characters and 500 connections, and drawing it may take 5 seconds. A mistake is named with its line; the text is kept. The drawing is a picture: links and clicks in it do nothing, and it loads nothing from outside.
- **Tabs.** A block with several tabs, each holding blocks of its own. Press a tab to show it and press the shown one (or F2) to rename it; drag a tab to move it, or use the "⋯" beside the tabs. With the keyboard the arrow keys change tab and Alt+arrow moves it; Delete asks first, because everything in the tab goes with it. Which tab you see is not stored. From inside a tab, Alt+F10 puts the keyboard on the bar; Escape, the down arrow or Alt+F10 there puts it back into the shown tab. Undo does not take back the move of a tab (move it back instead): it would take along what others have written in the tab since. Undoing a new tab, like undoing any new line, takes away what somebody else has written in it meanwhile.
- **Columns and fold-outs.** "2 columns" and "3 columns" stand side by side (on a phone one below the other); "Fold-out" (`+` and a space on an empty line) is a line that folds what is indented below it.

Text in all of these is found by the search, and the Assistant and API tokens read it as plain text: a formula as its TeX (without `$`), a diagram as a code block with its text, each tab's name before what is in it, a box as its text (not its kind or whether it is folded). Copying to another program gives the same words, with `$…$` around formulas; a box's kind is not among them, and a date is copied as it is written on the page. Copied and pasted within neod, a box keeps its kind and a date stays a date. Version history shows every tab and every box open, and both forms of a changed formula or name. The Assistant cannot make these blocks, and replacing a page's text through it removes them.

What an older neod does with all of this, and with what is under "Text" below: a release that knows "Needs a newer neod" keeps everything. Boxes are callouts there and diagrams code blocks; the tabs stand one below the other; a formula, the name of a tab, a date in a line and the table of contents show as "Needs a newer neod" until you update again, and colours and alignment are not shown. neod 0.1.0-beta.5 and 0.1.0-beta.6 keep the blocks and the colours too, but turn a formula or a date inside a line into its plain text (the TeX, the day as `2027-02-15`) when they open the page, and that is saved.

### Text

- **The "/" menu** lists everything that can be put into a page, in groups; type to filter it. The marks on its right can also be typed (or, for super- and subscript, pressed). "Insert" (+) in the toolbar has the same entries without the styles of text. On a phone the menu is a sheet at the bottom.
- **Colour and alignment.** Eight colours for text and for its background, chosen to be readable in light and dark: for selected text in the toolbar, for a whole block by its grip or right click > Colour. A block can also be centred, set right or justified. "Highlight" is as it was. Copied into another program, the text arrives with its colours (those of the light theme) and alignment, where that program takes formatted text.
- **Superscript, subscript and keyboard keys** are buttons of the toolbar.
- **Emoji.** `:`, a letter and one more sign after a space (or `:+1`, `:-1`) lists the emoji that fit; arrows and Enter pick one, Escape closes the list. The emoji are your device's own. The list of names is part of neod and is loaded when first used; if it cannot be fetched, the list says so.
- **Date.** `//` and a space (or "Date" in the menu) puts today's date into the line; press it to choose another day. It is a day, not a time: it reads the same in every time zone. A day typed into its field is written when the field closes.
- **Table of contents** lists the headings of the page; a press goes to one, opening the tab, box or fold-out it is in. On a wide window the same list, "On this page", stands beside the text (not on a full-width page).
- **Find and replace.** The magnifier in the toolbar, or Ctrl+F (Cmd+F) while you are in the page. It looks in the text of the page, also in boxes, tabs, fold-outs, tables and code, not in formulas, dates or the names of tabs; capitals do not matter. "Replace all" is one step of undo. After Escape, Ctrl+F is the browser's own search until you click or type in the page again. Who may only look can search but not replace.

### neod's own things

- **Mentions.** Type `@` after a space (or choose "Mention") and pick a page, a machine, a stack, a container, a share, a backup or a saved server. In the line stand its name as neod has it now and its state as a shape and a word; a press (or Enter with the mention selected) shows a little card with "Open". What was deleted says "no longer there" with the name it had. What this device or network may not see says "not visible here" and shows no state.
- **The name is part of the text.** The page stores the thing's kind, its id and its name at the time you picked it. Whoever may read the page can read that name, also where neod shows them no state.
- **Live cards** ("Live card" in the `/` menu) show a machine, a stack or a backup as a block with its state and a few numbers, and "Open". Its menu changes which thing it shows, turns it into a mention, or removes it.
- **How often neod is asked.** While the window is in front: the state of everything a page shows in one go (in several when there is very much), again every 12 seconds; "Linked from" below a page every 15 seconds; the "Notes" part of a machine or a stack every 30 seconds. Not offline, where a card says from when its state is.
- **Linked from.** Below a page stand the pages that name it. A machine's and a stack's own page have a "Notes" part with the pages that name it (a database entry counts with its row). Pages in the Trash or in a trashed folder are left out, and nothing is listed where Notes are off or closed for the network. neod works this list out from the pages; it can be made again at any time. Just after neod started it may still be reading the pages; the list then says so and is not complete yet. One page is listed under at most 1,000 things and pages, the first ones in it.
- **To terminal.** A code block in Bash, Shell, plain text or no language has "To terminal". It asks for the line (if there are several) and the terminal, open or new. The terminal opens, and below it stand the whole line, the page it comes from and the button "Put it at the prompt". **neod types nothing until you press that button, and never presses Enter.** You press Enter yourself, or not. Comment lines and empty lines are left out, and lines joined with a backslash are one line. A block with a control character or a character that cannot be seen is not put anywhere. Where this network may not type into any terminal there is no button.
  - **Put it only at an empty prompt.** neod does not look at what runs in the terminal. A program (an editor, `top`) or a question that waits for one key (`Delete? [y/N]`) takes the line as input, and what follows the answer can run without Enter. That holds for every terminal: on this server, in a machine, in a container or on a saved server.
  - **When the line does not show.** If you have scrolled up (tmux copy mode), the line is lost: scroll back down and press "Put it again". Text that already stands at the prompt stays, and the line is added where the cursor is. In a shell in vi mode, press `i` first if you are in command mode, or the letters are taken as commands.
  - **When it cannot be put.** While another device is in control, the terminal is not connected or its session has ended, the bar says so instead of the button. A line that waited more than 10 minutes is not put; use "To terminal" again. If no terminal in this window takes the line (it opened in another window), a message says that nothing was put there.
- **By keyboard.** Enter on a selected mention or live card opens it, Escape goes back to the text, and Alt+Enter in a code block opens "To terminal". In the terminal, Ctrl+Shift+Enter leads to "Put it at the prompt" and Enter presses it; a moment later, once Enter is let go, the keyboard is back in the terminal. Escape on the button goes back to the terminal without putting anything. A key that was already held when the line was put does not run it.

### Several devices at once

Everything you type is sent to the server as you type and appears on every other device that has the page open, with that device's cursor and selection in its colour and labelled with its name. The chips in the page header list the other devices that are in the page right now (a device with several tabs is one chip with a number). The text of a page is kept by the server, so closing the browser loses nothing that had been sent.

- **Device name.** The gear at the bottom of the sidebar opens "Notes settings". "This device's name" is what the other devices show for you (Mac, PC, Phone, or anything you type, up to 24 characters); it is kept in this browser, and empty goes back to the automatic name.
- **Offline.** When the connection drops a banner says so; you can keep typing, and what you typed is merged into the page when the connection is back. A page you open while offline cannot be read until then. Notes itself does not start without the server, so reloading the tab only works once the server can be reached.
- **Text that has not arrived yet** is also kept in the browser of the device you typed it on, for every page, until neod has it. Only what neod does not have is kept, never a copy of the page. Closing or reloading the tab does not lose it, except the last moment (about a quarter of a second, a little longer on a page with a very long past) before a crash: it is sent when you open that page again on that device (for the page of a database entry: when you open its database). What you typed for a new entry before its page was there waits the same way. **Signing out does not remove it**, so on a computer you share, what you typed and neod did not get stays readable in that browser. That includes words you typed and deleted again while neod was not there. It is removed once neod has it, or when you discard it. A notice says "Text on this device was not sent", with "Copy text" and "Discard", when it cannot or should not be sent by itself: the page or entry is in the Trash or deleted (the notice says where to bring it back), you may only view it, it is too large, the part of the page you typed in was removed elsewhere, or neod was put back to an older state, for example from a backup. A tick you set or took off on a line that was removed elsewhere, for example because the check list was turned into a to-do list on another device, is listed there as "Ticked: …" or "Unticked: …". Where such a notice speaks of text you typed, deletions made there were not made either; a change with no words to show is listed as "Changes without text". Text for a page this neod does not have, typed into another neod that was reachable at the same address, is neither sent nor shown; you can only discard it. If the browser refuses to store it (its storage is full or blocked), it is only in the open window: a warning says so, the browser asks before the window closes, and closing it loses the text. Clearing the browser's data for neod removes it too. A tab that was left open and connects to a neod put back to an older state sends its page again: close or reload every neod tab before restoring a backup, else look in Version history, which still has the restored page.
- **A value or name typed in a database and not saved** (no connection, or neod does not take it) is kept in the open tab only: leave the field and open it again to find it, marked "Not saved yet". Only Enter, Save or typing on saves it then, so it never replaces something newer by itself. The browser asks before such a tab is closed or reloaded; if you close it anyway, it is gone. When the entry, column, view or choice it belongs to is deleted, a notice says so and offers "Copy text".
- **A page that is trashed or deleted** on another device switches to read-only with a message.
- A page is limited to 32 MiB of text and edits; a bigger one is refused ("This note is too large to sync"): split it.
- The list of pages (tree, tags, trash) is read again every 10 seconds and when the window gets focus, so a page created on another device shows up within that time.

## Versions

neod keeps older states of each page, so that you can look at them and go back. A version is a whole copy of the page's content. Open them with "⋯" in the page header > "Version history"; a page in the Trash has the same button, to look only.

### When a version is kept

A version is always the page as it was **before** a change:

- while you edit, before the first change and then once every 10 minutes (a page whose content is longer than 8 MiB: at most once an hour);
- before a large deletion: a quarter of the page's text (at least 200 characters), 2000 characters, or 10 blocks;
- before the Assistant removes or replaces something; what it only adds counts as an ordinary edit;
- before a restore.

A page with nothing on it is no version, and a state that is already the newest version is not kept twice. Opening or reading a page keeps nothing. (Opening a page that does not end with a paragraph adds one, as before, and that is an edit like any other.)

### In the history

The list is grouped into Today, Yesterday, the ones you kept by a name, and older ones, with the device that last changed the page. A version opens read only, either as "The page then" or as "Changes" (what was added and removed since; on a very long page it says "The page has changed" and compares again when you ask). "Keep this version" gives it a name, "Stop keeping" takes the name away. "Copy" copies all of it, and selecting text offers "Copy this part"; paste it into any page.

### Restore

"Restore" makes the page read as the version did, on all your devices at once, and keeps the page as it was first, so "Undo" in the message (or restoring the "Before a restore" version) brings it back. A page with nothing on it is not kept, so restoring onto one has no Undo. Only the content is restored, not the title, tags or folder.

What another device had already sent when the restore happens is part of the page at that moment: it goes back with the rest, and is in the "Before a restore" version. What is typed into ordinary text (paragraphs, headings, lists, links in them) and arrives afterwards stays on the page, also from a device that was offline, though it may stand at an odd spot where the restore changed the words around it. What is typed at that moment, or offline before it arrives, can be lost only here:

- in a table, a code block, columns, or a quote of several paragraphs that the restore changes or removes;
- in a line or block that the restored version does not have (one added since, also an empty line you start to write on), or has as another kind of block (a picture or a table instead of text);
- in a line that the restored version has in another place: one that was moved, or that another block was moved past;
- in one of two lines that the restored version has as one (a line split since);
- in a line rewritten so much that its words no longer show which one it was, where lines were also added, removed or moved around it;
- in one of several lines that read the same, when the restored version has fewer of them;
- in a link that the restored version does not have;
- in the caption of a picture or in an equation that the restore changes;
- in a paragraph of more than 500,000 characters that the restore changes.

### How long they stay

Once an hour neod thins the versions out: all of the last 24 hours stay, then the newest of each day for 30 days, then the newest of each week for 52 more weeks. Some stay longer than that: the page as it was before a day's first change stays as long as that day's newest version, a state that had stood unchanged for more than a day stays through the days and the weeks, and one kept before a large deletion, an AI change or a restore stays for all of the 30 days. A version with a name is never thinned; one whose name you take away stays for at least another 24 hours. Deleting a page for good removes its versions, named ones too; the question says how many.

Notes settings (the gear) > Versions sets the four numbers (how often while you edit, and the three spans; they also apply to the history of databases) and shows how much space the versions use. Lowering one removes older versions within the hour.

## Databases

A database is a table of your own: house jobs, books to read, things to renew. Each line is an **entry**, each column holds one kind of thing, and each entry can have a page of its own for longer text. A database sits in the tree like a page: it has a title, tags and a folder, and Rename, Move and the Trash work the same way.

### Making one

Press the arrow beside "New page", choose "New database", type a name and pick what to start with. It goes into the folder of the page you have open.

| Start with | What you get |
|---|---|
| Empty table | One column, "Name". |
| To-do list | "Done" (a checkbox), "Due" (a date) and "Reminder". The view "To do" is a to-do list (see below); "All" is a table of everything. |
| Project board | "Status", "Area" and "Due". It opens as a board by status ("By status"); "Table" shows the same entries as lines. |
| Reading list | "Title", "Author", "Status", "Link" and "Rating" (a number). |

Everything a template makes can be renamed, changed or deleted.

### Entries and cells

"New entry" (on a phone "New") adds a line and lets you type its name. With a filter on, the new entry is filled in to fit it where that is possible.

Click a cell to change it. Enter or "Save" keeps typed text, and so does clicking somewhere else; Escape leaves the cell as it was. A value that does not fit (words in a number column, a text that is too long) is not saved: the field stays open and says why, until you change it or press "Discard". In a text column Shift+Enter starts a new line. With the keyboard the arrow keys move from cell to cell, Enter or F2 changes a cell, Space ticks a checkbox and Delete empties a cell.

### Kinds of columns

The "+" after the last column adds one. A column's header opens its menu: rename, change type, move left or right, wider or narrower, sort, filter, what to show below it, hide, delete. The first column, the name of the entry, can be renamed but not removed or changed in type.

| Kind | What goes in |
|---|---|
| Text | Any text. |
| Number | A number, with a comma or a point. |
| Checkbox | Ticked or not. |
| Date | A day, if you like with a time and with an end date. A day without a time is the same day everywhere. Days and times are those of the server's time zone, on every device; on a device in another zone the date editor says so. |
| One choice, Several choices | Choices you name yourself, each with a colour. |
| Link | A web or mail address (`https://…`, `mailto:…`, or just `example.com`). |
| File | Files you upload. |
| Reference to a page | One of your other pages. |
| neod thing | A virtual machine (or this server), a stack, a container, a share, a backup or a saved server. |
| Status of a neod thing | How that thing is doing now. neod fills it in; you cannot type into it. |
| Reminder | When neod reminds you of the entry, and how it repeats (see "Reminders and repeats"). A filter finds the entries that have a reminder, or a repeat. |

A column of an unknown kind, made by a newer neod, says "Needs a newer neod". It is kept as it is.

**neod things.** "What it can hold" in the column's menu narrows the list to some kinds. Click a cell to search and pick; the card of the thing has a button "Open" that goes to it. A status column shows how one thing of the same line is doing: its stack if there is one, else a container, else a machine, else another thing. Its menu lets you choose which thing column it follows. The status is read again every few seconds while you look. Offline it says how old it is.

| Thing | What its status can say |
|---|---|
| Virtual machine | Running, Paused, Stopping, Stopped, Crashed, Suspended, Its computer is away. This server: Running. |
| Stack | Running, Partly running, Starting, Stopping, Stopped, Deploying, Crash loop, Waiting for NAS, Asleep, Wake failed, On another computer, Unknown. |
| Container (on this server) | Running, Unhealthy, Keeps restarting, Paused, Not started, Stopped, Dead. |
| Share | Available, Idle, Not mounted, Not answering, Failed, Unit missing. neod does not wake a NAS to find out. |
| Backup | Running now, Last run fine, Incomplete, Overdue, Sign-in needed, Last run failed, Never run, Off. |
| Saved server | Connected, Not checked, Sign-in refused, Last try failed. neod does not connect to a server just to show this. |

A thing that was deleted keeps its name and says "No longer there". From a network where you may not see that part of neod, it shows "Not visible from here" (see Settings > Access by network).

**Choices.** Type a new one while picking, or open "Edit choices and colours" in the cell or the column's menu to add, rename, recolour, reorder and delete them.

### Changing the type of a column

"Change type" in the column's menu first shows what would be lost, entry by entry (the first 100, with the number of the rest). Nothing changes until you confirm, and Cancel leaves everything as it was.

- **Into text** everything keeps its words. Files and neod things keep only their names.
- **Into a number** only plain numbers survive. Words are lost, and a number that would be written differently (`007`, `1,000`) is listed too.
- **Into a checkbox**: yes, true, 1 and x tick it; no, false and 0 leave it empty.
- **Into a date** only days written like `2027-03-14` (and full times such as `2027-03-14T09:00Z`).
- **Into a choice** the values become the choices (from several choices into one, only the first is kept; at most 200 different values).
- **Into a link** only web and mail addresses.
- **Into a file, a page, a neod thing or a status** nothing carries over, and a page reference cannot become anything else.

The old values are not thrown away at once: "Undo" brings the column back as it was, and so does restoring an older state from the history (below).

### Views, filter, sort, search and sums

A **view** is one way of looking at the same entries. There are four kinds:

| Kind | What it shows |
|---|---|
| Table | Lines and columns, to read and change values. |
| Board | Cards in groups by one column, moved from group to group. |
| Calendar | A month or a week, each entry on the days of a date column. |
| To-do list | Lines to tick off, in groups by when they are due. |

The tabs above switch between views. "+" beside them adds one of the four, and "⋯" renames, copies, moves or deletes the open one (the last view cannot be deleted). There you also change a view into another kind ("Change to table", "Change to board…", "Change to calendar", "Change to to-do list"): filter, sort and column widths stay, also those the new kind does not use. Deleting a view keeps the entries. A view remembers its filter, order, hidden columns, column order, column widths and sums, for everybody who opens it.

- **Filter**: one or more conditions on columns; all of them or any of them have to fit. What can be asked depends on the column (contains, is more than, is before, is overdue, is empty and so on).
- **Sort**: by up to five columns (not in a to-do list, where the date decides).
- **Columns in this view** (the slider button): show or hide columns.
- **Search** (the magnifier): finds any part of a word or number in the names and cells, so `17` also finds `117`. It does not look into the text of entry pages; the search field above the tree does that. A search is not saved.
- **Sums** (tables): below a column, "Count", "Filled in" or "Empty"; "Sum" for numbers and "Ticked" for checkboxes. They count what the filter and search let through, also lines not shown yet.

A long table shows 100 entries at a time and "Load 100 more" shows the next ones; a board shows 50 in each group, a to-do list 100. Search, filters and sorting look through all of them.

**Your own order** is one for the whole database. In a table without a sort, drag an entry by the handle before its name, pick a place in the handle's menu, or press Alt+Up and Alt+Down. A sorted table or board cannot be reordered by hand. Boards and to-do lists have their own ways, below.

### Boards

A board shows the entries as cards, in groups by one column: a choice, several choices or a checkbox. A new board, or a view changed into one, asks which column; if the database has none of these, it offers to add a "Status" column (To do, Doing, Done). "⋯" beside the views also has "Group by…" and "Hide empty groups".

- **Groups** follow the choices of the column: their names, colours and order. Entries without a choice stand first, under "No <column>", when there are any. When there are none, that group appears after the others while you drag a card, so that you can clear the value by dropping it there. With several choices an entry stands in every group of its choices. A checkbox gives "No <column>" and "<column>". "⋯" at a group renames, recolours, reorders or deletes choices, as in the table, and folds the group away.
- **Cards** show the name and the columns of the view that are filled in (choose them with the slider button). Click a card to open the entry; values are changed there. "+ New" at the foot of a group makes an entry with that group's value, filled in to fit the filter where possible. A group shows 50 cards; "Load more" shows the next 50.
- **Moving a card**: drag it with the mouse; on a touch screen press and hold it first (a swipe scrolls). Into another group it gets that group's value and the place you drop it, and one "Undo" takes both back. With several choices only the choice you took it from is replaced; dropped into "No <column>", that choice is removed. Within a group you change your own order, which a sorted view does not allow (moving between groups still works there). The board scrolls when you drag to its edge, and Escape gives up.
- **Without dragging**: "⋯" on a card has "Move to" every group, Up, Down and Open. With the keyboard the arrows go from card to card, Enter opens, Alt with the arrows moves the card, and the menu key (or Shift+F10) opens "⋯".

If another device moves or deletes a card while you drag it, or deletes its column or choice, the drag ends with a message. If the column a board is grouped by is deleted or changes to a kind that cannot group, the board says so and asks for another; no entry changes.

### A calendar

A calendar shows the entries on the days of one date column, a month or a week at a time. A new calendar, or a view changed into one, asks which column, or offers to add a "Date" column; "By “Due”" above the days changes it. An entry with an end spans its days, also over the end of a week or month, and a time of day stands before its name. Days and times are the server's, and so is "Today". The week starts on the day the language of your browser says. Month or week is kept with the view.

- **Going through**: the arrows go a month or a week back and on; "Today" comes back.
- **Entries**: click one to open it; "next" and "previous" there go by date. "+" on a day (it shows under the mouse) makes an entry on that day, filled in to fit the view's filter, and opens it. Filter, search and sort work as in a table; a sort orders the entries within a day.
- **Moving**: drag an entry to another day with the mouse, or press and hold it on a touch screen. Start and end move by whole days and the time of day stays, also over a change of the clock. One "Undo" takes it back. Escape, or letting go outside the days, changes nothing. A right click on an entry (or the menu key, or Shift+F10) has "Move to…", which picks the new first day from a small month.
- **Keyboard**: the arrows move from day to day, Page up and Page down by a month or week, Enter adds an entry on the day; Tab reaches the entries. After "Move to…" or closing an entry the keyboard is back on it (or on its day, when it is not drawn).
- **Entries without a date** are counted above the days. The count opens a list of the first 100, from which each can be given a day.
- **A full day** shows as many entries as fit and "+3" for the rest, which lists all of the day.
- **Very many entries**: a month or week shows at most 500; if there are more, the calendar says so, with the last day it got to. From that day on a day may have more than are shown: it says "Not all entries of this day are shown", and its number of further entries ends in "…".
- **On a phone** the month shows a dot for each entry and, below, the list of the day you tap; a week is a list of its days. "⋯" on a line is "Move to…".

Without a connection another month is worked out from what was read, if that was everything; if not, the calendar says that it cannot be read.

### A to-do list

A to-do list shows the entries to tick off, in groups by when they are due: **Overdue**, **Today**, **Next 7 days**, **Later**, **No date** and **Done**. Empty groups are not shown; each heading has its count. "Done" is folded, and its entries are read only when you open it. Inside a group the entries are ordered by when they are due, then by your own order. A date with an end is due at its end. "Today" is the day on the server, as everywhere in a database, and the list moves on by itself at the server's midnight.

- **Adding**: type a title in the line on top, pick a date with the calendar button if you like, and press Enter; the cursor stays in the line. Words such as "tomorrow" are not read, they stay part of the title. A new entry is filled in to fit the view's filter.
- **Ticking** ticks the checkbox, or sets the choice that means done. The line stays for a few seconds, so that a slip can be taken back, then moves to Done. "Undo" in the message and Ctrl+Z take it back too. Unticking puts back the choice the entry had before (empty if neod does not know it).
- **A line** shows the title, the date (red when it has passed, with how many days), a bell for a reminder, a repeat sign for a repeat, and the other columns the view shows. Click it to open the entry. Click the date to change it. "⋯" has "Change the date", "Move up", "Move down" and "Delete".
- **Your own order** counts only among entries due at the same time (for example all of one day, or all without a date): drag such a line by its title with the mouse, or press Alt+Up and Alt+Down.
- **Keyboard**: up and down move between lines, Space ticks, Enter opens, Delete deletes (with "Undo"), N goes to the line on top.
- **Which column is "done", which "due", which "reminder"**: the "To-do list" template sets all three. A list made in another database asks for them first, as it does when "done" or "due" is deleted or changed: it guesses, or offers to add a column. Choosing changes no entry. A to-do list made before reminders existed is not changed by itself: it has no reminder column, and neod neither reminds nor repeats there until you choose "Add reminders and repeats" in the options of its to-do view, which takes the reminder column that is there or adds one. The same menu entry helps when the chosen column was deleted. A second reminder column can be chosen from one of its entries with "Use this column for reminders".

Filter, search and the columns of the view work as in a table. In a database inside a note, "+ Add a to-do" opens the line.

### Reminders and repeats

Open a to-do (or click its cell in the "Reminder" column) and choose **Remind me**: at the due time, 10 minutes, 1 hour or 1 day before, or at a day and time you choose. neod reminds only of entries that are not done and have a due date, in a list outside the trash, and only by the column chosen for the list. A date without a time counts as 09:00; change that under "Notes settings". A new time counts for today too: a later one brings back what had passed, and an earlier one that is already over sends nothing. A date with an end is due at its end. "1 day before" is the same time on the day before. All times are the server's. A time that has passed when you set it is not caught up on (a chosen time, or today's set time for a date without one): the editor says that nothing is sent.

The reminder is a push message with the name of the to-do, when it is due and the name of the list, never text of its page. A tap opens the to-do (`/notes/<list>?entry=<entry>`). Turn on push on a device in Settings > Notifications; the switch "A to-do is due" there turns reminders off. The editor says so when no device gets notifications or the switch is off. Reminders are not sent by e-mail.

- A changed due date or reminder reminds again; an unchanged one never twice.
- **neod was off** at the time: at the next start it sends what was due in the last 24 hours one by one ("Was due at 18:00"), and older ones together in one message ("3 to-dos are overdue"). A message that no device took is tried again, three times.
- At most 30 reminders an hour, counted apart from other messages; the rest come together in one message. Each such message stands on its own and replaces no earlier one, and a second reminder of the same to-do is heard again.
- **After a restore** from a backup on the same machine, what was sent before is not sent again. A restore on another machine knows nothing of what was sent.
- A damaged entry is left out and noted in neod's log by its id; the other reminders go on.

**Repeat**: daily, weekly, chosen weekdays, monthly or yearly, with an end date if you like, counted from the due date or from the day you did it. When you tick a repeating to-do, in any view, or on the Overview, neod makes the next one in the same step, and one "Undo" takes both back. The repeat moves to the new one, so unticking and ticking the old one makes no second one. However long it was overdue, one is made, not one for every missed day. "Monthly" on the 31st takes the last day of a shorter month, and the 31st again after it. The new one has the values of the old and the same time of day, **not its page**; a due time that the night of a clock change does not have is an hour later that once, and as before after it. After the end date no next one is made. A full list (10,000 entries) makes none either: the tick stays, and the repeat stays on the done entry; delete entries, then untick and tick it again. A version of neod from before reminders keeps the column and its values, but ticks without making the next one.

### The Today tile on the Overview

The Overview has a tile **Today** that shows what is due over all to-do lists. It is not there by itself: add it with "Edit", then "Add tile". It is always two rows high. On a wide window drag its corner to any width from a quarter of the row; on a phone it comes large or tall.

- **What it shows**: **Overdue**, **Today** and the **Next 7 days**, the earliest first, each with the name of its list, and above them how many there are. It takes every database outside the trash that has a "done" and a "due", whether or not it has a to-do view. Entries without a date and entries due later are not in it. Each group shows at most 20; "+ … more" opens Notes.
- **Ticking** one off says so, with "Undo" for a few seconds. Undo puts back what was there, and leaves alone what somebody changed since.
- **Opening**: a title opens its list with the entry at the side. A bell and a repeat sign say which to-dos remind and repeat.
- **Adding**: the line at the bottom adds a to-do for today. It goes into the list added to last, else into the first one; the tile says which. With no list yet it makes one, "To-dos", at the top level. What you typed stays if adding fails.
- **Days and times** are the server's. The tile follows changes made elsewhere and moves on at the server's midnight, and when a time of today has passed.
- **View only** from your network: it shows the to-dos, without ticking and adding. **Notes closed** from your network: it says so and shows nothing. With Notes switched off on the host, the tile is not shown.
- API tokens and the Assistant do not get anything from it.

### Entries and their pages

"Open" beside a name (or Shift+Enter) opens the entry at the side; on a phone tap the name. There you see and change every column, go to the previous or next entry, delete the entry, and below the columns write its **page**. On a computer a button makes the panel fill the window.

Looking at an entry makes no page: the page is made with the first letter you type, and what you type is kept while that happens. It is an ordinary page after that, with the same editor, tags, version history and devices, and the entry's name is its title. It is not listed in the tree; open it through its entry, or find it with the search above the tree.

### Changes, deleted entries and history

- **Changes** (a tab in the open entry) lists what was changed in which column, from what to what, when and by which device. "Put back" sets an old value again. Typing in one cell for up to ten minutes is one line. neod keeps at most 200 lines per entry, and none older than a year. Moving an entry is not listed.
- **Deleted entries** ("⋯" in the database's header) lists them, newest first, with "Bring it back" and "Delete for good". Nothing there is removed by itself. A deleted entry's page goes to the Trash with it and comes back with it; "Delete for good" removes both and cannot be undone.
- **Version history** (the same menu) keeps earlier states of the **columns and views**, not of what is in the entries. neod keeps one before a column is deleted or changes its type, before a restore, and now and then while you change columns and views; "Keep this version now" keeps one under a name. Each state says how it differs from now. "Restore" puts the columns and views back, keeps the present state first, and offers "Undo". A column that leaves in a restore takes its values out of sight; a column that comes back shows the values still kept for it. Entries are never added or removed by a restore. How long states stay is set in Notes settings > Versions, as for pages; states with a name stay.

The values of a deleted or retyped column are kept while the columns or a kept state still include it. After the last such state has gone, neod removes them, at the earliest after it has run for another week.

### Undo

"Undo" in the message after a change, or Ctrl+Z (Cmd+Z on a Mac) while the database has the keyboard, takes back your own last changes, up to 50; Ctrl+Shift+Z or Ctrl+Y does them again. It covers cells, entries added, moved, deleted and brought back, columns, choices, type changes and views. It does not cover "Delete for good", a restore from the history (which has its own "Undo") or the text of a page (the editor has its own undo). A value that another device has changed since is left alone, and a message says so. The list is forgotten when you leave the database.

### Text of the database itself

Usually a database has no text of its own. It can get some when you type into its page with an older neod, or when the Assistant writes there. Then a line below the table says "This database also has text of its own". "Show" opens it in the same editor as a page, so you can read it, copy it, change it or delete it; where Notes is view only, you can read it. Looking changes nothing. The line goes when there is no text left and you have closed it. A database block in a note does not have it: open the database. Earlier versions of this text are kept, but there is no screen yet that shows them; "Version history" of a database is about its columns and views.

### A database inside a note

Type `/` in a page and choose "Show a database" or "New database". The block shows the database itself, not a copy: what you change there is changed everywhere. You can switch views, search, and give this one place an extra filter ("+ Filter for this place"), which changes nothing in the database. "Remove this block" in the block's menu takes it out of the note; the database stays. If the database is in the Trash or gone, the block says so. In a page's version history a block shows only the database's name.

### A check list becomes a to-do list

In a page with a check list, right-click a line (not the one the cursor is in; there the browser's own menu opens) and choose **Turn into to-do list**. On a phone, and anywhere else, put the cursor in the list and choose **Turn into to-do list** at the end of "Turn into" in the toolbar (on a phone the toolbar is one row: swipe it if "Turn into" is out of sight). One line takes the whole list around it; with several lines selected, only those. The to-do list is a new database in the folder of the note, named after the heading above the list, else after the note, and its block stands where the lines were. Ticked lines are done.

A line that holds more than a title can (bold and other formatting, links, lines under it, more than 200 characters, characters nobody sees such as the joiner inside some emoji or a soft hyphen, which a title leaves out) becomes an entry whose **page** has the whole of it, with the lines under it, their ticks and its pictures and files. Those files are copied, so the entry keeps them even when the note is deleted for good. A picture or file that is not there any more does not stop the list: the entry says that it is missing. Empty lines are left out. Several spaces become one in a title.

The page changes only after the database has been made. Nothing changes, and a message says why, when you are offline, the page is in the Trash, neod does not answer (a list with this name may be in your notes already; try again: it does not make a second list, unless the first one was changed in the meantime; that one stays and a new one is made), the list was changed while the database was being made (the new database then goes to the Trash), the list is in a table or in columns, it has nothing in it, or it has more than 1,000 items. A view-only page has no such menu entry. Before the lines go, neod keeps a version of the page.

**Undo** (in the message, or Ctrl+Z) brings the lines back as they were and puts the database into the Trash, unless it or a page of its entries was changed since, or another device has moved its block so that it is still in the page: then it stays, and a message says so. Redo never turns the list again (that would delete lines another device may have typed into): choose **Turn into to-do list** once more. If the list stood at the end of the page, the empty line made below it stays. If two people turn the same list at the same moment, it is made into two lists.

What another device types into the list in the last moment, after neod has answered this one and before the change reaches it, is deleted with the lines, as when a line is deleted while somebody types in it.

### Several devices, offline, view only

- **Several devices**: a change shows on the other devices that have the database open. Two devices changing different cells never overwrite each other; in the same cell the last change wins.
- **Offline**: you can read what is on the screen, not change the database, and cards and calendar entries cannot be moved. Another view, and typing in a search field that is already open, are answered from what was already loaded (a search cannot be started offline); if that is not enough, the view says that the entries cannot be read without a connection. The pages of entries you have open can still be typed in, as any page. A change that was on its way when the connection dropped is sent again when the connection is back, while neod stays open in that tab; after about 50 minutes it is given up with a message.
- **View only** (Settings > Access by network): nothing can be changed. You can still switch views, search, and filter and sort for yourself; that is not saved.

While a page is open, the status line says "Not confirmed yet" instead of "Synced" when neod has not confirmed something you typed for a few seconds, and a connection that no longer answers is made anew. If neod stops taking changes while you are in a page (the network is view only now, or an unlock ended), the page becomes read only and says why; what it did not take is kept, shown as not sent, and goes in when you may change the page again, if the place you typed in is still there. A line you removed while neod could not take it is not removed if somebody else has written into it since: what you did is then shown as not sent. Where neod cannot tell, it removes the line and keeps a version of the page from before.

### How much fits

| | At most |
|---|---|
| Entries in a database (deleted ones not counted) | 10,000 |
| Columns | 50 |
| Views | 20 |
| Choices in one column | 200 |
| Conditions in a filter | 20 |
| Columns to sort by | 5 |
| Characters in one text | 20,000 |
| Characters in one link | 2,000 |
| Characters in a name of a column, choice or view | 100 |
| Files in one cell | 20, each up to 50 MiB |
| One entry with all its values | 64 KB |
| A whole database, deleted entries too | 64 MB |

## Where things are kept

| What | Where |
|---|---|
| The text, tree, tags, page widths | neod's database on the host (`/var/lib/neo`). This is the live copy. |
| Attachments | `<storage>/files/<random>.<ext>` |
| Versions of pages | neod's database on the host, with copies in `<storage>/.versions/` |
| A lossless backup of every page | `<storage>/<folders>/<title>.json`, one way (database to files) |
| Databases | neod's database on the host, with a copy of each in `<storage>/.databases/` |

`<storage>` is `<NAS share>/neo-notes` when you have chosen a share, otherwise the host's `/var/lib/neo/notes` (`NEO_NOTES_DIR`), and the status line under the page says which, with a warning for the local disk.

Versions are also copied to `.versions/` in the Notes folder, one compressed JSON file each, so old states of a page can be read without neod; restoring from these files is not built yet. They are written when the page backup has just written, otherwise at most once a day, and a copy is removed when neod thins its version or deletes the page for good. Without a share they lie on the same disk as the database, so they do not protect against losing that disk.

**Choosing the NAS share:** Notes settings (the gear) > Storage. The list holds the shares that are set up for Docker in Disk > NAS shares and writable; "This machine's data directory" is the other choice. It needs your password (a recent login). Attachments already stored are **not** moved: the choice is refused while any page has an attachment, so choose the share before you attach files (or delete the attachments first). The backup needs no move, it is written anew to the new place. A chosen share that is not mounted never turns into a folder on the host's disk: uploads fail with the reason and the copies wait until the share is back.

So that a NAS can sleep, the backup leaves the share alone while no note or attachment waits to be written or deleted, apart from one look at every page after neod starts and the daily look below. While Notes is in front, its status line asks the share for its free space every 30 seconds. The attachments of a page deleted for good are deleted with it; if they cannot be deleted, the page stays in the Trash. Once a day neod looks for files in `files/` that its database does not know (left over by a crash, or written before the database was lost or restored from an older copy): it moves them to `.orphaned/<timestamp>/files/` and never deletes them. What an interrupted upload or write left in `.tmp/` is deleted (a whole copy that may be the only one of its kind is moved to `.orphaned/` instead: newer than the database has, of a page it does not know, or written by a newer neod). An attachment you only remove from the text of a page is kept until the page is deleted for good.

### The backup (JSON)

Every page is written to a `.json` file about five seconds after the last edit (at most a minute after the first), and everything is looked at again after neod starts. Folders become folders, the file is the page title. The file holds the page exactly as the editor has it (the Plate node tree: colours, highlight, font size, alignment, callouts, toggles, columns, tables, code blocks, links, pictures and anything the editor learns later, nothing is converted or dropped), plus the title, the folders above the page, the tags, the dates, and the list of attachments it links to (id, name, stored name under `files/`). It is plain JSON (`"format": "neo-notes-page"`, `"version": 1`), so it can be read, searched and processed with any tool. Trashed pages are moved under `.trash/`. Titles that collide get ` (2)`; a top-level folder called `files` is written as `files (notes)`. The file `.neo-backup-manifest.json` in the same folder remembers which file belongs to which page: leave it alone, apart from its own unfinished files in `.tmp/` neod deletes only files it lists. If that file is there but cannot be read (a share that answers badly), or is damaged or half-written, the backup stops and writes nothing until it can be read; only a missing file counts as an empty list. If it stays that way, move the file away: neod then writes a new list and deletes nothing. On a share, rename it in Files (it is in the share's `neo-notes` folder; turn on "Show hidden files"). Without a share the folder is `/var/lib/neo/notes`, which Files does not open: in a root shell on the machine, `mv /var/lib/neo/notes/.neo-backup-manifest.json /var/lib/neo/notes/manifest.damaged`. A file at the place of a page that differs from the page goes to `.orphaned/`, and copies of pages deleted or moved before stay where they are until you remove them. The status line shows when the backup last worked or what is failing. When it has not got through for 30 minutes, Home lists it too, until a run works again.

**A share that hangs.** Every file call of the backup has a time limit. When one passes it, neod asks the share once whether it still answers. If not, the run ends ("The NAS share is not answering"; without a share it says the disk with the notes) and the pages wait for a later run. If it does, only that page failed: the others go on, and it goes after them next time. A call that has not come back holds its page and files until it does, and at three such calls the backup waits until one is back, so a hung share cannot stall the rest of neod. A page file that was being moved when this happened is set aside in `.orphaned/<timestamp>/` by a later run, never deleted.

The backup is for keeping safe (the NAS has its own snapshots and backups) and for getting your text out, not a second place to edit: neod never reads a file back into the app while it runs. A file that is at the place of a page and is not the one neod wrote (edited by hand, or from another database), or one neod wrote from a later state of the page than the database had when neod started (the database was restored from an older copy), or one that cannot be read as a backup of the page, is moved to `.orphaned/<timestamp>/` before the page is written, never overwritten. Older versions of neod wrote `.md` files; on the first start with this version each page gets its `.json` and the old `.md` is moved to `.orphaned/<timestamp>/` (it is not deleted; the folder can be removed once the `.json` files look right). A page that cannot be written as a backup (more than 64 MiB, or nested more than 128 levels) is skipped and named in the status line; the other pages go on.

**Restoring from the backup** (the database lost, or a page deleted for good): the text is in the `content` array of the `.json` file; there is no import button yet. The file is valid JSON and every other field is described above, so a script can recreate pages from it, and the attachments are the files named in the `files` list: in `files/`, or in `.orphaned/<timestamp>/files/` if neod has set them aside since.

### The copy of each database

A database is written to `<storage>/.databases/<database id>.json` (plain JSON, `"format": "neo-notes-database"`, `"version": 1`): title, folders above it, tags, dates, whether it is in the Trash, the columns and views, every entry with its values (also deleted entries, with the date of deletion, and values of columns deleted since), the id of each entry's page and the list of files in cells (stored under `files/`). Columns that were kept in the database's history go to `<database id>.history.json.gz` beside it. The name is the id, so renaming or moving a database never moves a file. It is written about five seconds after a change (at most a minute after the first), looked at once after neod starts, and the storage is left alone while nothing changes. The status line says when it fails.

The pages of entries are ordinary pages and are in the page backup, in a folder named after the database. The `.json` of the database's own page holds only the database's own text (see Databases), and is empty when there is none.

**Not in these files:** the list of changes of single entries (it is only in neod's own backup). **There is no import yet:** neod cannot read these files back into a database.

A database in the Trash keeps its files, marked as trashed; deleting it for good removes both. neod only writes over or removes a file it knows it wrote. Anything else there (changed by hand, from another database, or newer than a database restored from an older copy) is moved to `.orphaned/<timestamp>/.databases/`.

## Between versions of neod

A newer neod may put kinds of content into a page that this one does not know. They show as "Needs a newer neod": you can delete, copy and move them, not change them, and they stay on the page as they are. A neod older than this one does not have that rule and may remove such content from a page you open with it. It also keeps no versions and leaves the kept ones alone, in its database and in `.versions/`; deleting a page for good there still removes that page's versions from the database. Its "delete forever" also still removes pictures and files that other pages or versions use. A neod without databases shows one as an ordinary page, empty unless it has text of its own, and leaves `.databases/` alone: the files stay as they were until the newer neod runs again. **Do not delete that page for good there:** that deletes the database with all its entries. What you type into it there is shown below the table when you are back on this neod. The pages of entries are not listed in its tree; its search finds them. A database inside a note looks like an empty line there: do not type into that line, this neod does not show such text.

Mentions and live cards: a neod that has the "Needs a newer neod" rule keeps them and shows that in their place, not their names. neod 0.1.0-beta.5 keeps a live card as a block with its name, but turns a mention into its plain name as soon as it opens the page, and that is saved: the links are lost.

## What it does not do

No import, no export to other formats, no reading of database entries by the Assistant, no sharing with other people (everything is behind the owner's login), no comments, no offline start (the app needs the server), and no tree updates pushed from the server (a 10 second refresh instead).
