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
The first box has a link to Settings > Power & services, where it is restarted and shut down.

For another box:

- **Restart…** and **Shut down…** open the dialog of Settings > Power & services: it says what stops, wants the name of the box
  typed, and takes the password. A restart brings the box back by itself; after a shutdown it stays off until you wake it from here
  (if its network card allows Wake-on-LAN) or press its power button. Neither is possible while something works there that must not
  be cut: a restore, a move, work on a disk or packages being installed. After a restart nothing is raised as a problem for ten
  minutes; then Home says that the box has not come back. A box you shut down raises nothing until it answers again. See
  `docs/power-logs.md`, also for the box's services and its log.
  neod goes by the address you come from: through a VPN into your home network, or a Tailscale subnet router, it takes you to be
  at home, and the dialog says so.
- **Wake** is offered while the box is offline and the panel knows its network address.
- **Remove** asks first, and takes the password.

A button that cannot be used says why (for example "box-2 is offline").

## Names and colours

**Edit…** on a box card, this server's too, changes the name and colour neod shows for that computer. Only what neod shows
changes: the computer's network name and its backup folders stay as they are. A name is used once across the boxes.

This server can also have **No colour**, which is how it starts, and the way back after you picked one. It is then drawn blue
only where it has to be told apart: beside another computer, or once a machine has a colour of its own.

The colour field (the same for a box, a machine and a saved ssh server) has twenty named colours, **Your colours** and
**Custom…**, a colour picker with a field for the code. A colour you make is kept under Your colours until you take it off with
**Remove colours**; whatever uses it keeps it. Colours mark dots, tiles and borders, never text. An own colour that would be
hard to see is drawn a little lighter in dark mode or darker in light mode.

A virtual machine shows the colour of its box, or one of its own: pick it under **Colour** on the machine's Overview (on a phone
with **Change…**). It colours the machine's tile in the Machines list and on its page. With one box and no colour picked
anywhere, machines are not marked at all.

The colour shows wherever these are named: Terminal (see `terminal.md`), the machine lists, Home's Machines tile, Activity,
Backups, the job list, the machine's files. A new name for this server also shows in the menu bar and on Home; the network
keeps the computer's own name.

**Before you go back to an earlier release** (v0.1.0-beta.2 or older, which knows eight colours only): give every box and saved
ssh server one of blue, green, amber, red, violet, teal, pink or gray. With another colour, or one of your own, the list of
computers, the list of saved servers and the terminal's list of targets can fail there. If you are back already and a list
fails, update again, pick one of the eight, then go back. Machine colours and this server's name and colour do no harm: the
earlier release does not read them.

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

### Terminals of machines on the second box

A machine on the second box gets terminal access like one on the first: on its page (Machines > the machine > Terminal access) with
an account's password, once. With a second box, **New session** in the Terminal lists the machines that have no access yet, with the way to that page.
Its sessions run in tmux in the machine, and the pasted files go the same way.

- **The way there.** The first box logs in to the machine's own address on your LAN; the connection does not pass through the second
  box's key or agent. So a machine of the second box must be on the LAN bridge: a machine on that box's NAT network has an address
  that exists only there, and setting up access for it is refused before the password is sent. So is it for a machine with any card
  that is not on the LAN bridge. Directly before the login the second box is asked for the machine's address again: when it
  cannot say it, or says another one, nothing is sent (the guest agent in the machine lets its box say the address for sure). A
  name that machines on both boxes have is refused too.
- **When something is cut.** A session stays in the machine's tmux through a lost connection, a restart of neod and a second box
  that was away, and is opened again as the same session.
- **A box that is away.** The machine's group in the Terminal stays, says which box is away and keeps its sessions and its access.
  neod still tries to reach a machine that was running at its last known address: the machine may be up although the panel cannot
  reach its box.
- **A machine that moves** keeps its access: it follows the machine's UUID.

### Files of machines on the second box

The group "Machines" of the Files app lists the machines of both boxes, each with its box's chip and colour. Their files work
as on the first box once terminal access is set up: neod signs in directly at the machine's own LAN address, not through the
second box, and writes nothing on the second box itself. A machine with a network card that is not on the LAN bridge stays at
"Set up access once". While a box is away its machines are shown as they were last known; one that ran at a known address is
still tried, and its disks are shown again when the box is back. The second box's own folders cannot be browsed.

## Removing a box

Remove deletes the panel's key on the box and the pin the panel kept for it. Nothing on the box is stopped, and the box can be
added again later.

- If the panel still lists machines or apps on that box, it refuses and offers to forget them. They keep running on the box;
  the panel stops showing them. For apps, forgetting also deletes what the panel kept of them: their settings, revisions and
  secrets. Their folders and volumes stay on that computer.
- While an app of that box is being deployed or changed, or one of its machines is being backed up, restored or moved, the box
  is not removed. Wait for it to finish, or cancel it.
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
- **Machines and apps keep running.** Updating a box does not stop its machines or containers, or restart libvirt, QEMU or its
  network. Docker is restarted only when neod changed its settings.
- **It waits for an app, for a machine's backup, restore or move, and for a scan of the box's disks.** While an app of that box
  is being deployed or changed, one of its machines is being backed up, restored or moved, or the Disk app scans the box, the
  box's release is not switched. After half an hour Home says
  so; cancel that job to update at once. Updating the first box does not wait: what runs on the second box goes on, and is
  followed again afterwards.
- **A first box installed by hand** has no signed build to send: `install.sh` keeps none, also when you run it from a signed
  release. The first update in Settings > Updates keeps one. That needs a release newer than the installed one; until then
  the panel says on the box's card that it has nothing to send.
- **Once, after this update:** terminal access that was set up for a machine of the second box while it was on that box's NAT
  network: remove it on the machine's page and set it up again.

## Docker on the second box

The second box gets Docker the same way the first one has it: with the setup command when you add it, and, for a box you added
before, with the update that brings this release. neod installs it in no other way; a run of `install.sh` by hand on the second
box installs it too, unless you add `--no-docker`. While Docker should be there and does not answer, the box's card says "Docker
on box-2 is not answering yet." (with your box's name). A box without Docker by choice says nothing.

- **Machines keep running.** The firewall rules go in before the Docker package, so a machine on the bridge `br0` keeps its
  network. The update takes a few minutes longer than usual, and the box needs to reach `download.docker.com`. If Docker cannot
  be installed, the update fails, the box goes back to its old release and the card shows why. What was already done stays: the
  agent's account remains in the group `docker`, and a Docker you had keeps neod's firewall rules.
- **If a machine on the second box has lost its network**, run `sudo iptables -P FORWARD ACCEPT` on that box. Docker sets this
  policy to drop, and it stays so when Docker is stopped. Do not run `neo-docker-firewall.sh remove` while the policy is `DROP`:
  its rules are what lets the machines through, so removing them cuts the machines off. Stopping the unit
  `neo-docker-firewall` changes no rule. If Docker has to go, then run `sudo systemctl disable --now docker.service docker.socket`,
  change the line `NEO_DOCKER=1` in `/etc/neo/neo.env` to `NEO_DOCKER=0` (add the line if there is none; otherwise the next update
  starts Docker again) and reboot the box.
- **What this means for safety.** The agent's account on the second box is in the group `docker`, which is the same as root on
  that computer. **Whoever controls the first box can get root on the second.** The first box also reads the second one's whole
  system log (Settings > Logs & audit).
- **Log and restarts.** The first box can read the whole system log of the second one, and restart it, switch it off or restart
  neod's services on it. The second box takes out of its log what looks like a password or a key before it sends anything, and it
  decides itself whether a restart is possible right now. The second box can ask the first one for nothing.
- **Address ranges.** A box you add now gets the Docker address ranges of the first box. A box added earlier gets the defaults.
  If one of them is already in use on your network, or you changed them on the first box, put `NEO_DOCKER_POOL`,
  `NEO_DOCKER_PROXY_SUBNET` and `NEO_DOCKER_LAN_SUBNET` into `/etc/neo/neo.env` on the second box before you update.
- **A second box without Docker.** Put `NEO_DOCKER=0` into `/etc/neo/neo.env` on the second box before the update (for a new
  box, add `--no-docker` to the end of the setup command). This works after a failed try too: the next run takes the agent's
  account out of the group `docker` again. If `neo.env` already has a line `NEO_DOCKER=1` (the try got as far as installing
  Docker), change that line to `NEO_DOCKER=0` instead of adding a second one: the first line counts. If you remove Docker from
  the box, `docker-ce-cli` included, the next update records `NEO_DOCKER=0` as well; while the `docker` command is still there,
  set `NEO_DOCKER=0` yourself. Delete that line if a later update should install Docker again.
- **Docker you installed yourself** is used as it is when it is 28.0 or newer with Compose 2.33 or newer; older versions
  (Debian's `docker.io` among them) make the update fail. neod adds log rotation and address ranges to
  `/etc/docker/daemon.json` where they are missing and then restarts Docker: without `live-restore` your containers stop, and
  only those with the restart policy `always` or `unless-stopped` come back by themselves. Its firewall also keeps your
  containers off your LAN and tailnet (DNS stays open), even when `daemon.json` did not change.
- **What Compose can open** there is limited as on the first box ([stack-files.md](stack-files.md#what-compose-can-open)). Home
  on the first box does not say when the second one cannot do it: the deploy log and `verify.sh` on that box do.
- **Removing neod** from the second box keeps Docker, its containers and volumes, and what is in `/srv/stacks`.

### Using it from the first box

The Assistant (and Claude Code over MCP) lists the containers, images, volumes and networks of both boxes and says which box each
one is on. It can read a container's log, start, stop and restart a container, run a command in one, pull and prune images and
delete volumes on the second box. To change something or run something there, it has to name the box, also when only that box has
the name, and the approval you are asked for shows the box. A shell in a container of the second box opens from the Terminal
app, also while the box's own terminal is switched off. It needs the access level of the host's terminal.

In the Docker app the **Containers**, **Images**, **Volumes** and **Networks** pages show both boxes: each row says which box
it is on, and a filter above the list shows one box alone. Logs, shells, start, stop and removing work from there as on the
first box. These stay with the first box: looking into a volume, creating volumes and networks, removing a network and the
check for newer images on the Images page. **Stacks** shows the apps of both boxes the same way, with the box beside each
name. The pages show the second box only where the network you are on may open Settings.

Logs and shells that are open on the second box take memory there for as long as they are open, so at most 8 of them can be open
at once, logs and shells together. The next one is refused: close a log view or a terminal shell and try again. A log stays open
for a few seconds after its view is closed.

While the second box is away, its last lists are still shown, marked as away with the time each was seen, and nothing on it can
be changed. A second box that hangs holds each of the first box's lists up once, for a few seconds, and not again until it
answers.

A command in a container of the second box can run for at most 120 seconds. To pull a private image there, the registry login you
entered on the first box is sent to the second box for that one pull and is not kept there (the pull removes it; if the pull's
process is killed, it goes at the next hourly clean-up once it is six hours old, or before the next pull). Whoever controls the second box could
still keep it, so **use a read-only registry token** for the registries you pull from there.

### Apps on the second box

An app (a stack whose compose file is written in the panel) can be made on the second box and deployed there. It may use images
from a registry, Docker volumes, folders below its own folder, one direct port on the second box's address, and the same
root-level settings as on the first box (privileged, devices, the host's network, the Docker socket), with the same question
before the deploy. **So whoever controls the first box can get root on the second.** Its name must be free on both
boxes: a compose project or a stack folder of that name on the first one is refused.

**Making one.** With a second box, **New stack** asks **Where should it run?** after the source. Each box shows the memory
it has not given to machines and the room for machines' disks, and the one with the most free memory is marked
**Suggested**. What the stack needs is read from the file: the memory limits (512 MB is assumed for a service without one)
and the sizes of the images that are already there. A box that is offline cannot be picked; one that does not take the file
(a folder of the host in it, say) or is too small for its limits says why. If the picked box is removed, goes offline, or
can no longer be read from your network while you are still in the wizard, the stack is not made anywhere else: Review says
so and waits.

**Reaching it.** An app of the second box has no web address yet. It is reached on its **direct port**: one port opened on
the second box's LAN address, never on every address. **Publishing** in the wizard offers it with the port the compose file
publishes, switched on; the port can be changed, and the switch turned off. It starts switched off for a port the file
keeps to one address (`127.0.0.1:8090:80`) or only exposes, and for a database's port (5432 and the like), which is also
not the one proposed while the file publishes another. neod's own ports (8080 and the like) are free on the second box,
which is asked what listens there before anything starts.

**Its page** carries the box and **Not backed up**. It has no Files or Storage tab. **Publishing** holds the direct port:
a port turned on or changed there opens with the next deploy, which the tab offers (**Redeploy**). **Settings** lists what is not there yet, each with the reason. While the box is away the app is shown the way it was:
nothing can be started, stopped or deleted, the compose file and the environment can still be edited and saved, and
**Backups** and Home do not count it as running. The **Backups** app lists the apps of the second box under **Not covered
yet**.

The deploy is planned on the first box and runs on the second as a unit of its own: a lost connection or a restart of the panel
does not stop it. While the second box is away the deploy shows "Waiting for box-2"; a deploy that was cut off on the second box
(a power loss, say) says at which step, and is done again only when you ask. The stack's settings and secrets are kept on the
first box; the second box holds the compose file, the variables as files that only neod reads, and the data.

You can do with it what you do with an app of the first box:

- **Start, stop, restart, down and up.** Each runs on the second box like a deploy does.
- **Update.** A deploy pulls the newest images first. The check for newer images also asks about the apps of the second box.
  Each box is judged by its own images alone, so an app of one never shows an update because of what the other holds. The
  panel does not show the result for apps of the second box yet.
- **Roll back** to an earlier revision. For an inline app the files in its folder go back too, when the second box still has its
  copy of them; when it does not, only the compose file and the settings go back, and the result says so. Which files would
  change cannot be listed for an app on the second box. The Assistant therefore restores files only after asking you.
- **Delete.** The second box takes the app down and removes what neod made there for this app. It checks a marker file in
  the app's own folder first, and refuses when that is missing while something is there, or names another app. The panel
  forgets the app and its secrets only after the second box said it is done, so a delete that was cut off is started again.
  It cannot be started while the second box is away. (An app left over from a computer that was removed can be deleted:
  only what the panel kept of it goes.)
  - With **Remove volumes** ticked, only the volumes this app made itself are removed. neod counts a named volume as
    the app's only when it saw a deploy or **up** of this app make it. So these stay: one kept from an earlier app of the
    same name or made without Compose (before the app, after a failed deploy or while one ran), one made again since,
    one of a deploy that was cut off before a container had it, one another container or app there uses, an external
    one and one the compose file no longer names. The job says which and why. If neod cannot read its own copy of the
    compose file, the named volumes that file should list stay too.
  - An unnamed volume is the app's only when it was not there before a deploy or **up** and a container of the app had
    it right after. One the app takes by its name or from another container (`volumes_from`) was there before, so it
    stays. So does one of a deploy that was cut off before neod could write it down. neod does not list these.
  - With **Remove folder** ticked the app's folder goes. A container that runs as root can leave folders in it that neod
    may not remove. The job says so: delete again without the folder, or remove the folder on that computer with `sudo`
    first. The containers, and the volumes you asked for, are removed by then.
- **Logs** of the app can be read and downloaded as for any other.

The Assistant and Claude Code over MCP do the same, and can make an app on the second box. To change or run one there they name
the box, and the approval you are asked for shows it.

An action that was cut off on the second box (a power loss, say) says at which step, and is done again only when you ask. While an
app is being deployed or changed, its containers cannot be started, stopped or removed by other means (by the Assistant's
container tools, say), its volumes stay, and no image is removed or pruned on the second box while a deploy or an up runs. This
ends with the job, however it ends.

**Once you have an app on the second box, do not go back to an older neod on the first one** (one from before apps on the second
box). It does not know where such an app lives: it shows it as an app of the first box, and a deploy there starts it on the first
box.

**Apps on the second box are not backed up yet.** Their settings are kept on the first box; the data in their volumes is not.

Not yet possible there: pause and resume; apps from git or a folder; building images; files, shares and the home folder; web
addresses, sleep, hooks, LAN access and automatic updates; backups; a seccomp profile read from a file.

## One image library for both boxes

Each box keeps its images on its own disk; the panel shows them as one library. With a second box, every row says which box the
image is on (also under **Disk images**; [Images and ready systems](images-and-ready-systems.md)), and **Add image** asks which box it goes to (an upload or a download from a web address; a download from your home
network still needs the tick "Allow a LAN address"). The NAS shares belong to the first box. A box that is offline, or on
another release, shows no images until it is back. A box whose library cannot be read is named above the list; the images
of the other boxes stay.

A machine can be made on either box from any image of the library:

- When the machine's box does not have the installer, the create job copies it there first, one step for each file, reads it
  back and compares the SHA-256, and only then makes the machine. The copy stays in that box's library.
- When that box already has a file of the same name, the job compares the two and goes on only when they are the same.
- A disk image to import is read from the box that has it; nothing extra is kept.
- What can be said before the job starts is said there: the image is not there, the other box is away, or the box has too
  little room. The copy is asked of the box's image storage, the machine's disk of its disk storage.
- An image that is not whole is not used and not copied: while it is being copied, uploaded or downloaded, the row says "being
  copied" and it cannot be put into a CD drive, made a machine from, or deleted. This holds for the Windows driver image too.
  A copy that broke off is removed; if the box was away and could not remove it, the row says "copy did not finish" and can
  only be deleted. The same goes for an upload or a download to this server that broke off before it could remove its file, a
  power cut for one.
- While a job reads an image, it cannot be deleted.

The Assistant and Claude Code over MCP list the images of every box (`iso_list`), and `machine_create` takes `box` (where the
machine is made) and `imageBox` (where the image lies). Neither has the tick for a home network address.

## Backing up and restoring machines of the second box

A machine on the second box is backed up like one on the first: **Backups** lists it, the schedule and the retention are the same,
and a backup goes to the same repository or share.

**Into the repository** its disks are read where they lie on the second box and sent to the first box, which puts them into the
repository. No copy of a disk is made on either box. The repository's password stays on the first box; the second box never
gets it. Which machines are copied first instead is the same list as on the first box
([Backups of virtual machines](vm-backups.md#when-neod-copies-the-disks-first-instead)); the run's history says so.

For a running machine a small service of its own on the second box makes the working layer, watches the free room there, and
merges the layer back. It does not live in the connection: the first box tells it every 15 seconds that it is still reading.

| What happens | What the second box does | What you see |
|---|---|---|
| The backup is read to the end | Merges when the first box asks | The backup |
| You cancel it, or the share fails | Merges at once | No backup |
| The connection is gone for 5 minutes, or the first box is off that long | Merges by itself | No backup: "The connection to <box> was gone for more than 5 minutes, ..." |
| The first box cannot reach it to ask for the merge | Merges by itself after 5 minutes without word | No backup: "neod could not reach <box> to merge the machine's disks; ..." |
| Its disk gets too full | Stops the backup and merges | No backup, with how much room was left |
| It is restarted or switched off | Merges on its way down, before libvirt stops. The restart waits for that, at most 15 minutes; what is not merged by then, neod merges afterwards | No backup |
| It loses power | Nothing. neod on the first box merges when the box is connected again | No backup |
| The backup takes more than 48 hours | Merges | No backup |

A layer is never deleted before libvirt has switched the machine back to its disks. A backup is kept only when the second box
says that it merged every disk and did so because the first box asked: else the disk may have changed while it was read, and
the next backup starts from the beginning.

While a layer that was left behind is there, new backups, exports, moves and restores of that machine are refused until it is
merged, as on the first box ([If something goes wrong](vm-backups.md#if-something-goes-wrong)). A machine that is shut down
when the second box is restarted may stay on its layer too, since the merge would have to start it. neod merges such a layer
when the box is connected, and Home says when it cannot, with the box's name; a command you have to type is typed in that box's Terminal. If
the second box lost power and the first box is off, the machine runs on its layer until the first box is back, and nothing
watches the room meanwhile.

- **Room.** A backup that reads a running machine in place needs room for the working layers only, in the machine storage of the
  second box: twice 5 % of the machine's disks (at least 2 GiB), and 1 GiB more. The first box needs only about 0.3 GiB.
  A backup that copies first (into a folder or share, or one of the machines that are copied) needs room for a temporary copy
  of a running machine's disk on the second box; into the repository also room on the first box for the staged copy; to a
  folder or share room at the destination. If a place does not fit, the backup is refused and says how much room it needs and
  how much is free; it is never saved unencrypted instead.
- **While a disk is cloned there.** libvirt lets no working layer be made in the second box's machine storage while a disk is
  being cloned in it. The backup says "Waiting for <box>: ..." and tries again for up to 10 minutes, then fails.
- **The box is off.** A scheduled backup of a machine on a box that does not answer counts as missed, not failed: it leaves no
  failed entry and is not tried again every half minute. When the box is back the backup runs, if that is within the day it was
  due; a backup that is a day late is left for the next planned time. A backup you start by hand is refused with the reason.
  The same goes while the box runs another release than the first one. A backup that was cut off is not continued: the next one
  reads the disks from the beginning.
- **A damaged disk.** A disk file of no bytes (a crash truncated it) is not saved as an empty disk: the backup fails and says which disk
  looks damaged. The same goes for a UEFI variable store that names a backing file: it is not copied or restored, because libvirt
  would follow the name.
- **A connection that breaks while a disk is copied first.** The backup fails and the temporary copy is removed as soon as the
  box answers again; if it does not, the panel removes it when the box is back, by its name (it carries the number of the backup
  job), even if another machine of that box cannot be read just then. The working folder a killed backup leaves on the first box
  is removed after an hour.
- **A full disk on the second box.** A layer that was left behind is merged by a new service on that box, which needs a little
  free room to start: on a completely full disk, free some first.
- **Mostly empty disks.** A disk is stored on the first box as a sparse file: its empty parts take no room there. Restoring writes
  the whole disk on the box (libvirt's upload does not keep holes), and the room check counts the whole disk, so it is exact.
- **Restore asks which box.** A new machine is made on the box you choose; it starts as the box of the machine in the backup. The
  choice only shows where Settings may be used and a second box has been added. A machine is only ever replaced on the box it is
  on. A backup of a machine that the other box cannot run (another processor architecture, a network bridge that box does not
  have) is refused before anything is copied.
- **A restore that loses its connection.** The restore does not guess from what it was told last: when the box did not
  answer, it asks the box what is there (which machine is defined, which firmware state is kept) and waits a while for a box
  that is away. The old firmware state (UEFI variables, TPM) stays on the box, in libvirt's own folders, until the restore is
  settled, and a restore that fails or is stopped puts the old machine back as it was. If the box does not come back in time,
  the restore stops and says so; the old machine is still there, and if its firmware state could not be put back yet the
  message says not to start it until neo has done that. The panel writes down which firmware state it is moving, and a
  fingerprint of the files before and after, before it touches the box. If the panel is restarted in the middle, or the box
  is away when the restore wants to put things right, the panel's next check (at the start, every hour, and when the box is
  back) looks at what the box says: a machine that stands on the restored disks gets the state of the backup, a machine on
  its old disks gets its old state back, but only while the machine's firmware files are still exactly what the restore left.
  A machine that has run since (started by you, or by the box after a reboot) keeps the state it ran with: neo changes
  nothing, keeps every copy and says so on Home. The Home item stays until you decide: **Leave it as it is** keeps the
  machine's state and clears away what the restore staged and kept (a copy stays, see *Older UEFI and TPM files are kept*);
  **Put the old state back** (only for a machine that is back on its old disks, and only while it is shut down) gives it the
  state it had before the restore, and what it wrote to its UEFI and TPM state since is replaced (a copy stays). Each asks you to type the
  machine's name, and restoring the machine again ends it too. If neo gets an error from the box each time it tries to finish
  a restore, it asks the same way on its second try, instead of trying for ever. A box that loses power, or a helper that is
  restarted, in the middle of moving the firmware files leaves nothing half done for good: the same step, run again by the
  restore or by the check, picks up where it stopped. The state from before a restore is also kept as long as the old disks
  it belongs to are there (an interrupted restore lists them on Home); it goes when they do. A new restore of the same
  machine first finishes an earlier one that did not end, or is refused at once (before anything is copied) while that needs
  the box or a stopped machine. A machine restored as a new machine has no old state, so nothing is kept for it. All of this
  holds for machines on this server as well: a restore over a machine keeps its old firmware state until the restore is
  settled, on either box.
- **An old disk that stays.** Restoring over a machine deletes its old disks afterwards. If another machine still stands on one
  (a copy made from it), it stays: Home says so and the machine's page in Backups lists it with **Remove it** (which asks once
  more). It is removed by itself as soon as nothing uses it, and never while something does. The panel writes down the old disks
  before the restore switches to the new ones: if the panel is restarted or the restore is stopped in the middle, the old disks
  are found again and listed the same way; those of an interrupted restore are never removed by themselves, you decide.
- **Export.** Exporting a disk of a machine on the second box works the same way: the disk is copied there and sent to the first box.

## Moving a machine to the other box

A machine moves with its disks, its UEFI variables and TPM state, its UUID and its MAC addresses, so the guest sees the same computer
and keeps its address from the router. Its schedules, backup history, notes and terminal access stay with it: they follow the
machine's UUID and name, not the box. In the panel a machine's menu (in the list and on its page) has **Move to <box>**; see
"Moving and going back in the panel" below. The calls are `machines.moveCheck`, `machines.move`,
`machines.moveBack` and `machines.originalDelete` (the last two ask for the password), and `machines.originals` lists what is kept.

The Assistant and Claude Code over MCP can look whether a machine can move (`machine_move_check`) and, with full rights only (a
chat on Auto, or a token with the Always ceiling), move it (`machine_move`, the same checks as **Move**; see
`docs/assistant-runbook.md`). The Assistant moves at once when you have typed the machine's name in the chat, and shows you a
card first when you have not; a token is not asked again. The machine shuts down while it moves. Going back and deleting the
original stay in the panel. So a tool moves a machine back to the box it came from only once the original there has been
deleted.

### Moving and going back in the panel

All of this is there only with a second box.

- **Move to <box>** opens a dialog that first shows every check, each passed, refused (with what to change) or a note, and the
  choice to back the machine up first. **Move** is off while a check is refused. How long the copy takes is only said once neod has
  measured the speed between the two boxes, and it is the copy alone: shutting down, the backup and the start come on top.
- **While it runs** the dialog shows the job's steps and its progress, with **Cancel move** until the switch over. Closing the
  dialog changes nothing; the list and the machine's page say that the move runs and have **Show progress**. Cancelled while the
  machine is still shutting down, neod waits until it is off and starts it again; a machine that does not shut down keeps running.
- **When neod restarts in the middle**, the dialog says where the machine is. neod does not start it by itself after that: a
  machine that ran and is off is said so, with **Start**.
- **The result** says where the machine is, its address and whether a backup was taken. When it did not start on the other box it
  says so and offers **Try starting again** and **Go back**.
- **The kept original** is a locked row on its box in the list and the sidebar (under the status filter All), with **Go back…** and
  **Delete the original…**; the moved machine's page has both too. Both say what is lost and ask for the password. They are off,
  with the reason, while a box is away or on another release.
- **Before a moved machine is deleted or restored over** the dialog says when the copy holds the only TPM state or UEFI
  variables left (the original on the first box no longer has what was moved). The button waits while neod looks. When neod
  cannot look, the dialog says so, and typing the machine's name stands for your own look. A delete takes that state with it.
  A restore replaces it and keeps a copy (see *Older UEFI and TPM files are kept*). A restore that leaves the UEFI and TPM
  state alone says nothing about it.
- **A move that neod cannot finish by itself** is shown on Home and in the Machines app with what neod says about it and
  **Settle this move…**. neod also tries again every five minutes and when a box comes back.
- **Settle this move** shows what neod sees on each box and what settling would do, and deletes no disk. It closes the move
  (the machine is on the other box, the original stays kept), forgets it (the machine is where it is), or defines the original
  again from what was kept. A machine that both boxes define gets one button per box: the other one is shut down the normal way
  first if it runs, and only its definition is removed. It asks for the password, and it refuses when what neod sees is no longer
  what you read.
- **Forget the move.** When the copy of a finished move was deleted, you can have the original defined again, or, for a machine
  you deleted on purpose, forget the move. That deletes no file, but drops the saved definition: **Go back** is over, and neod
  cannot bring the machine back. When the first box is also gone for good, forgetting is all that is offered.
- **A settle that is cut off** (a step fails, a box drops out, neod restarts) keeps to what you chose. neod writes the choice
  down before the first step it cannot take back. At its next look it finishes exactly that once the box you chose is the only
  one that has the machine; in any other state it does nothing by itself, and Home asks again.
- **A box that does not answer** is not guessed about. When it is offline you can say it is gone for good: neod then decides from
  the other box alone, after telling what you risk if the box was only cut off (the machine may still run there; if it comes back,
  the machine is on both boxes, neod starts neither, and Home asks which one to keep). For a move that was finished, Home offers
  this once the box has been away for a day. Removing the box is refused while a move or a kept original names it, so settle
  first. A move that is not finished refuses a restore over the machine, never a restore under another name.
- **A move neod ends by itself.** When clearing the other box failed for a moment, neod puts the original back and keeps the
  move open. When you start the machine before that box is well again, its UEFI and TPM files differ from the ones that were
  moved. The owner of neod decided (23 December 2026) that neod then ends the move without asking and deletes the leftover
  copy of the disks on the other box, but only when it is certain: the files were the moved ones when neod put the original
  back, the machine really runs there now, both boxes answer, and the other box has nothing but copies (no definition of it,
  no UEFI or TPM file written there, no disk written since it was checked). The original is never touched. neod keeps the copied UEFI
  and TPM files: the ones on the first box differ, and a start that wrote them and a start that made new, empty ones look the
  same. The next move or restore of the machine to that box keeps a copy of them aside before it replaces them; deleting the
  machine there removes them. In every other case the move stays a question for you, and nothing is deleted. "Settle this
  move" leaves the copied disks there as files: remove them before you move the machine to that box again (the check names
  them). A machine that is paused, crashed, suspended or on its way off does not count as running (an error of its disk pauses
  it, and the other box may then have the only good copy): neod deletes nothing, and Home says that it waits until the machine
  runs again. Once neod has seen it in such a state, switching it off is not enough: only a machine that runs ends the move.
  (neod looks every five minutes. A machine that was paused and switched off between two looks was not seen, and when its UEFI
  and TPM files never changed, neod ends its move as every move that is taken back, and removes the copy.)

**Before anything stops** the panel checks, and refuses with what to change: both boxes online and on one release; the machine
running or stopped (not paused, no saved state, no snapshots); every disk in the machine storage and none on a base image, no
device passed through (PCI, USB, shared folder, raw disk); the processor (a machine that uses the processor of its box as it is
needs the same maker on the other box, a missing feature is told as a warning with its name, a fixed model that the other box
cannot give is refused); the same LAN bridge and the same default gateway on both boxes (a machine on the NAT network is
refused); UEFI and TPM available on the other box, and the machine's own UEFI variables and TPM state where neod reaches them (see
*A machine whose UEFI file has another name*); room for the disks and 10 GB more in the other box's storage; memory for the
machine's maximum and 2 GB more; the name, the UUID and the disk names free there; and, when you ask for a backup first, that
the backup can be made. The estimate uses the speed measured at the last move between the two boxes; before the first move it
says that it does not know.

**The move** shuts a running machine down the normal way (3 minutes; it is never forced off, and when it does not shut down it keeps
running and the move ends), makes the backup when you asked for one (it must be of this shutdown state: a machine started during the
backup ends the move; a failed backup ends the move and starts the machine again), copies every disk and reads it back on the other
box to compare it byte for byte with what was sent, copies the UEFI and TPM state, then takes the machine out of libvirt on the first
box, defines it on the other with the same UUID and MAC, and starts it when it ran before. A missing address after two minutes is a
note, not a failure.

**The original is kept.** Its disks stay where they were, and so do its UEFI variables and TPM state: they cannot be taken back
once the other box has used them, so the first box keeps them until you delete the original. The kept original holds the name and the
UUID on the first box: nothing there can be created under them, nothing sweeps its disks, a backup or a restore never removes them,
and the Disk app lists them as owned by the original. It takes room: delete it when you are sure.

- **Go back** shuts the machine down on the other box, deletes it there with its disks (what was written since the move is
  lost) and defines the original again; it runs again if it ran when you went back. It refuses, and deletes nothing, when a
  disk of the original is gone, and when the copy has UEFI variables or TPM state and the first box's own files are not
  exactly the ones that were moved (the copy keeps running, and the message says which file is missing, empty or different).
  To have the machine back there with the copy's files, delete the original and then move the machine. After a choice in
  "Settle this move" that keeps the machine on the other box, what the first box holds then counts as the original's: going
  back works also where those files differ, and the dialog says when the first box may not have the copy's. It is still
  refused when a file that was moved is missing or empty on the first box. The files are compared exactly also when somebody
  defined the original again by hand beside the copy; when it ran there, going back is refused. The dialog looks before its
  button works, and says at once when going back would be refused. The copy's UEFI and TPM files are kept aside before the
  machine is shut down, and once more when it is off. When that is not possible, nothing is deleted: at the first copy the
  machine keeps running, at the second one it stays on the other box, switched off, and the message says so. The end of the
  dialog says where the files are.
- **Going back is done at once or not at all.** When a box does not answer in the middle (neod waits up to a minute), neod does not
  do the rest later by itself: it shuts nothing down, starts nothing and deletes nothing when the box is back. Home says "X did not
  go back" and what neod sees now: where the machine is, whether it runs, whether it was used since you asked and whether it is
  newer than the original (or that neod cannot tell, for example when a snapshot makes the machine write into a further disk file).
  Choose **Go back** again in Machines, or, while the copy is still there, keep it with **Settle this move**, "Keep it on (box)".
  That also works while the box is away, and does not call it gone for good. Once neod has begun to delete the copy, or did not find
  it any more, "Keep it" is not offered: the machine may be on neither box. Home says so until a box has it again, also while a box is
  away and after a restart. **Go back** brings the original back when both boxes answer and all of the original's disks are still
  there. It also deletes what is left of the copy's disks: Home and the dialog name them and say when they were written since the move, and "Settle this move" keeps them. The same
  notice comes when you deleted the moved machine yourself and its original is still kept. After a restart of neod in the middle, neod
  goes on only when both boxes answer, the copy is off, and its disks are as they were when neod had shut it down; otherwise it
  asks in the same way. When it goes on, the original stays switched off: Home says so when it ran before the move, and where the UEFI and
  TPM files of the copy are; otherwise the panel's log says it (`journalctl -u neo` on the first box). When going back is refused
  after a restart, Home says why.
- **Delete the original** removes its disks. It never removes a disk that a machine uses. The machine can move back to that box later.
  neod does not finish it later by itself: when the box does not answer in the middle, or neod was restarted and finds no copy on the
  other box any more, neod deletes nothing more and Home asks. Some of the disks may be deleted by then; the original cannot come back
  after that, and Home says so when the machine is on neither box.

**Until the move is over** (or taken back) the machine on the other box does not start from neod and gets no autostart, from the
Machines app, the assistant or an API token: its UEFI and TPM state may be half written. If it was started some other way, its own state
counts from then on: neod closes the move, the machine stays there and the original is kept.

**When something goes wrong** the machine is defined on exactly one box, always. A failure before the original is taken out of
libvirt removes the partial copy and starts the machine again. A failure after it undoes the move in reverse: the copy is deleted
and the original is defined again. A failure when the machine is already on the other box leaves both copies and says so (the move
is done, the original is kept). When a box is away, nothing is started on either box until both answer. The panel decides by what
the two boxes say (which machine is defined, which disk is stored), never by what it was told last, and after a restart or a power
cut it carries every unfinished move to its end, or takes it back, by the same facts. (Going back and deleting the original are your
orders, and are not done later: see above.) A copy is deleted only while it is off and not used since neod looked, also when the box
was away for a moment in between; one that is started at the last moment is not forced off, the deletion is refused. Home lists a move it cannot end by itself,
such as a machine defined on both boxes, which neod leaves alone until you settle it.

**The last copy of the UEFI and TPM files is never deleted.** A move only copies them, so the first box normally still has them.
The move notes the checksum of each file it copied. Once the original has left the first box, its files there must be exactly the ones
that were copied: none missing, empty, different or added. When they are not, and the other box has UEFI or TPM state, neither taking
the move back nor going back deletes anything there: the move says what differs and stays. That holds also when somebody defined the
original on the first box again by hand: a start that changed the files and a start that made new, empty ones look the same afterwards.
Only an original that never left its box (the move ended before that) may have changed them itself, so there it is enough that the
files are there and not empty.

When no machine is defined on the other box at that moment, the original is defined on the first box again, switched off and without
autostart. Put the files back (the UEFI variables are `/var/lib/libvirt/qemu/nvram/<name>_VARS.qcow2`, the TPM state is the folder
`/var/lib/libvirt/swtpm/<uuid>/tpm2/`) and it is tried again, but **only when the message says so**. Never copy older UEFI or TPM
files over newer ones. neod writes down what it finds on the first box before a start can hide it, and the message follows that:

- the files were the ones that were moved when neod put the original back, and differ now: a start changed them. The original is the
  current machine and nothing needs to be done. Once it runs and neod is certain, neod ends the move itself (see above); until then
  what was copied stays on the other box.
- a file was missing or empty there at any look: what a start made there is new and empty. The state that was moved is on the other box
  and may be the only copy. Do not delete it there, and keep the recovery key of encrypted disks ready.
- neod cannot tell which of the two it was: the message says that, copy nothing over the files and delete nothing on the other box.

While both boxes define the machine, neod deletes neither and advises no copying. A machine that was moved before its first boot has
no such files and is taken back as usual. For a move made before neod kept that note, a machine that never started on the first box
cannot be told from one that lost its files, and going back is refused for it once the copy has made some. A move that is taken back
also keeps the copy when the copy wrote to its disks since they were checked: it was started some other way, and the move stands. A copy that is off then gets what still waits put in place, unless it has written its own state, and Home says
to check it before you delete the original (and that it is off, when the machine ran before the move).
The same holds when the definition of such a copy was removed by hand: a disk written since it was checked is not deleted. The
original is defined again, switched off, and Home asks; "Settle this move" ends the move and keeps that disk on the other box
as a file.

A first box that answers but cannot read those files (a failing disk; also one on which neod's helper does not answer in time
while the box does) counts as not having them: taking the move back and going back
are refused, and finishing the move and "Settle this move" carry on and keep what waits on the other box. When a move is finished
and neod could not compare the two, Home says so until the original is deleted.

When the other box cannot read its own copy of those files, the first box's files decide. A move whose copy is not defined there, or was
started, is taken back or closed as usual when they are the ones that were moved. "Go back" then deletes nothing and says so. Delete the
machine on the other box in the Machines app (its UEFI and TPM files go with it) and then go back **only when the message says so**:
where the first box's files are damaged or cannot be compared, that would delete the last copy.

**The UEFI and TPM state of the copy** goes through the same helper steps as a restore (stage, commit, settle, revert), and each can
be run again where it was cut off: a commit that was cut off is finished by running it again, or put back by a revert. The move
sends what it expects to find (what the other box held before, the original's state after) with its commit and its revert, so a
copy that has run since keeps what the guest wrote: such a move is not undone, the machine stays on the other box and the original is
kept. The other box may still hold UEFI or TPM files of the machine from an original that was deleted there: the move writes down
their checksums, replaces exactly those files, and puts exactly those back when it is undone. A move does not start when such
files belong to a machine that is defined there, also one that was renamed (libvirt keeps the UEFI file of the old name) or that
names them only in a snapshot or a saved state; a restore as a new machine asks the same. "Settle this move" deletes files that are
still waiting there only when the state is complete or the guest has written its own; otherwise the move stays open and says what to
put right, and a box that is gone for good is not asked. The row of the move owns the files a commit keeps until the helper has settled
them, so a move whose last step could not be reached stays open and is finished (or taken back) by the check every five minutes.

**Files that stay.** What was copied to the other box and is not in place yet may be the only copy of the machine's TPM keys:
a copy that was started some other way can have booted with an empty TPM. So when such a copy has written its own state, but
the first box is gone for good, or cannot show the original's UEFI and TPM files any more, the move is closed and the waiting
files stay on the other box, beside the live ones, with `.neo-new` in their names (in libvirt's NVRAM folder and in the
machine's swtpm folder). The panel's log says so, and so does the answer of "Settle this move". neod does not put them in
place. The next restore or move of that machine to that box keeps a copy of them aside before it removes them (see below).
Deleting the machine on that box yourself takes the TPM part with it, without a copy: libvirt removes the whole TPM folder.
Copy them away first if you may need them.

### Older UEFI and TPM files are kept

Where neod removes or replaces a machine's UEFI variables or TPM state (a move, taking a move back, "Settle this move", going
back, a restore, an update that is put back, clearing away what a failed job left on a box), neod's helper on that box first
keeps a copy. This holds on both boxes. When the copy cannot be made (a full or failing disk), the step stops and nothing is
removed. **Your own "delete this machine" deletes as before**, and so do two other things you ask for yourself: going back to
a snapshot, and a reset of the UEFI variables with a hardware change. What you do on the box by hand (`virsh undefine`, `rm`)
is not covered either.

The copies are in `/var/lib/libvirt/neo-firmware/<uuid of the machine>/`, one folder per step, named by its time (UTC) and
kind: `20261223T140000Z-tpm/`, `20261223T140000Z-nvram/`. The files in it have the names they had. Only root can read them: a
TPM state holds keys. The newest 5 folders of each kind of a machine are always kept; an older one is removed only once it is
90 days old, and only when a newer one is added. The same files kept twice are stored once. The journal of neod's helper on that
box says every time when something was kept and where (`journalctl -u neo-helper`). A move, going back, a restore and a failed
"create" say it in their job's log too. "Settle this move", a move that neod carries on after a restart, and clearing away what
a failed job left say it in the panel's log (`journalctl -u neo` on the first box). For the choice on Home after a restore, and
for an update that is put back, there is only the helper's journal. Removing neod leaves the folder.

**Putting one back by hand**, as root on that box, with the machine shut down. First copy what is there now to a folder of
your own, so that nothing is lost whichever way it goes. Then copy the kept file over the one in libvirt's folder with plain
`cp`, which keeps the owner and mode of the file that is there:

```sh
ls /var/lib/libvirt/neo-firmware/<uuid>/
# UEFI variables
cp /var/lib/libvirt/neo-firmware/<uuid>/<time>-nvram/<name>_VARS.qcow2 /var/lib/libvirt/qemu/nvram/<name>_VARS.qcow2
# TPM state: first move away every file that is in the folder now (you copied them before). One that the kept folder does not
# have, such as tpm2-00.volatilestate, belongs to the newer state and does not fit the kept files.
mv /var/lib/libvirt/swtpm/<uuid>/tpm2/tpm2-00.volatilestate <your own folder>/
# then each file of the kept folder
cp /var/lib/libvirt/neo-firmware/<uuid>/<time>-tpm/tpm2-00.permall /var/lib/libvirt/swtpm/<uuid>/tpm2/tpm2-00.permall
```

A TPM file that was not there gets the owner of the others (`chown --reference=<a file beside it> <file>`), and when the
whole folder is missing, start the machine once and shut it down so that libvirt makes it. A disk encrypted with the TPM
needs the TPM state of the same time, or its recovery key.

When the folder of the TPM state holds something neod keeps no copy of (the state of a TPM 1.2, a file with an unusual name),
going back and taking a move back stop with its name, and nothing is deleted: move it away by hand, then try again.

### A machine whose UEFI file has another name

neod reads, moves and keeps the UEFI variables of a machine in one place, `/var/lib/libvirt/qemu/nvram/<name>_VARS.qcow2`, and the
TPM state in `/var/lib/libvirt/swtpm/<uuid>/tpm2/`. Every machine made by neod has them there. A machine made with `virt-install` or
virt-manager often has raw variables (`<name>_VARS.fd`), and one renamed with `virsh domrename` keeps the file of its old name. **Such
a machine is not moved:** the check says where its variables are. (Without them it would start on the other box with new, empty
ones.) The same goes for a TPM that is not an emulated TPM 2.0 in libvirt's own folder.

To make it one that moves, as root on its box, with the machine shut down and without snapshots:

```sh
cd /var/lib/libvirt/qemu/nvram
virsh dumpxml --inactive <name> > /root/<name>.xml   # to go back to, if it does not start
ls -l <name>_VARS.qcow2                              # must not be there yet; if it is, move it away first
# raw variables
qemu-img convert -f raw -O qcow2 <old file> <name>_VARS.qcow2
# or, for a machine that was renamed: the old file is qcow2 already
cp <old file> <name>_VARS.qcow2
chown --reference=<old file> <name>_VARS.qcow2
chmod --reference=<old file> <name>_VARS.qcow2
virsh edit <name>
```

For a renamed machine only the path in `<nvram …>` changes. For one with raw variables, `<os>` gets the lines neod uses, and
`firmware='efi'` and a `<firmware>` block go, if they are there:

```xml
<loader readonly='yes' type='pflash' format='raw'>/usr/share/OVMF/OVMF_CODE_4M.fd</loader>
<nvram template='/usr/share/OVMF/OVMF_VARS_4M.qcow2' templateFormat='qcow2' format='qcow2'>/var/lib/libvirt/qemu/nvram/<name>_VARS.qcow2</nvram>
```

With Secure Boot the files are `OVMF_CODE_4M.ms.fd` (with `secure='yes'` in `<loader>`) and `OVMF_VARS_4M.ms.qcow2`. Start the machine
and look that it boots as before **before** you move it. The old file stays where it is. These steps have not been
tried on a real machine yet: make a backup first.

**A machine that was moved before neod checked this** started on the other box with new variables; its own are still on the first
box. When neod goes back or takes such a move back, it takes the copy out of libvirt without deleting any UEFI or TPM file, and the
job's log says where they are. Delete the copy's snapshots first, if it has any.

**A move and a restore of one machine never run together.** The check of a move and the restore of that machine (and its check of
the UEFI and TPM state) take the machine's own hold. A restore over a machine whose move is open is refused; a machine whose
restore still waits for its UEFI and TPM state (Home says what it waits for) is not moved until that is settled.

**Empty parts and speed.** A disk that is mostly empty is not sent in full: runs of zeros of 8 MiB or more are left out, the new volume
takes only what the disk holds, and the check afterwards still compares the whole file. The job says how far it is, and at what
speed; the speed is remembered for the estimate of the next move between the two boxes. The room check counts the whole disk, so
it is on the safe side.

**Not covered:** the UEFI and TPM files of an original that is deleted stay in libvirt's own folders of the first box (no
helper operation removes them); a later move of the machine to that box replaces them, and keeps a copy aside. The terminal
of a moved machine opens from the first box at the machine's address on the LAN, as before.

## Checking the hardware

The hardware check looks at the memory, the disk, the processor and, between two boxes, the network of either box. It is the
first thing to do with a new computer and a good thing to repeat when something seems slow. Everything it does on a box runs
as one fixed job with a fixed script: no word of what you click is ever put into a command.

- **Before it starts** the panel says what it will do and write: how much memory it will test, how much it will write to the
  disk, about how many minutes it takes, how many machines are running (they slow the test down and are slowed down by it) and
  which Debian packages it would install first. Nothing is installed until you agree: `memtester`, `fio` (disk speed),
  `sysbench` (processor) and, where the installer could not bring it, `smartmontools` (disk health; the installer installs it
  for the drive health of Disk > Drives, on both boxes). They come from the box's Debian mirrors, once. Debian starts `smartd`
  (a service that watches every drive and mails root) when `smartmontools` is installed; if the check brought the package, it
  switches that service off again. A `smartmontools` that was there before is left as it was.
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

Apart from the colours above, nothing changes while there is one box, or where Settings is not allowed (the boxes are not read
there).

- **Disk > Drives.** The drives stand under a heading per box, with each box's health and writes (`docs/disk.md`, "Drive health").
  The second box's drives are only looked at: no partitions, no buttons. While it is off its cards keep the last values and say
  from when; **Check now** waits until it answers.
- **Disk > Overview and Space.** A switch chooses whose disks are shown, scanned and drawn. The box is scanned every night at
  04:00 like this server, if it is on; it is not woken for it (`docs/disk.md`, "The disks of a second box").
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

## Activity of a second box

The first box reads the Activity numbers of a second box over the connection it already holds, saves their history in its
own database and follows the box's processes as it follows its own (`docs/processes.md`, "A second box"). Nothing new
listens on either computer, and the box saves none of it: it answers when it is asked.

- **What is read.** Use of processor, memory, disks, network and NFS; units, containers and virtual machines with their
  use; temperatures, fans and power; file systems, sensors and failed units; processes. Of a container: its id, name,
  stack, project, service, state and network mode, never its environment, labels or mounts. Power figures need the box's
  own `neo-helper`.
- **How often.** Every 30 seconds, and every 5 seconds while somebody is looking at that box. With the feature
  `activity` off on the first box, nothing is read.
- **What is kept.** As for this server: 1-minute values for 24 hours, 5-minute values for 7 days, 30-minute values for
  30 days, and the process history for 7 days. It is neod's own data (`/var/lib/neo/neo.db`), so it is part of neod's own
  backup. The box's history is in tables of its own and is never mixed with this server's.
- **While a box is away** it is not asked and nothing is saved. The history has a hole there, not zeros and not the last
  values drawn on. A box that has not answered for 90 seconds counts as away too, and the last values it gave are not
  shown as current anywhere. The first answer after that is shown but not saved, because a rate needs two answers.
- **What a box says is not trusted.** Every answer is checked for its form and the length of each name and list before it
  is used, one that does not fit is dropped, and nothing in it becomes a path or a command. A box that is slow or hangs
  delays only its own Activity, and however many processes, machines or scopes it names, the work stays bounded.
- **A box on an older release** that does not know the questions yet is reported as needing the update.
- **A file system that is nearly full** (more than 85 %) is raised as an item on Home, as this server's are. While the
  box is away the item stays and says when the box was last heard from. A mount point is the box's own text: Home names
  it when it is an ordinary path of at most 64 letters, digits and `/ . _ -`, else the item says "A file system". The
  Assistant, MCP and API tokens read the same items and never the mount point: for them it is always "A file system", on
  the box by the name you gave it. No push notification is sent for these items.
- **The list of events** in Activity is about this server only.
- **Removing the box** removes everything the first box saved about it. A long history goes in small pieces over up to a
  few minutes, so that the panel stays responsive; nothing of the box is shown meanwhile. What a restart or an error
  leaves is taken up again at the start and every hour, also with the feature `activity` off.

### In the panel

With one box there is no switch. With two, every tab has a chip per computer above it, with the box's name and colour,
and the chip of a box that is away, being updated or too old says so. The choice is kept from tab to tab while Activity is
open, and the address names it (`/activity?box=<id>`, on Disk use `/activity/use/<id>`), so a reload or a copied link
shows the same computer. A link about this server from Home, the menu bar or an attention item opens this server, also
while Activity is still open with the other computer chosen. An address without a box, opened anew, shows this server, and
so does one that names a box that was removed. The sidebar lists the containers and machines of the chosen box. On the
Overview the tiles stand three by two when all six are there, with one box as with two.

- **A box that answers** is shown like this server, with its history of the last 24 hours under the numbers. It has no
  list of events and no desktop widgets, and Processes has no NAS column or NAS part.
- **A box that is away** is said so at the top, with since when, and **Wake** if it can be woken. There are no live numbers.
  What was saved stays, with a hole from then to now: Overview, Containers, Machines and System show the box's history,
  Hardware its saved temperature, power and graphics charts too, Processes its saved history, Disk use its stored days.
  Charts that need the names of the box's parts (processor threads, disks, NFS) wait until it answers.
- **A box on an older release** says "Update <name> first" and leads to **Settings > Boxes**; a box on a newer one asks
  for this server to be updated (**Settings > Updates**). What was saved stays below. Where an update of the box failed it
  says so; why is what the box's installer said, and is shown only to the panel where Settings is not hidden.

**Home** shows one row per computer once there is a second box: processor, memory, temperature and the fullest disk, or why
there are no numbers. A row opens Activity on that computer. Where Activity is hidden on the network you are on, Home keeps
its one line about the other box.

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
