import { existsSync } from "node:fs";
import { join } from "node:path";
import { MOUNT_ROOT } from "@neo/shared";
import { resticPasswordOf, shareMounted } from "./recovery-host.js";

// `neo-unlock conversion-check` (docs/superpowers/specs/2026-11-26-state-encryption-design.md, 5 and 7): the conversion refuses to start until
// the Docker backup repository is ready, because a host with the state lock never writes a plain folder for VM backups and exports, and
// because the header backup of the volume goes to the same share. Run by install/tools/state-lock/prepare-usb.sh on the host that is
// still running; the answer is recorded as REPO_READY in conversion.env and phase 2 refuses without it.
// It reads neo's database and vault (root, read only) and looks at the share; it does not talk to restic or Docker.

export interface ConversionCheckDeps {
	/** The Docker backup settings, or null when the database cannot be read. */
	settings: () => Promise<{
		target: { mount: string; folder: string } | null;
		initialised: boolean;
	} | null>;
	/** Whether the share is mounted right now (the automount looked at first). */
	mounted: (mount: string) => Promise<boolean>;
	/** Whether the restic password is in neo's vault. */
	passwordPresent: () => Promise<boolean>;
	/** Docker's images are on a data disk, or their copy from before that still lies on the root. */
	dockerStoreMoved: () => Promise<boolean>;
}

/** What is missing before the conversion may start; an empty list means the repository is ready. */
export async function conversionProblems(
	d: ConversionCheckDeps,
): Promise<string[]> {
	const s = await d.settings();
	if (s === null)
		return [
			"neod's backup settings could not be read (is the database readable by root, and is this a neod host?)",
		];
	if (s.target === null)
		return [
			"there is no backup target: set up the Docker backups (Backups > Docker) so that the repository exists before the conversion",
		];
	const problems: string[] = [];
	if (!s.initialised)
		problems.push(
			`the backup repository on ${s.target.mount} is not set up (initialised) yet`,
		);
	if (!(await d.mounted(s.target.mount)))
		problems.push(
			`the backup share ${s.target.mount} is not mounted right now (the header backup and the VM backups go there)`,
		);
	if (!(await d.passwordPresent()))
		problems.push(
			"the backup repository password is not in neod's vault, so the recovery kit could not show it",
		);
	// the copy is no folder of binds.list: it would stay readable on the root, and the images on the disk are not converted
	if (await d.dockerStoreMoved())
		problems.push(
			"Docker's images are on a data disk, or their old copy is still on this disk: move them back to the system disk and delete the old copy first (Disk > Drives)",
		);
	return problems;
}

export interface RealConversionCheckOptions {
	dbPath: string;
	keyPath: string;
	/** Where neo's shares are mounted (a test's folder); default MOUNT_ROOT. */
	mountRoot?: string;
	/** Whether a path is a mounted network share (a test's stand-in); default `shareMounted`. */
	mountedAt?: (path: string) => Promise<boolean>;
	/** Whether something is at a path (a test's stand-in). */
	exists?: (path: string) => boolean;
}

/** What decides that containerd waits for a data disk: the unit beside it can be left over from a move back that was cut off. */
const DOCKER_ON_DATA_DISK =
	"/etc/systemd/system/containerd.service.d/60-neo-docker-store.conf";
const DOCKER_OLD_COPIES = [
	"/var/lib/containerd.neo-old",
	"/var/lib/containerd.neo-older",
];

export function realConversionCheckDeps(
	o: RealConversionCheckOptions,
): ConversionCheckDeps {
	return {
		settings: async () => {
			let close: (() => void) | undefined;
			try {
				// loaded when needed: a native module that does not load must not stop `neo-unlock` itself
				const { openDb } = await import("../db/open.js");
				const { readDockerBackup } = await import(
					"../backups/docker/settings.js"
				);
				const db = openDb(o.dbPath);
				close = () => db.$client.close();
				const stored = readDockerBackup(db);
				return { target: stored.target, initialised: stored.initialised };
			} catch {
				return null;
			} finally {
				close?.();
			}
		},
		// the settings name the share (`secretshare`), the mount is a folder below MOUNT_ROOT: the first dry run on a real host found that the bare
		// name was looked at, so a mounted share always counted as not mounted (E3b, bug 1)
		mounted: (mount) =>
			(o.mountedAt ?? shareMounted)(join(o.mountRoot ?? MOUNT_ROOT, mount)),
		passwordPresent: async () =>
			(await resticPasswordOf(o.dbPath, o.keyPath)) !== null,
		dockerStoreMoved: async () =>
			[DOCKER_ON_DATA_DISK, ...DOCKER_OLD_COPIES].some(o.exists ?? existsSync),
	};
}
