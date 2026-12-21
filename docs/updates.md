# Updating neod

Settings > Updates > neod looks at the project's releases on GitHub and installs a new one when you click Update now. You can also
upload a build file yourself. For the way a release is made and signed, see `docs/releasing.md` (written for maintainers); for what
the check sends out, see `docs/outside-connections.md`.

## Channels

A host follows one channel: **Release** (the default), **Beta** or **Nightly**. Beta also takes releases, and Nightly takes all
three. Moving to a less stable channel asks you to confirm. neod stays on the version it runs when the channel's newest build is
older; it never goes down by itself.

## How keys work

neod installs only a build that is signed with a key this host trusts. There is no way to install an unsigned build, and no
"install anyway" button: a build whose signature does not match, or that was signed with a key the host does not know, is refused and
its notes are not shown.

- **The keys come with the release.** Two public keys are in every release: the release key (any channel) and a nightly key (valid
  for the Nightly channel only). The host keeps them in `/usr/local/lib/neo/update/keys/`, owned by root. Each update replaces them
  with the keys of the release it installs, so keys can be changed from one release to the next (a new key is shipped first, and
  the old one is dropped in a later release).
- **neod cannot add a key.** The Updates page has no place to paste one, and neither the panel nor an API token can add one. A key
  of your own, for example for a build you made on your own machine, is trusted only when someone with root on the host puts the
  public key file in `/etc/neo/update-keys.d/`. A build signed with it can then be uploaded (channel `local`); it is never offered
  by the feed.
- **Look at the keys on the host:** `sudo neo update keys` lists the keys this host trusts.
- **The root helper checks again.** After neod has checked the signature, the version rules and the file hashes, the helper checks
  everything once more on a root-owned copy before anything is unpacked.

## If an update does not stay up

After the switch the new release must answer on its health check. If it does not, the previous release comes back by itself and the
page says the update was undone and why. The database is put back from the copy made before the update only when the new release
had other database migrations than the old one; otherwise the database is left as it is, and the page says which. If going back
fails too, the page shows the command to run on the host: `sudo neo update rollback <version>` (with `--with-db` when the update
migrated the database).

**Roll back** on the page goes back to the release the last update left, and asks you to type the version.

## When the browser update cannot be used

If no trusted key is left, or the update itself is broken, extract a release you checked by hand (compare its signature on another
machine with `minisign -V`, see `docs/releasing.md`) and run its `install/install.sh` as root. That path needs no key and no neod; see
`install/README.md` (Upgrade).
