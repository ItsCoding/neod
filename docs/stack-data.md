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

On a data disk each volume and folder has a folder of its own: `/srv/disks/<disk>/neod/apps/<stack>/<name>.<number>`. The root helper
makes it (`datadisk.folder`), and only root and the containers that mount it get in. For Docker it is a volume bound to that folder, with
a new name, written into neod's override. **Your compose file is not changed**; Overview > What gets deployed shows the override. Deploy,
update, rollback and a restart of neod keep the place. Data brought back to the system disk lies in an ordinary Docker volume, also
when it was a folder before.

- New data of the app (a volume you add to the file later) goes to the disk chosen for the app.
- Data that is there already is never covered by an empty place: a volume or folder with something in it stays until you move it.
- A file that gives placed data another place (`external`, own options) is refused at the deploy. Move the data back first.
- So is a file that leads to where the data was: a folder or a file inside the moved folder, the whole folder of the app (`.:/app`), an
  environment file in it, the old volume under another name. The app would read, or write into, its old copy there.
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

If anything fails before the app starts on its new place, or neod or the server stops until then, the app goes on from its old place and
the unfinished copy is removed. **Once it has started there, neod never puts an older state back**: the app may have written. If it does
not come up, neod stops it and compares the copies again. Only when nothing was written does it go back; else it stays on its new place,
the job says so, and the old copy is still there. After a power cut at this point it stays on the new place too.

If one of the disks goes away meanwhile, the move ends the same way, and the app then waits for the disk it is on like any other app.
It can be stopped, and deleted.

No app ever runs on a partial copy, and no two containers on two copies. An app that was off stays off; whether it runs from the new
place shows at its next start. In rare cases (somebody starts a container by hand in the middle of the switch) a copy the app had started
on is left when the app goes back. It is on the Storage tab as an **unused copy** until you delete it.

A move is refused while another job works on the app, when the app is paused, when another container or app uses the same data, and when
the app was changed while the move waited. It is refused, too, when **something else is mounted in the data** (a NAS share or another disk
below one of the folders): neod names it and copies nothing, so a share never lands on the disk by accident and nothing is left out
unseen. It looks again before it copies and before it switches. An app that was started or changed by hand while neod copied keeps its
old place, because the copy may be behind.

## The old copy

It stays whole, on the Storage tab with its size and date, until you press **Delete the old copy**. neod never deletes it by itself, no
clean-up of neod and no tool of the Assistant takes it, and the list of volumes calls it what it is. A `docker volume prune --all` by
hand on the shell does take an old volume of the system disk: Docker does not know neod's list.

Before it deletes a copy neod asks again whether anything uses it: a container, this app's file or another app's, also with a folder
inside it or around it. Such a copy, and one with something else mounted in it, is kept and the job names what has it. A copy on a disk
neod does not know any more can only be **taken off the list**; what is on that disk stays there.

## When the disk is away

The app does not start and says which disk it waits for; it starts when the disk is back. Docker makes no empty folder in its place. While
the app runs or waits, the disk cannot be stopped, ejected or forgotten. Forgetting a disk with data of an app that is off names the app
and asks for `--yes`.

If the disk is **broken for good**, the app goes on waiting: neod does not start it empty. The way out is to delete it and restore it:

1. Copy its compose file and its environment. Then **delete the app**, with its project folder and without its volumes. That works
   without the disk, also when the disk died in the middle of a move.
2. Make the app again **under the same name**, with the system disk or another disk for its data, and deploy it.
3. Restore its **volumes in place** from its last backup: they go into the volumes of the new app. A folder of the app's own is restored
   as a copy, and you put the files into the folder; in place only when the new app has that folder on a data disk.
4. Forget the disk (`sudo neo disks forget <disk> --yes`), then take what was on it off the list of volumes.

## Backups

The backup holds the volumes the app uses now, under **Backups** like before. Old copies are not in it: not the volumes, and not the
folders that still lie in the stack's folder, which is backed up without them.

- **In place** goes to where the data lies now, also from a backup made on another disk or on a server without this disk.
- **As a copy** makes an ordinary volume on the system disk, and the job says so.
- The **project folder** from before one of its folders was moved is only restored as a copy: in place its files would not reach the app.
  For the same reason a folder that is an ordinary one again (the app was made anew without the disk) takes its backup as a copy.

## Deleting the app

With "delete its volumes" the folders on the data disk are deleted too, and so are the app's old copies; the dialog names them with their
size. A copy something else uses, or on a disk that is away, stays and is listed in **Docker > Volumes** with the name of the app, to be
deleted there. Without "delete its volumes" everything is kept and listed there.

## For developers

Code: `apps/server/src/stacks/data/` (`items.ts` what counts, `placing.ts` the deploy, `override.ts`, `move.ts` and
`jobs/kinds/stack-data-move.ts` the move, `service.ts` the rest), the program that copies in `apps/server/icloud/data_copy.py` (it runs in
the image of the iCloud worker). Tables: `stack_data_place`, `stack_data`, `stack_data_old`. A move writes a note before each step; after
a restart `DataMoves.recover` settles by what the containers have mounted.
