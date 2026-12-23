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

Backups are removed by the clean-up that follows a backup of the same item, so one whose time is over goes with the next backup.
Changing a choice removes nothing at that moment. **Delete** removes any backup, a kept one too.

## What a clean-up never removes

- the newest backup of an item, the newest good one and the newest good scheduled one;
- the copy made before an update (a later update's copy replaces it, unless you asked to keep it);
- a snapshot in the repository that neod has no record of (for example one made after the database that was restored);
- anything, while the list of backups cannot be read from the repository or the notes cannot be read from neod's database.

Backups made before this version of neod are never removed earlier than the old rule would have removed them.

## Notes

Every single backup of a machine, a stack, a folder, another server or neod can carry one note: one line of at most 120
characters, for example "before v5 upgrade". Write it in **Back up now** or later from the backup's row (**Add note…**). Adding
a note selects "Until I delete it"; choose otherwise if you like. The note shows wherever the backup is listed or picked, and
goes when the backup goes. A failed or removed backup cannot be kept. The iCloud archive has no single backups, so it has no
notes.

Notes and choices live in neod's database, not in the repository. They come back with neod's own backup: after a restore of
neod, those made since that backup are gone, and the backups they belonged to follow the normal rule again.
