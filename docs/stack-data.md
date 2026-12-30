# Stack data: on which disk an app keeps its data

With a second disk set up in **Disk** (see "A data disk that goes" in [disk.md](disk.md)), each app can keep its data on it. You choose
the disk when you make the app (App Store, own stack, the Assistant) and can move the data later, in every direction. Without a data
disk nothing of this is shown.

## What counts as the app's data

- the **named volumes** of its compose file that Docker keeps itself;
- the **folders inside the stack's own folder** (`/srv/stacks/<stack>/...`) that a container has.

Everything else stays where it is. **More** in the dialog lists it with the reason:

| Stays | Why |
|---|---|
| a volume that is `external` | it is not only this app's |
| a volume with a driver or options of its own, or on a share | the compose file or the share says where it lies |
| a volume without a name | Docker makes a new one with each container |
| a folder elsewhere (`/srv/data`, your home folder, a NAS share) | you keep it yourself |
| a folder of a git stack, or of a stack in a folder of yours | the repository, or you, keep it |
| a single file (`.env`, a config file), a link, a folder inside another one of the app, a folder the compose file itself reads | neod would tear apart what belongs together |

## Where it lies

On a data disk each volume and folder has a folder of its own: `/srv/disks/<disk>/neod/apps/<stack>/<name>.<number>`. The root helper makes
it (`datadisk.folder`), and only root and the containers that mount it get in. For Docker it is a volume bound to that folder, with a new
name, written into neod's override. **Your compose file is not changed**; Overview > What gets deployed shows the override. Deploy, update,
rollback and a restart of neod keep the place. neod makes this volume itself and looks at it before each deploy and start: one Docker has
lost (after a `docker volume prune --all`) is made again for the same folder, and another one of that name is refused. Data brought back to
the system disk lies in an ordinary Docker volume, also when it was a folder before.

- New data of the app (a volume you add to the file later) goes to the disk chosen for the app.
- Data that is there already is never covered by an empty place: a volume or folder with something in it stays until you move it.
- A file that gives placed data another place (`external`, own options) is refused at the deploy. Move the data back first.
- So is a file that leads to where the data was: a folder or a file inside the moved folder, the whole folder of the app (`.:/app`), an
  environment file in it, the old volume under another name. The app would read, or write into, its old copy there. This stays so after
  you delete the old copy: use a folder of another name.
- Data the file does not name any more stays where it is. The Storage tab shows it with "the compose file does not use it now", it moves
  with the rest, and the app has it back when the file names it again.
- A folder that only a service of a Compose profile uses which is not switched on is not known to neod and is not moved: neod never starts
  that service. One you start by hand on the shell uses the folder in the stack's folder.

## Moving it

**Storage** tab of the stack, or **Move the app's data** in the menu of one of its containers (it always moves the data of the whole app;
under **More** you can pick single volumes and folders).

1. neod counts what is there and checks the room on the target. An app that runs is stopped; you say so in the dialog.
2. It copies in a container without a network that sees the two places only: owners, rights, times, hard links, links as links, extended
   attributes, access lists and holes stay as they are. It never follows a link and refuses device files.
3. It reads both sides again and compares them.
4. It writes the new places into the override, makes the containers anew and starts what ran before. The app has five minutes to be as
   well as it was.

Before the app starts on its new place, neod asks Docker whether every container has exactly the new volume, and whether that volume is
the one the data was copied to. If not, nothing starts there and the app goes back.

**neod deletes no whole copy by itself.** Only a copy that was not compared to the end, before the switch, is removed when a move fails. Any
other copy the app does not use goes on the Storage tab with what is known about it, and you delete it:

- **Old copy**: the app was moved away from it.
- **Unused copy**: whole, but the move went back before the app wrote to it.
- **Second copy**: a move was ended in the middle. neod does not know which of the two is newer.
- **Unfinished copy**: a part of the data at most.

If anything fails until the app starts on its new place, the app goes on from its old place. When the old disk is away by then, it goes on to
the new, whole copy instead. **Once it has started there, neod never puts an older state back**: the app may have written. If it does not
come up, neod stops it and compares the copies again. Only when nothing was written does it go back; else it stays on its new place, the job
says so, and the old copy is still there. After a power cut it goes back only when no container has run on the new place.

When the app has run on its new place and Docker then has another volume by that name, neod cannot tell which data is the newest. It stops
the app and keeps both copies; the job or neod's log names the volume. Remove the app's containers and that volume. neod tries again by
itself, five times a minute apart; after that the move is ended (see below), and you deploy the app.

**Docker can start an app that is off.** A container with `restart: always` that was stopped is started by Docker itself when Docker starts:
after a power cut, a restart of the server or an update of Docker. That also goes for an app you had stopped, or neod for a move. Until the
switch is done only the old place can be written to that way, and neod looks at Docker's start times: when the app ran there in between, the
move is given up and the app keeps its old place, also when the disk of that place is away then. When Docker cannot tell, or the power went
during the switch, neod compares both copies once more. The app is off for that, about as long as the first check took. Are they not the
same, or can they not be compared, it goes back to the old place. Only when the disk of the old place is away by then does the app stay on
the new one without that check: the job, neod's log and the Storage tab then say that the copy left there may be the newer one. neod has no
way back to that one.

With much data this comparison can take hours, and other moves that were cut off wait for it. The Storage tab shows how far it is. **End the
open move** stops it, and the app goes back to its old place; the copy that was made stays on the list. When something else stops the
comparison, neod begins it anew a minute later, three times in all, and goes back to the old place then.

**After a power cut** neod looks at the move when it starts, starts what ran before and waits up to five minutes for it. When the cut came
while Docker was replacing a container of the app, its container may keep a name with 12 characters in front, like `0123456789ab_app-db-1`.
The app runs with its data, and the next deploy that makes the container again gives it its usual name. Should a service stay down, press
Start when neod is done with the move. A service that was paused in between runs again. A move neod cannot finish does not hold the app for ever: after five tries, a minute apart, it is
ended; a try while Docker does not answer does not count. Nothing is deleted. The app keeps the place its containers have, the other copy is
on the Storage tab, which also says where the app ran last when neod knows it, neod's log says that the move was ended, and the app can be
started, stopped, deployed, restored and deleted.

If the disk the app is on goes away meanwhile, the move ends, and the app waits for the disk like any other app. It can be stopped, and
deleted.

A move that another version of neod began, and that this one cannot read, stops only a new move and the deletion of copies. **End the open
move** on the Storage tab deletes nothing: the app keeps the place it uses, and the other one goes on the list.

No app ever runs on a partial copy, and no two containers on two copies. An app that was off stays off, unless Docker starts it by
itself, as it does with `restart: always` at every start of the system; whether it runs from the new place shows at its next start.

A move is refused while another job works on the app, when the app is paused, when another container or app uses the same data, and when
the app was changed while the move waited. It is refused, too, when **something else is mounted in the data** (a NAS share or another disk
below one of the folders): neod names it and copies nothing, so a share never lands on the disk by accident and nothing is left out
unseen. It looks again before it copies and before it switches. An app that was started or changed by hand while neod copied keeps its
old place, because the copy may be behind.

## The old copy

It stays whole, on the Storage tab with its size and date, until you press **Delete the old copy**. neod never deletes it by itself, no
clean-up of neod and no tool of the Assistant takes it, and the list of volumes calls it what it is. A `docker volume prune --all` by
hand on the shell does take an old volume of the system disk: Docker does not know neod's list.

Before it deletes a copy neod asks again whether anything uses it: a container, this app's file or another app's, also with a folder inside
it or around it. It also looks whether the app really has its data in the place it uses now; while it cannot show that (the disk is away, or
Docker has another volume there), the old copy stays. Such a copy, and one with something else mounted in it, is kept and the job names what
has it. A copy on a disk neod does not know any more can only be **taken off the list**; what is on that disk stays there.

## When the disk is away

The app does not start and says which disk it waits for; it starts when the disk is back. Docker makes no empty folder in its place. While
the app runs or waits, the disk cannot be stopped, ejected or forgotten. Forgetting a disk with data of an app that is off names the app
and asks for `--yes`.

The Storage tab says what the app waits for. When there is another whole copy of all its data on a disk that can be reached, **Go on with
it…** lets the app use that one. neod says whether it is the older one. Nothing is deleted: the data on the disk that is away stays on the
list, as what may be newer. **There is no way back from this**: neod cannot switch the app to that data again, also when the disk is back
five minutes later, and does not bring the two together. If the disk may come back, wait for it. The parts of the app can be copies of
different days, when you moved them one by one; the day neod names is the oldest. A folder that still lies in the project folder is not
offered that way, nor is a copy neod does not know to be complete. When such a copy, or one on a disk that is away too, may be newer than
the one offered, neod names it.

If the disk is **broken for good**, the app goes on waiting: neod does not start it empty. The way out is to delete it and restore it:

1. **Look at the old copies** on the Storage tab first. An old copy on the system disk is the data from before the move, and it may be all
   there is besides the backup. neod keeps it while the disk with the newer data is away, whatever you tick.
2. Copy the compose file and the environment. Then **delete the app**, without its volumes. That works without the disk, also when the disk
   died in the middle of a move. When the project folder holds the old copy of a folder, neod does not delete it: rename it afterwards in
   Files, or on the shell, for a new app needs that name.
3. Make the app again **under the same name**, with the system disk or another disk for its data, and deploy it. On the system disk it starts
   from the old volume when that is still there: that one is the app's data again, and no old copy any more. Else it gets a new volume; what
   was kept on the disk stays as it is. Restore its **volumes in place** from its last backup when that is newer. A folder of the app's own
   is restored as a copy, and you put the files into the folder; in place only when the new app has that folder on a data disk.
4. Last, forget the disk (`sudo neo disks forget <disk> --yes`), then take what was on it off the list of volumes.

A disk you set up later may get the same place (`/srv/disks/disk1`). neod tells the two apart by the id of the disk: the data of an app that
was on the old one still counts as away. The app is not started, the last copy on the system disk is not deleted, and nothing new goes to
the new disk before you choose it on the Storage tab.

## Backups

The backup holds the volumes the app uses now, under **Backups** like before. Old copies are not in it: not the volumes, and not the
folders that still lie in the stack's folder, which is backed up without them.

- **In place** goes to where the data lies now, also from a backup made on another disk or on a server without this disk.
- **As a copy** makes an ordinary volume on the system disk, and the job says so.
- The **project folder** from before one of its folders was moved is only restored as a copy: in place its files would not reach the app.
  For the same reason a folder that is an ordinary one again (the app was made anew without the disk) takes its backup as a copy.

## Deleting the app

With "delete its volumes" the folders on the data disk are deleted too, and so are the app's old copies; the dialog names them with their
size. Two kinds stay: a copy something else uses, and every copy of data whose current disk is away. They are listed in **Docker > Volumes**
with the name of the app, to be deleted there. Without "delete its volumes" everything is kept and listed there.

## For developers

Code: `apps/server/src/stacks/data/` (`items.ts` what counts, `placing.ts` the deploy, `override.ts`, `move.ts` and
`jobs/kinds/stack-data-move.ts` the move, `service.ts` the rest), the program that copies in `apps/server/icloud/data_copy.py` (it runs in
the image of the iCloud worker). Tables: `stack_data_place`, `stack_data`, `stack_data_old`. A move writes a note before each step; after
a restart `DataMoves.recover` settles by what the containers have mounted.
