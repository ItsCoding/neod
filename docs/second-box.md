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

## Backing up and restoring machines of the second box

A machine on the second box is backed up like one on the first: **Backups** lists it, the schedule and the retention are the same,
and a backup goes to the same repository or share. Its disks are copied on the box that has them and sent to the first box over
the connection, so nothing is written to the second box's own disks except a temporary copy of the disk of a running machine.

- **Room.** A backup of a running machine needs room for that temporary copy in the storage of the box the machine is on, and the
  first box needs room for the staged copy. If either does not fit, the backup is refused and says how much room it needs and how
  much is free; it is never saved unencrypted instead.
- **The box is off.** A scheduled backup of a machine on a box that does not answer counts as missed, not failed: it leaves no
  failed entry and is not tried again every half minute. When the box is back the backup runs, if that is within the day it was
  due; a backup that is a day late is left for the next planned time. A backup you start by hand is refused with the reason.
- **A connection that breaks during a backup.** The backup fails and the temporary copy is removed as soon as the box answers
  again; if it does not, the panel removes it when the box is back.
- **Restore asks which box.** A new machine is made on the box you choose; it starts as the box of the machine in the backup. The
  choice only shows where Settings may be used and a second box has been added. A machine is only ever replaced on the box it is
  on. A backup of a machine that the other box cannot run (another processor architecture, a network bridge that box does not
  have) is refused before anything is copied.
- **An old disk that stays.** Restoring over a machine deletes its old disks afterwards. If another machine still stands on one
  (a copy made from it), it stays: Home says so and the machine's page in Backups lists it with **Remove it**. It is removed
  by itself as soon as nothing uses it, and never while something does.
- **Export.** Exporting a disk of a machine on the second box works the same way: the disk is copied there and sent to the first box.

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
