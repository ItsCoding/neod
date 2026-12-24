# Backups: how long one stays, and notes on them

This page is about the clean-up: which backups neod removes by itself and which it never does. For getting neod back after a
total loss see `docs/backups-disaster-recovery.md`, for other servers `docs/backups-other-servers.md`.

## The schedule's rule counts scheduled backups

"7 daily, 4 weekly, 6 monthly" keeps the newest **scheduled** backup of each of the last 7 days, 4 weeks (Monday to Sunday) and
6 months that have one. A day is a day in the server's time zone, for every kind of backup.

A backup you start yourself takes no place in this rule and never causes another backup to be removed. Make one at 18:00
before an upgrade: the one from 02:00 stays.

## A backup you start yourself

It has its own time to stay. You choose it in **Back up now** ("Keep this backup"), and can change it later:

| Choice | How long it stays |
|---|---|
| As long as the oldest scheduled backups (default) | The longest span of the item's rule, as it is when the clean-up runs: with 7 daily, 4 weekly, 6 monthly about 6 months. |
| 7, 30 or 90 days | That long. |
| Until I delete it | Until you delete it. |

A scheduled backup follows the schedule's rule unless you give it one of the same choices. A backup with a time of its own takes
no place in the rule. The row of a backup says how long it stays when the rule does not decide it.

Because the default follows the rule, lowering its numbers can remove older backups you started yourself. The span is the
longest number read as a time: with a weekly schedule and only "7 daily", the scheduled backups reach back 7 weeks, but one you
started goes after 7 days.

Backups are removed by the clean-up that follows a backup of the same item, so one whose time is over goes with the next backup.
Changing a choice removes nothing at that moment; the dialog says when a choice lets a backup go soon. **Delete** removes any
backup, a kept one too. A backup that failed cannot be kept. Of a stack, a folder, another server or neod, what it left in the
repository goes like any other after its time, and you can delete it from its row. What a failed backup of a machine left in the
repository has no row: neod removes it after a later successful backup of that machine. If none comes (the machine was
deleted, or its schedule is off), it stays. After an interrupted backup a snapshot can stay too, and Home says so.
A clean-up works on the share the latest backup went to (the repository's, once backups go there). Plain-folder machine
backups on any other share are not cleaned up, and their rows name no date.

## Backups before an automatic update

A stack gets a copy of what you chose before an automatic update. The newest one stays until a later update replaces it; the
schedule's rule does not touch it.

A machine that cannot have a snapshot gets a full backup before an automatic update. It stays **30 days**, outside the
schedule's rule, also when a later update makes a newer one, and then goes with the next backup of the machine. Copies an older
version of neod made are thinned by the schedule's rule, as before.

On the row you can give either of them a note and its own time, for example "Until I delete it" before you rely on one.

## What a clean-up never removes

- the newest backup of an item, the newest good one and the newest good scheduled one;
- a stack's copy made before an update (a later update replaces it, unless you asked to keep it), and a machine's for 30
  days;
- a snapshot in the repository that neod has no record of (for example one made after the database that was restored);
- anything, while the list of backups cannot be read from the repository or the notes cannot be read from neod's database.

Backups made before this version of neod are never removed earlier than the old rule would have removed them.

## What a stack's backup holds

The volumes of the stack, the bind mounts outside its project folder, the project folder and, where set up, database dumps; each
has its own switch under **What is included**. A volume on the NAS is listed and never copied. A database that has a dump keeps its
volume in the backup as well.

While neod cannot read a stack's compose file (a mistake in a saved draft, say), it does not know what the stack binds. The
switches stay as they are, a run takes the volumes, the project folder and the dumps, and ends failed, naming each switched-on
folder it did not take.

A saved draft that is not deployed ends no switch: a folder the deployed app still binds is taken. Where what was deployed cannot
be read, neod cannot tell whether the app binds a switched-on folder the draft lacks: the switch stays, and a run does not take the
folder and ends failed. Deploy the stack again, or switch the folder off.

**Volumes without a name** (Docker's random names: a `VOLUME` of an image, `- /data` in a compose file) are in it too, on by
default. neod finds them on the containers of the stack's services, running or stopped, and calls each by service and path
(`web · /data`), never by the random name. The switch and the restore go by that place, because Docker gives the volume a new name
when the container is made anew.

- A volume whose container is gone belongs to no service any more: it is not backed up and not touched.
- A container that carries no compose service label, and a one-off `compose run`, do not count.
- When a place that is switched on has no volume at all (the stack was taken down, the service or the path changed), the backup is
  **Incomplete** until the app has one there again or you switch the row off. A backup run still saves the rest and says what it
  did not take.
- A restore in place puts the data into the volume the service has at that path now. If it has none, or neod cannot tell which of
  several is meant, it says so and changes nothing; restore as a copy instead. The copy is a new volume named after the stack,
  the service and the path, ending in `-restored-<date>`.
- Backups made before this have no unnamed volumes in them. They restore as before. A stack that has such a volume reads
  **Incomplete** until its next backup.
- Switching off a row whose place has no volume now forgets it: a volume that comes back there is on by default.
- An older neod does not save them. After going back to one, restore a backup made by this release part by part: its **The
  whole stack** in place stops half way at the unnamed volume (the named volumes are back, the project folder and the bind
  mounts are not), and its whole copy is refused.

## Volumes whose names change

For an app on another server neod follows an unnamed volume by the service and the path inside the container; older backups keep
the old names and stay restorable. A named volume that is gone leaves the backup **Incomplete** instead of stopping it. The
details, and how a restore picks the volume, are in `docs/backups-other-servers.md`.

## Notes

Every single backup of a machine, a stack, a folder, another server or neod can carry one note: one line of at most 120
characters, for example "before v5 upgrade". Write it in **Back up now** or later from the backup's row (**Add note…**); if it
could not be saved, **Back up now** says so. Adding
a note selects "Until I delete it"; choose otherwise if you like. The note shows wherever the backup is listed or picked, and
goes when the backup goes. A failed or removed backup cannot be kept. The iCloud archive has no single backups, so it has no
notes.

Notes and choices live in neod's database, not in the repository:

- After a **restore of neod in place**, and after a **rollback with the database copy**, neod takes the notes and choices that
  are missing over from the database it replaced. While a restore of neod runs, a note or choice cannot be changed: set it
  afterwards. A note typed into **Back up now** at that moment is lost with the replaced database.
- After a restore of neod on a **new server** there is nothing to take them from: those made since that backup are gone, and the
  backups they belonged to follow the normal rule again.
- A release of neod **older than this feature ignores notes and choices**. While you run one, its own rule can remove a backup
  you asked to keep.
