# Google Photos import (Takeout)

neod reads a Google Takeout of your photos from a folder you chose and keeps its own copy of the Google Photos part in a folder of its own. Your Takeout files are only ever read: neod mounts them read-only into the worker, and no code path opens them for writing.

The page (Backups > Google Photos) has four tabs: **Import** (look at the folder, import, safely, into the copy), **Report** (what Google has that iCloud has not and the other way round, and where the dates disagree), **Repair** (fix what neod is sure of, after a preview, and take it back) and **Duplicates** (exact copies, listed; stacked in Immich on request).

It needs a neod host with Docker (the installer's default).

## Ask Google for the Takeout

1. In Google Takeout, choose only Google Photos, file type `.zip`, size 50 GB. Prefer `.zip`: Google says `.tgz` cannot keep non-English file names.
2. Download every part with your browser into one folder, on a NAS share or in `/srv/takeout` on this host. Leave the file names as Google made them (`takeout-<date>-<number>-<part>.zip`); neod names a missing part from them.
3. In neod: Backups > Settings > Google Photos (Takeout) > Set up import. Choose the folder with the Takeout files and an empty folder for neod's copy. Folders on this host are below `/srv/takeout`; the Takeout folder and the copy must not lie inside each other, nor inside the iCloud archive or the backup repository.
4. On the page (Backups > Google Photos): Look at the folder, then Import. A first import of hundreds of gigabytes takes hours; a run stops after 48 hours and the next one goes on where it was. Stop is clean: the worker is told to end and given up to about two minutes to commit what it has; what was read stays. Matching the descriptions to the photos is one transaction that does not look for a Stop while it runs: a Stop is heard when it ends, and a worker that has not ended after about two minutes is killed, so what it had not committed is rolled back and done again at the next run. neod also keeps 1 GiB free on its own disk for the index: a run ends with "storage full" before it takes that.

## What is kept where

```
<copy>/
  .neo-takeout        marker with the copy's id; neo uses only the folder that holds it
  .neo/index.jsonl.gz portable copy of the index
  Library/<folder>/<name>   one copy of each distinct file (the same photo in a year folder and in an album is one file)
```

The index (which parts were read, which file came from which entry, descriptions matched to files, dates and places) is `/var/lib/neo/takeout/index/index.sqlite`. It is neod's working data: the worker writes it (and sees that folder only; the survey with names that the page shows is kept beside it, out of the worker's reach), the server opens it read-only and only when it has exactly the tables the worker's `schema.json` names.

## What neod refuses, and counts

The Takeout is untrusted data. The worker never extracts an archive: each entry is streamed into a temporary file with its checksums, then moved into `Library` or dropped as a copy of a file it has. An entry is not kept, and the page counts it by reason, when it has a name that is not allowed (absolute, `..`, control characters, too long), is a link, a device or a sparse file, is encrypted, uses a compression neod does not read, is over the size neod reads, is far larger than its packed size, or fails its checksum. A part that is cut short or damaged is shown as such and the next parts are read. A part whose bytes break the reader in a way nobody foresaw ends as damaged too, counted as "could not read" with only the kind of failure and the place in neod's code in the log, and the run goes on; what ends the whole run is the machine's (a full or failing disk, the share going away, the index, a Stop, memory). The job log carries counts and reasons only: no file, album or description name.

## The report (Report tab)

After the first import the Report tab compares the copy with the iCloud archive (read-only; the iCloud worker's index and library files are only read). It never changes a file. The lists are *in both* (matched by the same file, then name and size, then name and video length, then name, pixel size and date), *only in Google*, *only in iCloud*, *edited copies and Live videos of a match*, *could be more than one* (left alone), *iCloud date differs*, *brought into iCloud in one go*, *Google files without a date inside*, *dates that disagree* (camera and Google differ by over an hour) and *descriptions without a file*. A list is shown 50 rows at a time and can be downloaded as CSV (the panel's own session only; every cell a spreadsheet might run as a formula is made text, at most a million rows). The report is built again with "Look again"; it says when iCloud was read incompletely, and then the lists that depend on it are marked as not reliable. The repair is not offered from such a report.

## The repair (Repair tab)

The Report says where iCloud and Google disagree. The Repair tab fixes what neod is sure of, after a preview you read first.

**What it changes.** Only files neod owns, never a photo or video:

- iCloud: an XMP sidecar next to the original (`Photos/.../<name>.xmp`, the file iCloud's own copy already writes) gets the better date, a place or a description, and `.neo/overrides.json` in the archive remembers each correction by asset. The iCloud worker reads that file once per run and applies the same patch when it rewrites a sidecar, so the next copy does not undo the repair (and rewrites nothing that is already right). The file is capped at 64 MiB and 500,000 entries on both sides (a bigger one is ignored by the iCloud worker, which would put every repaired sidecar back): the preview and the repair say `overrides full` before anything is written when the corrections would not fit, and the repair never shrinks or replaces a file that is over the caps.
- Immich: favourites are added (never removed), Google albums are made as Immich albums marked with a neod tag in their description (neod never touches other albums), and the sidecars are read again by an Immich "refresh metadata" job for exactly the assets that changed.
- Photos only Google has are added **only when asked** (unticked by default): hard-linked, or copied when a link is not possible, into `<copy>/Immich/<year>/<month>/` with an XMP sidecar. Photos in Google's trash are never added; archived ones are added as archived.

**The preview** lists every photo that would change, with its old and new date, and the numbers by kind. The defaults follow the owner's decision D6: dates of high and medium confidence, places, descriptions and favourites only where iCloud has none, Google albums; dates that are not sure are listed but not ticked. The preview is frozen with a digest over the options, the report it came from and every row; Apply does exactly that and refuses when anything changed.

**Apply** needs the password (second factor) again. The first repair is always a *try on 20 photos*: look at those in Immich, then apply the rest. Apply refuses, and says why, when:

- the preview is not of the report that is there, or iCloud was copied after it was made;
- the report said "being copied", or iCloud is copying now, or **the last iCloud photo run did not end well** (a run that stops leaves the library file of the run before: the report would call photos that are in iCloud "only in Google"). Copy iCloud again, then Look again;
- the report did not read the iCloud archive completely (`incomplete`, `unreadable`, ...);
- the digest differs (the worker checks the same over the index, not only the server);
- there is nothing left to do in the preview (every photo is done, or was left alone, by a repair that is not taken back: the same preview would leave it alone again, so make a new preview to try again): a repair with nothing to do would become the newest one and hide the real repair from "Take it back". When Immich has not shown some dates yet, "Check Immich again" asks about them under the same repair;
- an earlier repair of the preview is not finished and it was started the other way (a try on 20 is finished with the try, the rest with "Apply to all"), or a repair waits to be taken back in Immich.

Each photo is checked once more as it is written (the original still the size and date of the preview, the sidecar still the bytes the preview read); a photo that changed is left alone and counted, never overwritten. Writes are atomic (temporary file, then rename, no links followed), repeatable, and resume where a stopped or crashed apply was.

**Undo** puts every file back to the exact bytes it had before (a journal of the previous contents is written before anything changes, fsynced, one record per file), takes back what neod did in Immich (favourites it set, albums it made, members it added) and has Immich read the restored sidecars. Only the newest repair that is not undone can be taken back; a file someone changed since is left as it is and counted. A photo the owner deleted from Immich since is counted and skipped (it never stops the undo), and a visibility the owner changed since is not put back. The end of a log that was never finished (a kill, a full disk or a power loss in the middle of an append, also with zeros where the data never reached the disk) describes changes that were never made: it is read as far as it goes and is no damage. It counts as such only when it is the start of a member exactly as neod writes one (gzip, deflate, no flags, and the part of the CRC and size that is there is right); a changed bit in the last member is damage, except one that only makes the end of the stream unreadable (it cannot be told from a cut). neod also keeps the length of each log in the index at every batch it commits, so bytes beyond that length are the only ones that can be an unfinished write, and a log that is shorter than it should be, or whose last member has a flipped bit, is damage and not a torn end. (A log made before that was recorded is judged by its bytes only, as before.) A log that is damaged anywhere else is never cut or added to: a resume or "Check Immich again" is refused for it, and an undo takes back what could be read but does **not** mark the repair undone. From the moment an undo starts, the repair is "Not taken back completely" until the end of the undo: nothing is applied or checked on top of it, and no new repair is made (a kill, a Stop, a failed Immich step or another Immich leaves it so). It is taken back again with Immich connected, or finished **without Immich** (second factor): the files are put back and what neod set in Immich (favourites, albums, visibility) stays there. The Immich step, and a resume or "Check Immich again", must be the Immich the repair was made in: neod records the *user* of the key (not only the server) before it changes anything, and a key of another user, even an administrator of the same Immich, is refused with Immich unchanged.

**A damaged record is a state of its own.** When the record of what a repair changed is damaged (a flipped bit, or an entry that is not neod's), the undo ends with the repair "Damaged record", not "Not taken back completely": it blocks nothing but itself. It cannot be gone on with or checked, is not marked undone and "Finish without Immich" is not offered (it could not finish it). It can be taken back again (it ends damaged again, as it is the same log) or **closed as it is** (second factor): closing changes no file and nothing in Immich, neod stops trying, and what the lost entries changed stays in your files and in Immich and cannot be undone by neod. A closed repair counts as undone for the order of undos (so it no longer makes the older repairs wait, and a damaged repair does not block a new one) and its photos are offered again by the same preview (a new preview is made from the files as they are now and does not look at earlier repairs at all). Until it is closed, the repairs older than a damaged one wait, because only the newest repair that is not undone can be taken back; closing is how they are released. A damaged repair counts its photos as done for the same preview until it is closed. Closing is a job of its own ("Close a photo repair"): it changes one row of neod's index and needs neither archive, no free space and no Immich. It needs the log to be unreadable when it is asked: a log that reads again is taken back instead ("The record of this repair reads again"), and a failure of the disk while reading is never taken for damage.

**Two containers.** The file step has both archives writable and no network and no key; the Immich step has the key and Immich's network and no archive at all (what it does is in the index). Immich is the one the iCloud item is connected to, with its key; when the iCloud item has none, the Repair tab asks once for the container and an administrator's API key (owner decision D14). That key is sealed in the vault (`takeout/immich-key`), is handed to the Immich container only, and is in no reply, log, audit line or the file container's input. Without any connection a repair changes the files only and Immich finds them on its next scan. "Forget it" in the Repair tab (second factor) deletes only this stored key and connection, never the iCloud item's; while the iCloud item has an Immich, that one is used whatever is stored here.

**Immich takes its time.** Whether a new date shows is read back per photo after the refresh job; a photo Immich has not shown yet is "pending" and is read again with "Check Immich again" on that repair (the same repair, nothing is applied again; this also works for a repair that is not the newest). Pending for a day shows on the Home screen; one notice for all repairs: a repair that is taken back clears it, also when it was another repair's photos that were pending.

## Duplicates (Duplicates tab)

neod lists **exact** duplicates only (the same SHA-256); similar pictures are Immich's job. The groups are made with every report, so they are of the same files as the Report tab, and the tab says when they were made. There are three lists, each with its groups (50 at a time, the first 50 files of a group) and a CSV (`scope=takeout|icloud|across|all`):

- **Copies inside the Takeout**: one file that Google keeps under more than one name (the same photo in an album and in its year folder under the same name is one file in two places, not a duplicate). Description files are left out.
- **Copies inside iCloud**: different iCloud assets whose originals have the same content. The first of a group is the one the Takeout matched with the best date (high, then medium, then low confidence), then the oldest Apple date.
- **In both**: a Google file that is also an iCloud original. That is expected, listed for information, never stacked.

Nothing here deletes a photo, a file or an Immich asset, and nothing writes a file: the duplicates job has Immich's network and the key and **no archive at all**.

**Look in Immich** only reads. It asks Immich which of the Takeout's files it holds already (by the SHA-1 Immich keeps, in batches), sorts those into "from your iCloud copy" and "from somewhere else" by the path Immich holds them under, and reads how many groups of similar pictures Immich itself found. The answer is counts. "Review similar pictures in Immich" is a link to Immich's own page of them, built from the address you opened neod at and the port neod reaches Immich on; neod has no matcher of its own.

**Stack exact duplicates in Immich** (second factor) puts the assets of each iCloud group together in Immich as a stack, the first as its cover. It stacks exactly the groups the tab showed (the run refuses when the report was made again since), skips a group with fewer than two assets in Immich, one that is stacked already (neod never changes another stack) and one that is far larger than a stack should be, and counts each. Each stack is written to a record before and after it is made. Immich may refuse the same checksum twice in one library, in which case a group has one asset in Immich and is counted as "not in Immich".

**Take them apart** (second factor) removes only the stacks neod made, and only while a stack is still what neod made: it is found by the id Immich answered when neod made it (the record has it), and has exactly the photos neod put in it and the same cover. A stack someone added to, took from or gave another cover is the owner's now and is left as it is, and so is one that was made after Immich refused neod's own for the same photos (the record says it was refused). A stack that is gone already is counted as that. A record that is damaged is not guessed at: the stacks the readable part of it names are taken apart, the run says its record is damaged and becomes a *damaged* run, which offers nothing more (what neod could not find stays in Immich, where it can be taken apart by hand). A record that is gone from neod's disk, or replaced by a folder or a link, is damaged in the same way (neod knows how long it was). When neod cannot tell whether a stack is its own (no id in the record, Immich does not answer which stack has the cover, and the photos do not say), it says so and the run stays open for another try. A run that was stopped or failed in the middle of a request leaves no record of the answer: neod then finds the stack by its cover, and a stack the owner made of exactly the same photos with exactly the same cover in the meantime cannot be told from it. A request that Immich refused with a 4xx is recorded as refused; one that failed in another way (a 5xx, an answer that cannot be read, no answer) is not. The Immich of the run is checked by the user of the key like the repair's: another Immich or another user is refused with nothing changed. **Stacking** leaves a group alone, and counts it, when nothing says whether its photos are in a stack already (the field is not in Immich's answer and Immich does not answer the question about covers); a photo that is a *child* of a stack of the owner's, with the field left out of Immich's answer, cannot be seen by neod and Immich would move it into neod's stack, so this is the case to look at in the checklist.

## When the Takeout files may be deleted

Not before you have looked at what only the zip files have. Your Takeout files are never changed by neod, and neod's copy holds one file of each distinct content in `Library/` with the descriptions in its index, but the copy is of the Google *Photos* part and of what neod could read safely:

- **Entries neod refused** (a name that is not allowed, a compression neod does not read, an entry over the size neod reads, a checksum that failed, a link) are counted on the Import tab and are **only in the zip**.
- **Other files** (other Google products in the same parts, which neod does not keep) are counted too and are **only in the zip**.
- A part that is **missing, damaged or still downloading** is named by "Look at the folder again" and is not in the copy.

Delete a Takeout part only when its counts for refused entries and other files are zero, or you have kept what they name (open the zip and look), and the last look says the part was imported. Then the copy has the photos and neod keeps what it needs of the rest. Keep the copy, its `.neo/index.jsonl.gz` and the `Immich/` folder (photos that only Google had, when you asked for them): a later repair, and Immich if it reads that folder, use them.

## Real-host checklist (not testable without the owner's Immich)

1. **Spike A7, do this first:** with Immich on a *read-only external library* over the iCloud `Photos` folder, make a preview with only dates, "Try on 20 photos", and look at those 20 in Immich: does "refresh metadata" read the new XMP date although the library is read-only and Immich did not write the sidecar? If not, say so before applying the rest: the files are right and a rescan, or a library re-import, is what is left.
2. Look at the 20: date in the timeline, place on the map, description, favourite, the albums. Then Take it back and see all of it gone and the sidecars the same as before.
3. A newly created sidecar (a photo that had none): Immich may only see it after a library scan, not a metadata refresh. Note whether the 20 needed a scan.
4. The archive field on this Immich version (`visibility` or `isArchived`) for a Google-only photo that was archived; the job name `refresh-metadata` is read from `/api/spec.json`.
5. iCloud runs once more after a repair: it must rewrite nothing for the repaired assets (check the sidecars' modified times), and a repaired asset's date stays.
6. Stop in the middle of an apply and apply again; then Take back: the journal covers both.
7. **Stacks (A10 and the Immich API):** Look in Immich: the numbers say what you know (how many of the Takeout's files are in Immich already, how many came from your iCloud copy). Does `POST /assets/bulk-upload-check` (by SHA-1) answer in this Immich version? Stack the iCloud duplicates and look at a few in Immich's timeline: is the stack made, is the cover the photo neod listed first? Does Immich accept two assets with the same checksum in one library at all (if not, the iCloud list will say "not in Immich" for them and that is right)? Take the run apart and see the stacks gone, and a stack you made by hand untouched. Does `GET /assets/{id}` carry `stack` (null when not stacked, or left out)? Does `GET /stacks?primaryAssetId=` answer? Immich answers HTTP 400 "Not found or no ... access", not 404, for a stack or an asset that is gone: take one of neod's stacks apart in Immich by hand, then "Take them apart" must still take apart the others, and delete a photo for good and see the take-apart count it as gone.
8. The link "Review similar pictures in Immich" opens Immich's duplicates page (`/utilities/duplicates`) at the address the Stacks list opens Immich at (its first public name over HTTPS, else its internal address); an Immich that is not one of neod's stacks gets words instead of a link. Check that it opens, also when the panel is used over HTTPS and when Immich's port is published as another port.
9. After a damaged record was closed (Repair tab: "Close it as it is"): the closed repair is shown as closed, an older repair can then be taken back, and nothing in Immich or in the files changed by the close.

## Updating and rolling back

The index is changed by the worker when it first runs after an update (it only adds tables: the repair's and duplicates' tables, and the length of each undo log). The index of the new version is refused by an older neod ("made by a newer neod"), by design, so a **rollback to a release from before the duplicates (or before the repair) cannot read the index**: the Google Photos page stays closed, and a repair that was made cannot be taken back, until neod is rolled forward again. Rebuilding the index from `.neo/index.jsonl.gz` brings back the import's tables but not the repairs, previews or log lengths. Take a repair back, or close it, before a rollback if a rollback is planned.

## Security notes

- The worker runs in a container: read-only root, no capabilities, no new privileges, 1.5 GiB of memory, 256 processes, no network, user neo, started by image ID only. The Takeout is mounted read-only (and the worker refuses to run when it is not).
- A Takeout folder that is a link, or goes through one, is refused.
- The worker image `local/neo-takeout` is built from `apps/server/takeout` (base image by digest, packages by hash). The name is refused in stacks, image builds and image projects.

## Developing

The server part is `apps/server/src/backups/takeout`, the worker `apps/server/takeout`, its tests `tests/takeout-worker`. After a change to the Dockerfile, the requirements, `schema.json` or a `.py` file, set `apps/server/takeout/IMAGE_TAG` to the value `image.test.ts` asks for. If the index changed, regenerate `schema.json` (the worker's `test_index.py` compares it with the migrations).

```sh
docker build -t neo-takeout-test apps/server/takeout
docker run --rm -v "$PWD/tests/takeout-worker:/tests:ro" -e PYTHONPATH=/opt/neo_takeout -e PYTHONDONTWRITEBYTECODE=1 -w /tests --entrypoint python neo-takeout-test -m unittest
```

The test that needs a real read-only bind mount (`test_container.py`) is skipped unless `NEO_TAKEOUT_RO_MOUNT` names one:

```sh
docker run --rm -v "$PWD/tests/takeout-worker:/tests:ro" -v "$PWD/tests:/ro:ro" -e NEO_TAKEOUT_RO_MOUNT=/ro -e PYTHONPATH=/opt/neo_takeout -e PYTHONDONTWRITEBYTECODE=1 -w /tests --entrypoint python neo-takeout-test -m unittest test_container
```

On the dev host (`NEO_HOST=mock`) the worker is played by `apps/server/src/backups/takeout/mock-worker.ts` (with `mock-report.ts`, `mock-repair.ts` and `mock-duplicates.ts` for the report, the repair and the duplicates): the same jobs, the same page, made-up photos and a made-up Immich, no Docker. The server and the web tests use it (`pnpm exec vitest run apps/server/src/backups/takeout`, `pnpm --filter @neo/web exec vitest run src/features/backups/takeout`); the worker's own tests are the `unittest` run above, or without Docker `PYTHONPATH=apps/server/takeout:tests/takeout-worker python3 -m unittest discover -s tests/takeout-worker` in a venv with `requirements.txt` (a few tests need the real image). `fake_immich.py` in the tests folder is a small Immich (assets, albums, stacks, upload check, duplicates) that the worker's Immich tests talk to.

`events.jsonl` and the `result-*.json` files in the tests folder (import, plan, apply-files, undo-files, immich, immich-undo, close, duplicates) are what the worker's own tests wrote and what the server's `events.test.ts` reads; regenerate them with `NEO_WRITE_FIXTURES=1` when the worker's events change.

On a real host check: a real Takeout (zip, 50 GB parts), a missing part, a part still downloading, Stop in the middle and a resume, an unmounted share, and opening the copy in Files.
