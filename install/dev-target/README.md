# Real-host dev target

Env, all optional: `NEO_DEV_TARGET_NAME` container and hostname (default `neo-dev-target`), `NEO_DEV_TARGET_SSH_PORT` sshd port on 127.0.0.1 (default `2222`), `NEO_DEV_TARGET_USER` the login user inside the container (default `user`: uid 1000, passwordless sudo, your key in `~/.ssh/authorized_keys`). The login user is never `neo` (that is the service account the installer creates; `env.sh` refuses `neo` and `root`, and the installer's account guard refuses a login account called `neo`). Changing the user rebuilds the image with `--build-arg LOGIN_USER=...` and recreates a running container whose authorized key is not at the new user's home.

Personal settings: put plain `NAME=value` lines in `install/dev-target/local.env` (git-ignored, never part of the public export), e.g. `NEO_DEV_TARGET_USER=jane`. `env.sh` sources it for `up.sh`, `exec.sh` and `down.sh`; a variable already set in your shell wins over the file. `bash install/dev-target/exec.sh --login <cmd>` runs a command as the login user, `exec.sh -u NAME <cmd>` as another account, plain `exec.sh <cmd>` as root. Tests that run through `pnpm test:real` read the same variables from the environment (not from `local.env`): export them in your shell, or pass them on the command line, when you use non-default values.

The image `neo-dev-target` is shared; `.state/` keys are per checkout, so each git worktree has its own.
Second instance, e.g. in a worktree: `NEO_DEV_TARGET_NAME=neo-dev-a NEO_DEV_TARGET_SSH_PORT=2223 pnpm test:real`
Each instance needs its own name and port. `pnpm test:real` passes the env through to `up.sh` and to vitest.
Remove one with `NEO_DEV_TARGET_NAME=neo-dev-a bash install/dev-target/down.sh`.

Running two instances at once from the same checkout: start each with `up.sh` first, then run vitest for each.
Set `NEO_REUSE_RELEASE=1` on the vitest runs so that only the first build of `dist-release/` for HEAD is used and concurrent runs do not rebuild the same tarball:
`NEO_DEV_TARGET_NAME=neo-dev-a NEO_DEV_TARGET_SSH_PORT=2223 bash install/dev-target/up.sh`, then `NEO_DEV_TARGET_NAME=neo-dev-a NEO_DEV_TARGET_SSH_PORT=2223 NEO_DEV_TARGET=1 NEO_REUSE_RELEASE=1 pnpm exec vitest run --project integration-real`.
A running container whose authorized key differs from `.state/id_ed25519.pub` is recreated by `up.sh`.

## Disk: preflight, cleanup

The Docker Desktop VM disk filled up during phase 2 and made builds and tests fail late. Now:

- `up.sh` (so `pnpm test:real` and `pnpm dev-target:up`) and `install/release/build.sh` run `install/dev-target/preflight.sh` first. It measures the free space of the Docker VM with a throwaway `df` container (no network, no mounts, image already local) and fails in seconds: exit 3 below `NEO_DEV_TARGET_MIN_FREE_GB` (default 20), exit 4 (release builds only) when the Mac disk has under `NEO_MAC_MIN_FREE_GB` (default 5), exit 5 when docker does not answer within 10 s.
- `pnpm dev-target:prune` removes only: stopped containers labelled `neo.dev-target=1` (up.sh sets the label) with their anonymous volumes, and dangling images with that label (the Dockerfile sets it). `--dry-run` lists without removing. `--build-cache` also drops build cache older than 72 h (cache cannot be filtered by owner, so that drops other projects' old cache too). It never runs `docker system prune`, never touches tagged images, named volumes or running containers.
- `down.sh` uses `docker rm -f -v`, so the container's anonymous volumes go with it.
- `install/release/build.sh` keeps the newest 3 tarballs per architecture in `dist-release/` (`NEO_KEEP_RELEASES=1` keeps all).
- `pnpm test:real` warns when `/var/lib/libvirt/images` in the container has under 10 GiB free (`NEO_STRICT_DISK=1` makes it fail).

## Docker in the container

Install stage 72 puts Docker into the target like on a host (the release installs it; `jq` and `ping` come with the image). The inner data roots `/var/lib/docker` and `/var/lib/containerd` are two anonymous volumes of the container (`up.sh`), not the container's overlay layer: dockerd on overlayfs falls back to the `vfs` storage driver, which copies every layer in full and fills the Docker VM disk. They go away with the container (`down.sh` and `prune.sh` use `rm -v`); `pnpm dev-target:down` followed by `pnpm dev-target:up` gives an empty data root again. `pnpm test:real` warns when `/var/lib/docker` has under 4 GiB free (`NEO_STRICT_DISK=1` makes it fail).

The tests never pull images from the internet inside the target. `images.lock` pins `busybox`, `registry` and `restic` by index digest; `bash install/dev-target/seed-images.sh <container>` pulls each one once on the Mac, saves it to `.state/images/` (the Mac disk, git-ignored) and loads it into the inner Docker only when it is missing (`busybox: cached` on the second run). To bump an image: look up the digest (`docker buildx imagetools inspect <repo>:<tag> --format '{{.Manifest.Digest}}'`), edit the line, run the script again.

Docker tests name everything `neo-t-*` or label it `neo.test=1` and remove it again; `tests/integration-real/zz-leftovers.test.ts` (runs last) fails when anything is left. Cleanup never uses `prune`.

## libvirt in the container

The image also has libvirt (`libvirtd` under systemd), QEMU, swtpm and UEFI firmware (OVMF; AAVMF on arm64).
It is arm64 on Apple silicon, so guests run under TCG: there is no `/dev/kvm` and Docker Desktop's kernel has no AppArmor. On an amd64 Linux host the privileged container sees the host's `/dev/kvm`, so the probes use KVM there (untested); results then differ from the TCG ones in speed, not in libvirt's accept/refuse logic.
The libvirt layer adds about 700 MB to the image on arm64 (both `qemu-system-x86` and `qemu-system-arm`), about 140 MB of content on amd64.
The `default` NAT network is defined but not started: `bash install/dev-target/exec.sh virsh net-start default`.
Anything that needs amd64 + KVM or a real bridge has to be checked on the NUC. AppArmor (libvirtd may not open a host watchdog) is proven on a Debian 13 VM with KVM in CI: `.github/workflows/apparmor-proof.yml`, `tests/apparmor-proof/`.
The libvirt spike probes run with `bash install/dev-target/spike/run.sh [NN...]`; they need internet access in the container (Alpine ISO checked against its sha256, `expect` from apt) and write transcripts to `.state/spike/`.
The probes pick the guest architecture from `uname -m` (aarch64: `virt`, AAVMF, `tpm-tis`; x86_64: `q35`, OVMF, `tpm-crb`). `NEO_SPIKE_ARCH=x86_64 NEO_SPIKE_WORK=/var/lib/neo-spike-x86 NEO_SPIKE_OUT=/some/dir bash install/dev-target/spike/run.sh 01 02 04` forces the other architecture on a TCG host: only good for "does the XML define and start".

## In CI

`.github/workflows/real-host.yml` runs the real-host tests on GitHub's arm64 runners (`ubuntu-24.04-arm`; the tests install the arm64 release), in shards split by measured duration (`docs/contributing.md`; the count is set once, in the gate job of the workflow), each on its own runner with its own dev target. One job builds the release once and the shards download it (`NEO_REUSE_RELEASE=1`), another does the same for the output of `tsc -b`. After `up.sh`, `ci-prepare.sh` prints what the runner gave the target and removes `/dev/kvm` inside it (the tests are written for TCG) and switches libvirt's AppArmor driver off when the runner kernel has AppArmor; `ci-collect.sh <folder>` gathers container logs, failed units and the journal of every dev-target container for the artifact of a failed shard. To reproduce one shard's files locally, run just those files (see CLAUDE.md, Tests).
