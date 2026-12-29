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

## Moving it

**Storage** tab of the stack, or **Move the app's data** in the menu of one of its containers (it always moves the data of the whole app;
under **More** you can pick single volumes and folders).

1. neod counts what is there and checks the room on the target. An app that runs is stopped; you say so in the dialog.
2. It copies in a container without a network that sees the two places only: owners, rights, times, hard links, links as links, extended
   attributes, access lists and holes stay as they are. It never follows a link and refuses device files and foreign mounts.
3. It reads both sides again and compares them.
4. It writes the new places into the override, makes the containers anew and starts what ran before. The app has five minutes to be as
   well as it was.

If anything fails, or neod or the server stops in the middle, the app goes on from its old place and the unfinished copy is removed. If
the app had started on the new copy already, that copy is not removed: the app may have written there. It is on the Storage tab as an
**unused copy** until you delete it. Only
when the disk goes away right after the app had started on it does neod wait for the disk: the new copy may hold the newest data then.
No app ever runs on a partial copy, and no two containers on two copies. An app that was off stays off; whether it runs from the new
place shows at its next start.

A move is refused while another job works on the app, when the app is paused, when another container or app uses the same data, and when
the app was changed while the move waited.

## The old copy

It stays whole, on the Storage tab with its size and date, until you press **Delete the old copy**. neod never deletes it by itself, no
clean-up of neod and no tool of the Assistant takes it, and the list of volumes calls it what it is. A `docker volume prune --all` by
hand on the shell does take an old volume of the system disk: Docker does not know neod's list.

## When the disk is away

The app does not start and says which disk it waits for; it starts when the disk is back. Docker makes no empty folder in its place. While
the app runs or waits, the disk cannot be stopped, ejected or forgotten. Forgetting a disk with data of an app that is off names the app
and asks for `--yes`.

If the disk is **broken for good**, the app goes on waiting: neod does not start it empty. Delete the app (its data stays listed), make it
again under the same name without the disk, and restore its backup in place: its volumes go into the volumes of the new app.

## Backups

The backup holds the volumes the app uses now, under **Backups** like before. The old copy of a volume is not in it. The old copy of a
folder still lies in the stack's folder, which is backed up as a whole, so it is in there until you delete it.

- **In place** goes to where the data lies now, also from a backup made on another disk or on a server without this disk.
- **As a copy** makes an ordinary volume on the system disk, and the job says so.
- The **project folder** from before one of its folders was moved is only restored as a copy: in place its files would not reach the app.
  For the same reason a folder that is an ordinary one again (the app was made anew without the disk) takes its backup as a copy.

## Deleting the app

With "delete its volumes" the folders on the data disk are deleted too. Without it, or when the disk is away, the data is kept and listed
in **Docker > Volumes** with the name of the app, to be deleted there. Old copies of earlier moves stay listed too.

## For developers

Code: `apps/server/src/stacks/data/` (`items.ts` what counts, `placing.ts` the deploy, `override.ts`, `move.ts` and
`jobs/kinds/stack-data-move.ts` the move, `service.ts` the rest), the program that copies in `apps/server/icloud/data_copy.py` (it runs in
the image of the iCloud worker). Tables: `stack_data_place`, `stack_data`, `stack_data_old`. A move writes a note before each step; after
a restart `DataMoves.recover` settles by what the containers have mounted.
