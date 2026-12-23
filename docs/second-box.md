# A second box

neod runs on one computer, the **box** you installed it on. Settings > Boxes lets you add a second computer to the same panel: the
panel (the first box) connects to it over SSH and can look at it, reboot it, switch it off and wake it. The first box stays
the only place you sign in. The second box has no panel of its own: it only does what the first one asks.

This page covers the first part, the boxes themselves. Machines and apps that run on the second box come after it, and have
their own pages.

Everywhere outside Settings > Boxes the panel names a box by its own name and its colour (a small coloured dot), never by the
word "box". With no second box added, nothing else in the panel changes. Once one is added, Home shows one line under the host
with its name and state, and a box that is away for two minutes shows up in the list of things that need attention.

## What the second computer needs

- Debian 13, installed and updated, on the same network as the first box, with a fixed address (a DHCP reservation in your
  router is enough).
- A user that can run `sudo`, and `curl` (the setup installs the rest).
- At least 8 GiB free on `/`.
- The first box must have the packed copy of its release that the installer keeps (`/opt/neo/packages`). A box installed by
  hand with an old installer has none; update neod with the installer of this release first.

## Adding a box

1. Open Settings > Boxes and choose Add a box (it is on the card "A second box").
2. Give it a name (letters, digits, spaces, dots, dashes) and a colour. They are what you will see in every list, and the
   colour is the only thing that tells two boxes apart at a glance. Choose Next. The panel asks for your password: adding a
   box is a critical action.
3. The panel shows one command and a countdown. Run the command on the new computer, at its own screen or over SSH, as a user
   that can use `sudo`. The command downloads the setup script from the first box and checks its checksum before it runs; the
   script asks the first box whether this computer may become a box, installs the same neod release, and reports back.
4. The dialog follows the setup (waiting, calling in, connected). When it says connected, the box is in the list, online, with
   its address and version.

The command holds a one-time code. It works once, runs out after 30 minutes and is shown only here: the panel keeps only a
hash of the code. Anyone who can read the line (in your shell history, or in the list of processes on the new computer while
the setup runs) can use it until it has been used or has run out, so run it on a computer you control and use an `https` address
of the panel if you have one.

- **Closing the dialog.** While the dialog still waits for the command to be run, Cancel (or the X) ends the offer and the
  code stops working. Once the new computer has called in, closing the dialog changes nothing: the setup goes on, and the box
  shows up in the list when it is done.
- **The code ran out, or the setup failed.** The dialog says so and why. Make a new command (the panel asks for the password
  again); nothing was changed on the new computer apart from what the setup had installed.
- **The computer is a box already.** The setup asks before it installs anything and stops with a message. Remove the box
  first (below), or run `sudo neo box leave` on that computer.
- **The computer has the same machine id as the first box.** A virtual machine that was cloned from the first box keeps its
  machine id, and the panel takes it for the first box and refuses it before anything is installed. On the copy run
  `sudo rm -f /etc/machine-id /var/lib/dbus/machine-id`, then `sudo systemd-machine-id-setup`, and run the command again.

## What a box card shows

Each card shows the box's name, colour and state, its address, the neod version it runs, its memory and its free disk space.
The first box has no actions; to reboot it, use Settings > Updates.

For another box:

- **Reboot** and **Shut down** ask first, name the box, and take the password. A reboot brings the box back by itself; after
  a shut down it stays off until you wake it from here (if its network card allows Wake-on-LAN) or press its power button.
  Nothing is raised as a problem for ten minutes after you started either.
- **Wake** is offered while the box is offline and the panel knows its network address.
- **Remove** asks first, and takes the password.

A button that cannot be used says why (for example "box-2 is offline").

## A terminal on the second box

The Terminal app lists the second box under "Other computers", next to this host. A session there is a shell, in its own tmux,
as the account the setup chose on the box (the login user; it has `sudo`, like the one on the first box), so it follows the
same rules as the terminal of the first box: it needs the same access, it asks for the password when the panel is locked, and a
session survives a closed window or a dropped connection.

- **The way in.** The panel opens the shell over SSH with a key it made for that box alone (not the key it uses to talk to the
  agent), only from the first box's address, and only to the host key it pinned when the box was added. A host key that is not
  that one is refused, never trusted for the first time and never retried. Sessions and pasted files are all that runs over this
  key: the file browser, scripts and port forwards do not.
- **The switch.** Each box card has a Terminal switch (the password is asked, both ways). Off closes the terminals that are open
  to that box at once, stops the panel from opening new ones, and asks the box to move the key out of the file its SSH server
  reads (`/etc/neo/ssh/terminal.keys`, root's) into one it does not read (`terminal.keys.off`). So the box refuses the key
  itself, not only the panel. The sessions stay in the box's tmux and come back when you switch it on again. Machines, apps and
  updates are not affected, and the connection stays up. The switch can only move the key the setup wrote: it takes no key and no
  path from the panel, so it cannot give the first box a way in it did not have.
- **A box that is away.** Off works at once on the panel's side and is passed on to the box when it is back (the panel says so).
  On needs the box to answer, because it puts the key back.
- **Removing the box** ends its sessions in the panel's list (the shells keep running on the box until it is switched off or
  you close them there) and deletes the key files, the one kept aside included.
- **What is not there yet.** The Assistant's host shell stays on the first box.

## Removing a box

Remove deletes the panel's key on the box and the pin the panel kept for it. Nothing on the box is stopped, and the box can be
added again later.

- If the panel still lists machines or apps on that box, it refuses and offers to forget them. They keep running on the box;
  the panel stops showing them.
- If the box was online, it deletes the panel's key files itself, and the panel says it was removed.
- If the box was offline, it could not, and the panel says so. Run `sudo neo box leave` on that computer later; it removes the
  two key files, and until then the panel's old key still opens the box.

## Updating both boxes

Both boxes run the same neod release. Whenever the panel connects to a box (after the panel was updated, or when the box comes
back), it compares the two releases.

- **The box is older.** The panel sends it the signed build it runs itself, the one it kept when you updated it in Settings >
  Updates. The box's own root helper checks the signature with the keys that came with its release, exactly as it does for an
  update of the panel, and installs it. The panel then waits up to 15 minutes for the box to answer with the new release. A
  box has no panel and no health page: it counts as healthy when its agent answers with the new release. If it does not, the
  box puts its old release back by itself.
- **The box is newer** (you went back to an older release on the first box). If the box still has that release installed, it
  goes back to it too. A release the box does not have is never sent; the panel says so, and you update the first box instead.
- **It is tried once.** If an update does not work (a full disk, a failed install, a box that does not come back) the panel
  tries once per release, then raises an item and shows the reason on the box's card with **Try again**.
- **Machines keep running.** Updating a box does not stop its machines or restart libvirt, QEMU or its network.
- **A first box installed by hand** has no signed build to send. Update it once in Settings > Updates (or run the installer
  again from a signed release); the panel says so on the box's card.

## Checking the hardware

The hardware check looks at the memory, the disk, the processor and, between two boxes, the network of either box. It is the
first thing to do with a new computer and a good thing to repeat when something seems slow. Everything it does on a box runs
as one fixed job with a fixed script: no word of what you click is ever put into a command.

- **Before it starts** the panel says what it will do and write: how much memory it will test, how much it will write to the
  disk, about how many minutes it takes, how many machines are running (they slow the test down and are slowed down by it) and
  which Debian packages it would install first. Nothing is installed until you agree: `smartmontools` (disk health),
  `memtester`, `fio` (disk speed) and `sysbench` (processor). They come from the box's Debian mirrors, once. Debian starts
  `smartd` (a service that watches every drive and mails root) when `smartmontools` is installed; if the check brought the
  package, it switches that service off again. A `smartmontools` that was there before is left as it was.
- **It refuses to start** while a backup, a restore, a move, an update, a download, an image or stack job, a machine being
  created or a disk job runs on that box, and says which; try again when it is over. The other way round too: **while a check
  runs on the first box, heavy work does not start next to it.** A backup, a restore, a move, a deployment, a download, an image
  pull or build, a machine creation, a disk scan, an auto-update, an update of neod, a package upgrade or the start of a machine
  is refused with "busy: a hardware check is running on this server"; a full disk test leaves a tenth of the disk free, and
  the memory test takes most of the free memory. What runs on a schedule (the backups, auto-update, the nightly disk scan) is
  not refused: it waits and starts when the check is over. One check runs per box at a time, at the lowest priority; if the box
  runs out of memory, the check is what the system stops first.
- **It never waits for ever.** The script writes a message that changes while a step works: the memory test shows the position
  that `memtester` is at inside its test (one test on a big memory takes an hour or more), the installation shows the last line
  of `apt` and how much it has downloaded, the disk test shows every test file (a file is 1 GB), and the other steps end by
  themselves (`sysbench`, `fio`). A check that shows nothing new for 30 minutes (a disk that gives less than 0.6 MB/s counts)
  is asked to stop and ends as "failed" with that reason. If a program of it hangs in the kernel
  (usually on a drive that does not answer) and the stop does not work within 10 more minutes, the check is given up: Home
  shows "A hardware check hangs" until the box is restarted, and nothing is held back for it any more. A long full test of a big
  slow disk keeps moving and is not stopped.
- **How a result is judged** (the same two rules for every part): "good" only with complete proof, "bad" only when the hardware
  itself was shown to be wrong. Everything else is "unknown", with the reason, or a warning where something is slow or hot.

  | Part | Good | Bad | Warning | Unknown |
  | --- | --- | --- | --- | --- |
  | Memory | `memtester` ran to its end with exit 0 | memtester printed a failure or ended with its own fault code (2 to 7) | none | not enough free memory, cancelled, killed or crashed (a signal is not a fault of the memory), could not start |
  | Disk | SMART is fine (or the drive has none), every test file was written whole, synced and read back right from the disk, and the test was not cut short | a block that came back wrong or missing, an input/output error of the drive while writing or reading | SMART shows a problem that is not a failure, or a test file that was read wrong once and right the second time (not proven bad, worth watching) | no room, no `openssl`, nothing written, cancelled, the disk filled up or the free space shrank so the test is not complete, the files may have come from the cache, a write or read that failed for another reason (the tool's words are shown), SMART could not be read |
  | Processor | both `sysbench` runs ended with exit 0 and gave a score, no throttling, not hot | none | the clock fell under load, the kernel counted throttling, or it reached 90 °C | a run was cut off or killed, a score is missing, the report does not say how `sysbench` ended |
  | Network | both directions ran for most of their time, at least 500 Mbit/s, not lopsided | none (a slow ssh stream does not show a broken card or cable) | slower than 500 Mbit/s or the two directions differ a lot | no answer, a stream that broke early |

  The whole check is the worst part; an unknown part, a part that was asked for and has no result, and a check that did not run
  to its end (cancelled, lost, hanging) are never "good".
- **Memory.** The size, speed and slots as the box reports them, then `memtester` on the free memory minus 2 GB or 20 %,
  whichever is more. It cannot test memory that is in use, so the result says what share of the memory was tested: the size
  `memtester` really got (it takes less when the system will not lock all it asked for), not the size that was planned. For a new
  computer, also run Memtest86+ from a USB stick.
- **Disk.** SMART health, wear, hours and temperature of every drive, then files with a pattern that depends on the position
  are written, the cache is dropped and they are read back. A block that is wrong or missing means "bad: the disk holds less
  than it claims". The speed is measured on the same files. The files are in one folder (`/var/lib/neo-hwcheck/files`, on the
  file system of the root folder: that is the one that is tested; other drives get SMART only), which is removed when the check
  ends, when you cancel it, at the next start and, after a power cut or a crash, at the next boot. **That folder can be very
  large** during a full test (all the free space but a tenth).
  - **Good needs proof.** A disk is "good" only when the test files were written and read back right, from the disk and not
    from memory (direct reads, or a cache that was dropped; never on ZFS or a memory file system). A test that did not run (no
    room, no `openssl`), was cancelled, wrote nothing, stopped early, or whose read back may have come from the cache is not
    good: the result is "unknown" and says why. The same holds for the whole check: a part that is unknown, or that was asked
    for and has no result, makes the check unknown, never good.
  - **A write that fails does not make a healthy disk bad.** Every test file is synced when it is written. A file whose write
    fails is not part of the comparison (it is removed); what was written whole before it is read back. "No space left" is
    "the disk filled up" (not a finding: something else used the space, run it again), an input/output error is the drive
    itself answering and is bad, any other error (a read-only file system) is shown in the tool's words and the test is unknown.
  - **A wrong block is looked at twice.** The first file that does not read back right is read once more (the usual way, with
    the cache dropped, when the first read was a direct one). Only a file that is wrong again makes the disk "bad". One that is
    right the second time is not proof against the disk, and not proof for it either: that file does not count as verified, the
    result is "warning" ("not proven bad, but worth watching") and says how many files were read wrong once. The second read
    shows in the progress ("file N again"), because on a sick drive it is as slow as the first.
  - **The read back is checked before it is trusted.** The first test file is read the way the read back reads, with the real
    block size, and compared with the pattern. A file system that gives a wrong answer to a direct read without any error is
    not believed: the files are read the usual way, and that counts as proof only when the page cache really was dropped.
  - **Quick** writes up to 10 GB. It says only that *the part that was tested* is fine. A file system decides where its files
    lie, so a quick test cannot reach every part of a disk in use, and it cannot say that the whole disk holds what it claims.
  - **Full** writes all the free space except 10 % (at least 20 GB). Only this one can say whether the disk holds what it
    claims, and only for the free space: space that files already take is not touched, and only when it ran to its end. It
    stops in time, before the disk is full; one that stopped early is unknown and does not say that the disk holds what it
    claims. There is no time limit: a 4 TB disk takes about nine hours, and Cancel ends it.
- **Processor.** One thread and all threads with `sysbench`, then 60 seconds of load while the clock and the temperature are
  read every second. A clock that drops under load is a warning ("throttling"). A virtual machine has no sensors; the result
  says so.
- **Network.** 10 seconds in each direction between the first box and the box, only when there are two. It is measured through
  the ssh connection of the panel and is labelled so; it can be lower than the network itself could carry.
- **Cancel** stops the check and removes the test files. While the packages are being installed it waits until `apt` and
  `dpkg` are done (stopping them in the middle would break the box's package system), then stops. A Cancel takes effect
  within seconds: the signal is not left to one try (the unit sends it again every 2 seconds until the check is gone, and so
  does every repeat of the panel's cancel), and the shell that receives it does nothing else than wait for the check.
- **If the panel restarts** the check goes on in its job and is picked up again. A check whose start the panel could not
  confirm (the call timed out, but the box may still start it, also on a box that shows the previous check) is followed until
  the box starts it or two and a half minutes have passed, and can be cancelled. If the box is shut down in an orderly way
  (a reboot, or `systemctl stop`), the check is stopped like a cancel and ends as "cancelled", although nobody pressed Cancel.
  If the box loses its power or crashes, the check ends as "failed" ("The check stopped unexpectedly") with what it had
  measured so far; the test files a power cut left are removed at the next boot. "Interrupted" is for a check whose box was
  lost for good or whose run another one replaced.
- **Results** are kept (the newest 50 per box) so a box can be compared with itself later and with the other box.

### Where it is in the panel

**Settings > Boxes > Check hardware** (the button is on the card of each box, this one too; with one box it works the same). The
page has four moments:

- **Choose.** A card for each part (memory, disk, processor, and the network between the boxes once there are two). Each says
  what it tests and about how many minutes it takes; a part that cannot run is off with the reason ("Needs a second box that is
  online."). Under the cards: how long all of it takes, how much it writes to the disk, which packages it installs first, and
  **Start check…**. A warning says the check puts the box under heavy load. **If machines run on the box** a second warning says
  they hold memory the check cannot test, and how much of the memory the test will cover (on a box with 31 GB where one machine
  takes 28 GB, about 3 GB). Shut the machines down first to test all of it. A box that is offline, busy, or that does not answer
  gets a banner with the reason and **Start check…** is off; while the plan is not known (being read, refused, or the box is
  away) the page says nothing about what is written. An address of a box that is not there any more (a saved link, **Check
  again** after the box was removed) shows that the box is gone and offers no start; it never falls back to this box.
  **Earlier checks** lists the saved results of that box.
- **Confirm.** Start check… asks once more, with what is installed, how much is written, how long it takes and how many machines
  run; then the password (it is a critical action).
- **Running.** Overall progress, each part done, running or waiting, and **Cancel check**. Cancel stops it and removes the test
  files. Leaving the page does not stop the check; when it ends the page moves to the result. If the box cannot be reached while
  it runs, the page says so (the check waits up to 3 minutes, then ends as interrupted; Cancel takes effect when the box is back).
- **Result.** A verdict for the whole check and for each part, with the figures behind it under "More numbers". A part that was
  not covered says so: the memory test cannot reach memory in use, the quick disk test checks only the part that was written. A
  check that did not finish (cancelled, failed, interrupted) shows what it had measured and the reason. **Check again** opens
  the choice of parts again (all ticked); it starts nothing. **Compare…** puts two finished results side by side (this box against its earlier self, or against the other box) and
  says for each figure which side is better.

The screens use the quick disk test only. The full test, which takes hours, is not offered in the panel yet.

### With two boxes in the other apps

Nothing changes while there is one box, or where Settings is not allowed (the boxes are not read there).

- **Machines list.** Each machine carries a chip with its box's name and colour, and a second row of filter chips ("All boxes",
  each box, with counts) sits beside the status filter. The sidebar names the box under each machine and, in place of the host
  capacity, shows **Free on each box** (free memory and free disk of each; a box that is not online says so and shows no numbers).
  The machines of a box that is not online stay in the list, greyed out and marked with the reason ("box-2 is offline."), their
  actions off and no link to their page; they are not counted as running or stopped (a filter **Offline** appears), sort after
  the others and have a grey dot in the sidebar. A note above the list says since when and has **Wake** if the box can be woken.
  The capacity card below the list says it is about this box. When the window is narrow the table folds columns away so that it
  never scrolls sideways: first CPU, then vCPU and Uptime, then Memory and the IP address. Status, Name, Box, Disk and the
  buttons always stay; the machine's own page has the rest.
- **New machine.** A step **Where** comes after Disk: each box with its free memory and free disk, and whether the machine fits
  ("Fits. 30 GB of memory and 476 GB of disk stay free." / "Too small. It needs … and box-2 has … free. Pick another box, or
  lower the memory in the Hardware step."). A box that is offline or on another version cannot be picked, and neither can one whose
  library is still being read; a box that has not got the install image ("No image.") or is too small can be picked, and **Next**
  waits (with the reason) until a box that fits is picked. **Review** shows the room on the box and holds **Create machine** back
  if the box went away or no longer fits in the meantime. A clone has no Where step: it is made on its source's box, and waits
  only while that box is away; if that box is removed while the wizard is open, the clone is held back ("The machine to clone is
  not there any more") and is never made on this box instead.

The calls are `hwcheck.*` (see `apps/server/src/routers/hwcheck.ts`).

## When a box is off

The card and the line on Home say what is wrong, and the actions that need the box online are off with a reason.

- **Offline.** The box does not answer. Its card shows since when, and the panel keeps trying. Its machines and apps stay in the
  lists, greyed out, until it is back; the panel changes nothing on them. After two minutes without an answer the panel raises
  an item that links here (not while you rebooted or shut it down yourself). If the box can be woken, Wake is on its card;
  otherwise press its power button. When it answers again the card turns online by itself.
- **Connecting.** The panel is opening the connection. It is not an error.
- **Version mismatch.** The box runs another neod release than the first one. You can look at it and remove it; reboot and
  shut down are off until the two match, and an action says "box-2 is being updated". The panel brings the box to its own
  release by itself, see "Updating both boxes" below.
- **Refused.** The box answered, but the panel does not trust it: its SSH host key changed, or the key the panel uses is
  gone. The card says why. Remove the box and add it again, after you have made sure the computer at that address is the one
  you set up.

A box that is off never stops the panel on the first box: only what runs on the second box waits for it.
