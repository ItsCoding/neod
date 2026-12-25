# Backups: neod's own backup and getting neod back after a total loss

neod backs itself up every day. If the host is lost (a dead disk, a new machine, a reinstall that wiped `/var/lib/neo`), the backup
repository on your NAS has everything needed to bring neod back as it was: its settings, its secrets, its stacks' files. This
page says what is in that backup, what you must keep **outside neod**, and the steps.

## What neod's backup holds

One backup of neod is one snapshot in the same restic repository as your Docker stacks (tag `item:neo`). It runs daily at 02:30
(Backups › Settings changes the time) and keeps 7 daily, 4 weekly and 6 monthly backups. Backups you start yourself do not
count towards these; `docs/backups.md` says how long each stays.

| In it | What it is |
|---|---|
| neod's database | An online copy of the SQLite database: your account, settings, history, notes, the backup settings. |
| The vault key | `secret.key` and its recovery blob. The database holds sealed secrets (the repository password, SSH keys, API tokens, two-factor secrets); without this key they cannot be opened. The repository password protects it. |
| neod's configuration file | `/etc/neo/neo.env`, kept to compare. It is the host's own file (addresses, ports, features), so a restore never puts it in place. |
| Stack project folders | `/srv/stacks` and the files neod generates for each stack (`/var/lib/neo/stacks`). |
| Desktop wallpaper and icons | What you uploaded for the desktop. |
| Notes files on this host | The attachments of your notes, when they are kept on the host and not on a share. |
| Memory’s conversations | With the feature `memory`: the stored conversations as they are, sealed with keys that are in the database, from neod’s disk or from the NAS. Not the search index, which is built again. |

When the conversations cannot be read (they are on the NAS and it does not answer), the rest is backed up, the run is marked
**Saved with warnings** and says so. Older backups are cleaned up as usual, but the newest one that has all the conversations is
kept, however old it gets. A restore puts them into `/var/lib/neo/memory-restored`, never over the ones that are there;
`docs/memory.md` says what neod then does.

Conversations on the NAS are read by neod itself (a NAS may refuse root) and go straight into the repository, as one archive in a
snapshot of its own (tag `part:conversations`), which belongs to the backup made in the same run. Nothing of them is written to
neod's disk. neod restores the two together. When a backup is deleted, its archive goes with it; while another backup of neod
runs, or when the repository does not answer, at the end of the next backup or within a day.

**Not in it:** machines (back them up as their own items), stack volumes (they are backed up with their stacks), NAS content,
neod Drop files, caches, jobs, uploads and exports. Files that neod keeps outside its own folders are not in it either: the
Cloudflare token files, the Tailscale login and the host's SSH host keys. Enter them again where neod asks for them.

If neod has never been backed up, or the last backup failed, Home shows an error and the item has **Back up now** (Backups › neod).

## What to keep outside neod

Write these down and keep them somewhere that does not depend on this host (a password manager, a printout):

1. **The repository password.** Backups › Storage › Repository › Show (it asks you to sign in again). Without it nobody, not even
   you, can read the repository.
2. **Where the repository is:** the share (`<server>:/<export>`, for example `nas.example.org:/volume1/backups`) and the folder
   on it (`neo-backups/docker`, or `<box>/backups/docker` once the storage order is set up: `docs/storage-order.md`).
3. **Your sign-in** (the password, and the authenticator if you use one). The restored database brings your account, the
   two-factor secret and the recovery codes with it.

Nothing else is needed: not the old host, not the old disk.

## After a total loss: a fresh install

1. **Install neod** on the new host the usual way (`install/README.md`): Debian 13, then the installer of a release **at least as
   new as the one the backup came from** (an older neod cannot open a newer database). Do not finish the first-run setup in the
   browser; it is not needed. The installer sets up Docker and the pinned restic image the restore uses
   (`grep NEO_RESTIC_IMAGE /etc/neo/neo.env` shows it).
2. **Run the restore** as root, on the host's terminal or over SSH:

   ```sh
   sudo neo backups restore-self --share nas.example.org:/volume1/backups --folder neo-backups/docker
   ```

   It mounts the share read-only for the time of the restore, asks for the repository password (typed without echo, or read
   from standard input; it is never an argument), lists the backups of neod it finds and restores the newest one. Choose another
   with `--snapshot <id>` (the ids are printed). If the repository is a folder that is already there, give it instead:
   `sudo neo backups restore-self --repo /mnt/neo/nas/neo-backups/docker`. Without `--share` and `--repo` the command asks.
   Without `--folder` it looks for the repository itself: in the folder of this neod's storage layout, then in `neo-backups/docker`,
   then in a `<box>/backups/docker` at the top of the share (when there is exactly one). With repositories of several boxes on the
   share it lists them and asks for `--folder`.
3. **What it does:** restores the backup into neod's staging folder, stops neod, puts the database, the vault key and the folders
   in place, starts neod and checks that it answers. If neod does not answer with the restored data, it puts everything back as it
   was and says so.
4. **Sign in** in the browser with your own password and approve the browser ([Signing in after a restore](#signing-in-after-a-restore)).
   Settings, shares, stacks, notes and the backup settings are as they were when the backup was made. neod mounts your NAS shares
   again by itself within a minute.

### What is kept, and what is not touched

Everything the restore replaced is kept in `/var/lib/neo/restored/neo-before-<date>/`: the fresh install's database, key and
folders, and `restored-config/neo.env`, the old host's configuration file for you to compare with the new one. Delete the folder
when you are happy. The host's own `/etc/neo/neo.env` stays as the installer wrote it.

A fresh install that already has an owner (you signed up before restoring) is refused: the command prints a warning and stops.
Run it again with `--yes` to go on; the fresh install's data is kept as above.

### Options and exit codes

```
neo backups restore-self [--share <server>:/<export> --folder <folder on the share> [--nfs-version 3|4|4.1|4.2]
                          | --repo <path of the repository>] [--snapshot <id>] [--yes]
```

| Exit code | Meaning |
|---|---|
| 0 | neod is restored and answers. |
| 1 | Something else went wrong; the message says what. Nothing was replaced unless the message says the previous data is back. |
| 2 | The arguments are wrong (the usage is printed). |
| 4 | Not run as root: use `sudo`. |
| 5 | This neod already has an owner and `--yes` was not given. Nothing was changed. |
| 6 | The repository holds no backup of neod (or not the one asked for with `--snapshot`). |
| 7 | The repository cannot be opened: the share could not be mounted, the folder is no repository, or the password is wrong. |

The password is only read from the terminal or standard input (`echo … |` works in a script, but keep it out of shell history
and process lists: prefer a prompt). `--password` is refused on purpose.

## After neod is back: machines and stacks

The restore brings neod back, not your machines and stack volumes. Open **Backups**: every machine and stack that has backups in
the repository lists them. For a stack, **Restore** a volume or the project folder; for a machine, **Restore** as a new machine
or over the old one. Machines whose definitions are gone are restored as new machines from their backup.

How machine backups work, and how to get a machine's disks out of the repository without neod: [vm-backups.md](vm-backups.md).

## Restoring neod from the Backups app (neod is running)

Backups › neod › Restore:

- **As a copy** puts the backup into `/var/lib/neo/restored/neo-<date>/` (open it in Files) and changes nothing live. Use it to
  look at an older setting or to fetch one file.
- **In place** replaces neod's database, vault key and folders with those of the backup. Type `neo` to confirm. First neod takes a
  copy of the current database (`/var/lib/neo/restored/neo-before-<date>/pre-restore.db`, named in the sheet and the result),
  then restores the backup into staging; then the root helper stops neod, swaps the data in (the replaced data is kept in the same
  `neo-before-<date>` folder), starts neod and checks that it answers. The page reconnects after the restart and asks you to sign
  in ([Signing in after a restore](#signing-in-after-a-restore)); the result shows in Backups › Timeline. It refuses while other
  jobs are running, because neod stops for a moment. Close or reload every neod tab before you restore: a tab left open sends
  its Notes page again to the older neod (if that happened, the page's Version history still has the restored text).

The swap replaces the project folders of the stacks, which their containers use directly, so neod stops every running stack before
the swap and starts them again (`up`, from the folders that are there then) once neod is back, also when the swap was undone. A
stack that is not in the restored database (made after the backup) stays stopped and is reported in neod's log.

Everything that can be refused is checked before a single stack is stopped, and again by the helper before it starts the swap; a
refusal fails the restore at once and the stacks keep running. When the swap itself refuses without stopping neod (neod could not be
stopped, a folder changed), the restore job, or the running neod after it, reads the result, the stacks that were stopped run again and
the restore shows as failed in the sheet and in Backups › Timeline.

Once neod is stopped, the staged restore is moved into a folder of root's own (mode 0700, `.self-restore-<date>` inside the staging
folder, removed at the end), so that nothing of neod can change it while the swap runs. The folder is inside the staging folder on
purpose: on a host with encrypted state `/var/lib/neo` is a bind mount, a rename into any other folder fails with EXDEV, and a copy
of the database and the vault key on the unencrypted root file system would defeat the encryption. There is no setting for it.

## Signing in after a restore

A restore in place, from the command line or from the Backups app, starts neod with everybody signed out: sessions and
sign-ins to apps end, approved browsers are forgotten, and **all API tokens end**. If neod cannot sign everybody out in the
database of the backup, the restore stops and nothing changes.

- Sign in with your password and code, or with a passkey, and approve the browser: press the power button once at home, or run
  `sudo neo device approve <code>` on the server with the code the waiting page shows (over SSH works too).
- On a network that takes no new devices (Settings > Access) no browser can be approved. Before you restore from afar, make
  sure you have one where it can: your home network, or one whose new devices you approve over SSH.
- With [sign-in to apps](app-login.md), neod makes a new key for the signed pass. Give an app with a copied list of keys
  the new one (`sudo neo app-login show --keys`).
- With sign-in for apps from outside, open sign-ins end too and neod makes a new key for them. The registered apps and
  their secrets are those of the backup: an app you removed since then is back, so remove it once more, and a secret made
  anew since then is the old one again. Your own passkeys for outside wait until you confirm them
  ([app-login-provider.md](app-login-provider.md#after-a-restore)).
- **Connect Claude Code and the iPhone upload again**, and every other tool that used an API token. For Claude Code make a new
  token in Settings > Keys & tokens ([api-tokens.md](api-tokens.md)); for the iPhone Shortcut make a new upload token in
  Drop > Settings and put it into the Shortcut ([drop.md](drop.md#the-iphone-shortcut)).
- **Add the computers of Memory again** (Memory, Computers), with a new command for each ([memory.md](memory.md#after-a-restore-of-neod)).
- Guests of your apps are switched off: switch on those who should get in again, and remove the passkeys of theirs that
  you had removed since the backup
  ([app-login.md](app-login.md#after-a-restore)).
- Password, second factor, recovery codes, passkeys, Drop links and the browsers that get notifications are those of the
  backup. What you changed or removed since then, change or remove once more.
- The same holds for what neod keeps for other things: the tokens of machines for the Claude view, webhook secrets, the keys for
  other boxes, open box adoptions and Drop rooms are those of the backup. Remove once more what you had removed, and give a
  machine or a webhook changed since then its new value again.
- So are the further addresses the panel answers to (`neo gateway also-at`) and the addresses marked as another neod
  ([desktop-view.md](desktop-view.md)). Take away once more what you had taken away: `sudo neo gateway also-at off <url>`,
  `sudo neo gateway other-neod <label> off`.
- If the backup asks for a passkey only (or is passwordless) and you have no passkey it knows, `sudo neo passkey only-off` turns
  password and code on. If you have changed your authenticator since the backup, `sudo neo disable-2fa` removes the second
  factor and you set it up anew.
- Wrong passwords from browsers neod does not know are counted together for each network: after ten, each further try there
  waits, up to five minutes. While somebody keeps trying on a network, a password from a new browser there mostly has to wait:
  use a passkey, a browser you approved, or another network. Five wrong passwords from one address also stop further passwords
  from it for 15 minutes; passkeys and approved browsers are counted apart. `sudo neo signin unlock` clears these waits and
  stops, which helps once the tries have stopped. It approves no browser.

## Restoring without neod

You need the repository and its password, nothing else. The host has no restic program; restic is the pinned image the installer
pulled. The commands run it as the neo user and ask for the password (it goes through the environment, never on the command line):

```sh
IMAGE=$(sudo grep '^NEO_RESTIC_IMAGE=' /etc/neo/neo.env | cut -d= -f2)
read -rsp 'Repository password: ' RESTIC_PASSWORD; export RESTIC_PASSWORD
REPO=/mnt/neo/<share>/neo-backups/docker      # the folder of the repository, the share mounted
RUN='sudo -E docker run --rm --network none --user "$(id -u neo):$(id -g neo)" -e RESTIC_PASSWORD'

# list the backups of neo (read only, no lock)
eval $RUN -v $REPO:/repo:ro "$IMAGE" -r /repo --no-lock snapshots --tag item:neo

# restore the newest one into a folder neo owns
sudo install -d -o neo -g neo -m 700 /var/tmp/restore
eval $RUN -v $REPO:/repo:ro -v /var/tmp/restore:/restore "$IMAGE" -r /repo --no-lock restore latest --tag item:neo --target /restore
unset RESTIC_PASSWORD
```

On a host without a share mounted, mount it first (`sudo mount -t nfs -o ro,vers=3,nolock <server>:/<export> /mnt/restore-nas`).

The restored tree is `/var/tmp/restore/neo-self/`:

| Folder in the backup | Where it belongs |
|---|---|
| `database/neo.db` | `/var/lib/neo/neo.db` (stop neod first; remove `neo.db-wal` and `neo.db-shm` next to it) |
| `vault-key/secret.key` (and `secret.key.recovery`) | `/var/lib/neo/secret.key` (mode 0600, owner neo) |
| `config/neo.env` | to read only; do not copy it over `/etc/neo/neo.env` |
| `stack-files/projects` | `/srv/stacks` |
| `stack-files/generated` | `/var/lib/neo/stacks` |
| `desktop/wallpaper`, `desktop/icons` | `/var/lib/neo/desktop/wallpaper`, `/var/lib/neo/desktop/icons` |
| `notes-files` | `/var/lib/neo/notes` |
| `memory` | `/var/lib/neo/memory-restored`; neod puts back what is missing when it starts |

A backup with the tag `conversations:apart` has Memory's conversations in an archive of their own. Take the `run:<id>` tag of the
backup you restored, look up the archive with the same id, and unpack it (before `unset RESTIC_PASSWORD`):

```sh
eval $RUN -v $REPO:/repo:ro "$IMAGE" -r /repo --no-lock snapshots --tag part:conversations,of:<id>
sudo install -d -o neo -g neo -m 700 /var/tmp/restore/neo-self/memory
eval $RUN -v $REPO:/repo:ro "$IMAGE" -r /repo --no-lock dump <ID> /conversations.tar | sudo -u neo tar -x -C /var/tmp/restore/neo-self/memory
```

Give everything to the neo user (`sudo chown -R neo:neo <path>`), then `sudo systemctl start neo`.

A database copied by hand keeps its sessions, approved browsers and API tokens. After the start, end them:
`sudo neo sessions revoke` (the sign-ins to apps end with it), `sudo neo device list` and `sudo neo device revoke <id>` for each
browser, and revoke the API tokens in Settings > Keys & tokens and, for the iPhone Shortcut, in Drop > Settings.

### A single stack or volume

The backup of a Docker stack is a snapshot in the same repository, tagged `stack:<name>`. It lists `/data/<volume>` for each
volume and `/data/_project` for the project folder. The repository also holds the snapshots of every other stack and of neod
itself, so `restore latest` without a tag takes the newest snapshot of the **whole repository**, which is usually not the stack's:
`--include` then matches nothing and restic reports `Restored 0 files/dirs`. List the stack's snapshots first and restore by
snapshot ID. The block above ended with `unset RESTIC_PASSWORD`; ask for the password again:

```sh
read -rsp 'Repository password: ' RESTIC_PASSWORD; export RESTIC_PASSWORD
# IMAGE, REPO and RUN are set as above (in the same shell)

# the backups of one stack, newest last; note the ID of the one you want
eval $RUN -v $REPO:/repo:ro "$IMAGE" -r /repo --no-lock snapshots --tag stack:<stack>

# restore that snapshot, and only the volume you need, into a folder neo owns
sudo install -d -o neo -g neo -m 700 /var/tmp/restore
eval $RUN -v $REPO:/repo:ro -v /var/tmp/restore:/restore "$IMAGE" -r /repo --no-lock restore <ID> --target /restore --include /data/<volume>
unset RESTIC_PASSWORD
```

A volume without a name of its own is listed as 64 characters under `/data`. The tags of the snapshot (the `Tags` column) say
which service had it where: `at:<volume>:<container number>:<code>`, the code being the service and the path, base64url encoded.
To read one:

```sh
echo '<code>' | tr -- '-_' '+/' | base64 -d; echo    # prints ["web","/data"]; a complaint about "invalid input" after it is harmless
```

Copy it back into the volume the service has at that path **now** (`docker inspect <container>`, under `Mounts`), which may have
another name than the one in the backup.

The files land under `/var/tmp/restore/data/...`. Check them there, copy what you need back into the volume or the project folder
(with the stack stopped), and remove `/var/tmp/restore`. The container runs as the neo user, not as root: on most NAS shares root
is squashed to `nobody` and could not read the repository. A count of `0 files/dirs` in the last line of restic's output means that
the snapshot does not hold the path: take the ID of another snapshot of the stack, or leave `--include` out to see what it holds.

## Checking that you could do it

A backup you never restored is a hope. Once in a while: Backups › neod › Restore **as a copy**, open the copy in Files, and check
that `database/neo.db`, `vault-key/secret.key` and your stack folders are there. The repository check in Backups › Storage
verifies the data itself.
