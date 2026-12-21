# iCloud archive and Immich

neod keeps a copy of one Apple account's iCloud Photos and iCloud Drive in a folder on a NAS share or on this host. The copy goes one way: neod never changes or deletes anything in iCloud, and what you delete in iCloud stays in the archive.

It needs a real neod host with Docker (the installer's default) and neod's vault key. The worker talks to Apple through [pyicloud](https://github.com/timlaing/pyicloud) (version pinned in `apps/server/icloud/requirements.txt`), an unofficial client of the iCloud web site. Apple can change that site at any time.

## Connect

1. On the iPhone, switch on Settings > Apple ID > iCloud > Access iCloud Data on the Web. With Advanced Data Protection, Apple also asks you to approve the access on a trusted device while neod signs in; if that does not work for your account, iCloud cannot be copied without turning Advanced Data Protection off.
2. In neod: Backups > Settings > iCloud > Connect iCloud. Enter the Apple ID and its password (app-specific passwords do not work), choose what to copy, and open or make an empty folder for the archive. Folders on this host are below `/srv/icloud`.
3. neod tests the connection. Enter the six-digit code Apple sends, within five minutes. The result of the test, and the list of your Drive folders, are on the item's "What is included" tab.
4. Press Back up now, or wait for the schedule. A first copy of a large library can take days; a run stops after 48 hours and the next one goes on.

## One folder, or a folder for Drive and one for Photos

neod keeps iCloud Drive and iCloud Photos in folders of their own, as the storage rule says (`docs/storage-order.md`): both are **yours**. A new connection chooses a folder for each part that is copied; the suggestions are **`iCloud Drive`** in the login user's home folder and **`Pictures/iCloud`** on the Home share (in the home folder while no Home share is set). A folder is either below the home folder or below a NAS share; `neod` never uses the home folder itself, a folder that starts with a dot, or a path with a link in it.

- **Drive files lie directly in the folder** (no `Drive/` level). The Photos folder holds what `Photos/` held (`<year>/<month>/`, `Shared Library/`) with `Hidden/` and `Shared Albums/` beside it. Each folder has its own hidden **`.neo`**: old versions, the lists of copied files, temporary files and the marker that says whose archive it is (`.neo/account`; the older `.neo-account` is still read).
- The folder is a **copy of iCloud Drive: changes here do not go to iCloud.** A file that neod saved and that you changed here is put back to the iCloud version the next time neod looks at it, **whatever the size of your edit and whether iCloud changed it or not**, and **your version is kept under `.neo/versions/`** (named `<time>.mine`; neod never removes these, only its own cut-down copies of older iCloud versions). A file that neod did not save (one you put there, an `.xmp` you edited) is **never removed or overwritten**; if iCloud has a file of the same name, it is listed as "A file that is not from iCloud is in the way" and left as it is: remove or rename your file and the next run saves iCloud's. Nothing is deleted because iCloud no longer has it.
- Immich sees only the pictures: the library over the Photos folder leaves out `Hidden/`, `Shared Albums/` and `.neo/` (exclusion patterns of the library neod makes; a library you made yourself keeps its own).
- **Who writes.** The copy runs in a container that is the **login user** (its uid and gid, plus the group `neo-stacks`) when a folder is in the home folder or on the Home share, so that the files belong to you; otherwise it runs as neo. The user and group are set by the server from the home folder and `/etc/group`, never root, and never from anything the browser sent; the file service is asked for them only when such a folder is chosen, so a run with folders on other shares goes on while it is away. The verification code you type is written readable by that group (mode `0640`) for a login-user run and by neo alone (`0600`) otherwise. The group is only for the job's own work folder (mode `2770`, group `neo-stacks`, nothing in it readable by anybody else), where the worker keeps its sign-in. neo.service stays shut out of `/home` (`ProtectHome=yes`): neod looks at and makes a folder in the home folder only through the file service that runs as the login user (`HomeTargets`), and the job process never looks into it. The worker checks the folder again inside the container (marker, empty or this account's archive, and that it is the folder that was chosen).
- **Disks.** The disk checks are per folder: a folder on this host's disk keeps 10 GB or a tenth of the disk free, a folder on a NAS share 256 MB. A full disk of one folder stops the run before it signs in to Apple.
- **Account stored before this.** An account whose archive is one folder (`Photos/`, `Drive/`, `Hidden/`, `Shared Albums/` and `.neo/` in it, below `/srv/icloud` or on a share) is read as it was and runs unchanged: the same paths, the same container user, the same worker behaviour, no rewrite of its settings (a release before this one still reads them). Its folder is not split by an update; **Move…** (storage order M5) does that, and nothing is moved by this change.
- **Keeping apart.** The folders of Drive and Photos (legacy, or both of a new account) and the folders of the Google Photos import (its Takeout and its copy) must not be the same, nor one inside another; neod checks it from both sides, when an iCloud folder is chosen and when the import's folders are chosen or used, and compares the names of a share **without regard to case** (a share can be case-insensitive; on one that is not, two folders that differ only in case are refused too). A folder in the home folder is below `/home`, where the import has no folder, so nothing can meet there. A folder of an older single-folder account (it holds `Drive/` or `Photos/` of its own) is not taken as the folder for Drive or Photos of a new account.
- Google Takeout reads the archive of an account that keeps one folder; for an account with folders of its own it follows with the storage order's Takeout step.

iCloud is an item of Backups like the others: state, run history, log and Stop, notifications, and a place in the Overview. Its schedule follows the "Folders and other servers" defaults, or its own. It needs no backup repository.

Only the panel starts an iCloud run: an API token or the Assistant cannot, and "Back up all" from them leaves iCloud out. "Back up all" in the panel starts it on its own, without waiting for it and without asking for a code. The job log names no files (names are on the item's page and in `.neo/skipped.json`).

A rejected password or code pauses the schedule and the item says "Sign in needed". A scheduled run never asks for a code: Apple's trust in neod's sign-in lasts some weeks, then you sign in again. An unreachable network or Apple service does not pause anything; a scheduled run tries again after 5, 20 and 60 minutes.

Every sign-in makes Apple ask you to confirm on your devices. So a scheduled run (not Back up now, which you start at the screen) first sends a push message, "iCloud backup starts in 1 minute: Apple will ask you to confirm the sign-in. That request is from neod", opening the item's page, and waits one minute before it signs in. The wait is the job's "Announce" step: Stop ends it at once, and a message that cannot be sent (no device with push, a push service that fails) is said in the job log ("No notification could be sent") and the run starts without waiting. The message has no account name. Turn it off per item (Change… › "Tell me one minute before a scheduled backup", on by default) or for all devices with the switch "A scheduled iCloud backup is about to start" in Backups › Settings › Notifications; push only, never e-mail. A try again after Apple or the network failed (5, 20 and 60 minutes later) asks Apple again, so it is announced too: neod waits the time minus one minute, sends its own message, and waits that minute. Each wait can be stopped. Without a message that could be sent, the try starts at its time as before. Where the heads-up is switched off in Notifications the job log says so and the step stays open. The item page says when nothing can arrive (switched off there, or no device gets push messages). Rolling back to an older release keeps working: the setting is stored under its own key (`backups.icloud.notify`), outside the item's config, which the older release reads strictly.

## What was saved

The item's "What is included" tab has a "What was saved" card for the last run that finished (a complete one, or one that left some items out): when, how long the copy itself took (without the waits between tries and Immich), how many bytes were added, and what the archive holds: pictures (a Live Photo is one) with size and how many are new, Hidden photos, the Shared Photo Library, shared albums, albums (the first 20 names), favorites, and iCloud Drive (files, folders, size, the 20 biggest top-level folders). The Overview row says it in a few words. The worker counts all of this from its own list of copied files (`.neo/files.json`) and the library index at the end of the run, and neod keeps only the few hundred bytes; album and folder names are shown as plain text, cut and without control characters. A run saved before this existed shows only its totals. The duration and the summary are stored under a key of their own (`backups.icloud.saved`), read tolerantly, and never inside the run the older release parses strictly.

## What is copied

| Choice | In the archive | Limits |
|---|---|---|
| Photos | `Photos/<year>/<month>/`: originals, Live Photo videos, second originals (RAW), an `.xmp` file with date, place and caption where Apple has them | Year and month are those of the place the picture was taken. File names are stable IDs; the original names are in `.neo/library.json`. |
| Shared Photo Library | `Photos/Shared Library/` | Only if Apple offers a shared library for the account. |
| Hidden album | `Hidden/` | Outside `Photos`, so Immich does not see it. Only if Apple offers the album. |
| Shared albums | `Shared Albums/<name>/` | Apple stores reduced copies there, not originals. Not yet verified against a real account. |
| Edited versions | `<name>-edited` next to the original | The rendered result, not the edit steps. |
| iCloud Drive | `Drive/`, everything or the top-level folders you tick | Before a changed file is replaced, its old content moves to `.neo/versions/`; ten of iCloud's older versions per file are kept; a version of yours (`.mine`) is never cut down. |
| Albums and favorites | `.neo/library.json` | Changes to it are kept in `.neo/history/` (the last 100). Smart albums, album folders and face recognition are left out. |

Not copied: Messages, Mail, Contacts, Calendars, Notes, iPhone device backups, app data that is not visible in iCloud Drive, Recently Deleted, and the edit history of a picture. neod cannot restore anything into iCloud.

One item that cannot be saved does not stop the run: it is listed on the item page, in the log and in `.neo/skipped.json`, and the item shows as incomplete until it is saved.

## Keeping the archive safe

- The archive is plain files, readable on disk, with the places your pictures were taken. Protect it with the access rules and encryption of the disk or NAS it is on.
- neod only ever adds to it. That protects against deletion in iCloud, not against a lost disk. An archive on this host can be versioned into the backup repository with a folder item (Backups > Settings > Folders) over its folder; neod does not run both on the folder at once. An archive on a NAS share needs the snapshots or a second copy of the NAS: neod makes no snapshots of shares.
- `/srv/icloud` belongs to neod and is readable by the login user (group `neo-stacks`). On a host with the encrypted state volume (`docs/encrypted-state.md`) it lies on that volume, so an archive there needs room on it.
- An archive on this host's disk shares it with neod's database, Docker and the machines. So the copy stops, and says so, when less than 10 GB or a tenth of the disk (whichever is more) is left; a copy that could not start because of this does not sign in to Apple. A disk of its own, or a NAS share, keeps only 256 MB free. A photo library is often hundreds of gigabytes: use a NAS share for a large one. neod shows the disk's size where you choose the folder and before the first copy.
- neod uses only the folder that holds this account's marker file. When a share or disk is not mounted, the run fails instead of starting a second copy on the system disk.
- The password, Apple's session and the Immich key are sealed with neod's vault key in neod's database, so neod's own backup carries them. If the vault key changes, enter the password again or disconnect.
- Disconnect removes the account and these secrets. The files, and albums in Immich, stay.

## Immich

Only an Immich whose server runs in a container on this host. neod does not open its Docker firewall for an Immich elsewhere.

1. Connect iCloud with "Show the photos in Immich" switched on and choose the server container. neod shows the line to add to its volumes, for example:

   ```yaml
   volumes:
     - "/mnt/neo/photos/apple/Photos:/external/icloud:ro"
   ```

2. Deploy the stack again, and enter an API key of an Immich administrator. neod notes the container's compose project and service when you choose it, and sends the key only to a container that still has them (a name can be reused by another stack; the container's ID changes with every deploy). neod joins a network of the container and talks to it directly (port 2283 by default).

After each copy neod makes or finds the external library over that folder, has it scanned, and adds favorites and albums. Albums neod makes are marked in their description; it never touches others and never removes anything. Pictures Immich has not imported yet are retried at the next run. A failure in Immich leaves the copy intact and is shown on the item.

The files are readable by neod's user and group only (mode 0640). Immich's server container runs as root unless you set a `user:` in the compose file; if you do, give it access.

## Corrections from the Google Photos import

The Google Photos repair (`docs/google-photos-import.md`) may correct a photo's date, place or description in its XMP sidecar and remembers the correction in `.neo/overrides.json` of the archive (one entry per asset, written only by neod's repair, never by this worker). When the worker rewrites a sidecar it reads that file once and applies the same corrections to the sidecar pyicloud gave, so a repaired photo keeps its date. A missing, damaged or over-large file (64 MiB, 500,000 entries: the same two caps as the repair's, which never writes a bigger one) is ignored and logged once; the copy never fails because of it. The repair holds the archive's marker lock while it writes, and iCloud does not start a copy while a repair or its undo runs.

## Developing

The server part is `apps/server/src/backups/icloud`, the worker `apps/server/icloud`, its tests `tests/icloud-worker`. The worker's image is `local/neo-icloud:<IMAGE_TAG>`; the installer builds it and writes its ID to `app/icloud/IMAGE_ID` in the release, and neod builds it at the first run if that failed. An update whose worker folder did not change does not build it again: the installer reuses the ID a kept release recorded when Docker still has that image and its label `neo.icloud.tag` names this tag (an image without the label is built once). It removes no image that a kept release names (a run that started before the update, and a rollback, run by that ID), and neod's own image prune leaves the labelled images alone. A run reads the ID once; if the image is missing (or its build fails) it stops before signing in to Apple, and a container that Docker cannot start is reported as `worker_start`, never as an answer of Apple or Immich. `verify.sh` checks the image of the installed release (and says when a kept release has lost its own). neod runs the worker by that ID, never by the name, and refuses the name `local/neo-icloud` in stacks, image builds and image projects. After a change to the Dockerfile, the requirements or a `.py` file, set `apps/server/icloud/IMAGE_TAG` to the value `image.test.ts` asks for.

```sh
docker build -t neo-icloud-test apps/server/icloud
docker run --rm -v "$PWD/tests/icloud-worker:/tests:ro" -e PYTHONPATH=/opt/neo_icloud -e PYTHONDONTWRITEBYTECODE=1 -w /tests --entrypoint python neo-icloud-test -m unittest
```

Sign-in, the listing of shared albums and the Immich calls are tested against stand-ins. On a real host check: sign-in with a code, a second run without one, a Drive change, a picture with a place, a shared album, Immich, an unmounted share, and opening the archive in Files.
