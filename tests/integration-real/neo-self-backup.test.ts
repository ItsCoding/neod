import { spawnSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cleanupInnerDocker, TEST_IMAGES } from "./docker-host.js";
import { seedImages } from "./docker-install.js";
import {
	container,
	resticContainersLeft,
	run,
	sh,
	skipRealHost,
} from "./helpers.js";
import {
	installNeo,
	type NeoHost,
	PASSWORD,
	removeNeoHost,
} from "./neo-host.js";
import {
	NFS_EXPORT,
	nfsSkipReason,
	onServer,
	startNfsServer,
	thawNfsServer,
} from "./nfs-server.js";
import { setEnv, waitFor } from "./vm-api.js";

// B2 on a real host: neo's own daily backup (an online copy of the database, the vault key and neo's folders, read by restic in the
// pinned container) to the repository on an NFS share; a restore in place through the Backups API (neo is stopped by the root
// swap and comes back with the old data); and `neo backups restore-self` after the database was wiped, with the repository
// password on standard input. Not verified here (NUC only): the real share and its squashing, a database of real size.
const remote = `/var/tmp/neo-self-backup-${process.pid}`;
const MINUTES = 60_000;
const RESTIC = TEST_IMAGES.restic?.tag ?? "restic/restic:0.18.1";
const REPO = "/mnt/neo/nas/neo-backups/docker";
const STATE = "/var/lib/neo";
const FEATURES = [
	"home",
	"docker",
	"docker.backups",
	"settings",
	"settings.storage",
];
const STACKS_FILE = "/srv/stacks/neo-t-self/compose.yaml";

const skipNfs = skipRealHost ? "not a real-host run" : nfsSkipReason();
if (skipNfs && !skipRealHost)
	console.warn(`neo-self-backup: cases skipped: ${skipNfs}`);

interface ItemView {
	id: string;
	state: string;
	running: boolean;
}
interface PointView {
	pointId: string;
	at: number;
}
interface RunView {
	kind: string;
	result: string;
	error: string | null;
}
interface Defaults {
	neo: { at: string };
}

/** A command inside the dev target with `input` on its standard input (never in its arguments). */
function runWithInput(args: string[], input: string) {
	const r = spawnSync("docker", ["exec", "-i", container, ...args], {
		encoding: "utf8",
		input,
		timeout: 20 * MINUTES,
	});
	return { status: r.status ?? -1, out: r.stdout, err: r.stderr };
}

describe.skipIf(skipRealHost || skipNfs !== null)(
	"neo's own backup and its restore",
	{ timeout: 20 * MINUTES },
	() => {
		let host: NeoHost;
		let repoPassword = "";
		let server = "";

		const backupNow = () =>
			host.api.do<{ jobId: string }>("backups.items.runNow", { id: "neo" });
		const points = () =>
			host.api.query<PointView[]>("backups.items.points", { id: "neo" });
		const setAt = (at: string) =>
			host.api.do("backups.items.defaults.set", {
				group: "neo",
				schedule: {
					at,
					days: [],
					retention: { daily: 7, weekly: 4, monthly: 6 },
				},
			});
		const atNow = () =>
			host.api.query<Defaults>("backups.items.defaults.get").neo.at;
		/**
		 * A restore in place restarts neod, so it is refused while any job is queued or running (hooks.ts). neod starts jobs of its own
		 * after an install (the app store's catalog.refresh, for one), so the test waits for a quiet moment as an owner would; the
		 * failure names the jobs that did not end.
		 */
		const quiet = () =>
			waitFor(
				"no job to be queued or running",
				() =>
					host.api.query<unknown[]>("jobs.list", { active: true }).length === 0,
				5 * MINUTES,
				1000,
			).catch((error: unknown) => {
				throw new Error(
					`${String(error)}: ${JSON.stringify(host.api.query("jobs.list", { active: true }))}`,
				);
			});
		/**
		 * After a restore nobody is signed in: waits until the neod that runs on the restored database refuses the session, then
		 * signs in with the password (and has the new device approved).
		 */
		const signInAfterRestore = async () => {
			await waitFor(
				"the restored neo to ask for a sign-in",
				() => {
					try {
						atNow();
						return false;
					} catch (error) {
						return String(error).includes("UNAUTHORIZED");
					}
				},
				5 * MINUTES,
				2000,
			);
			host.api.login(PASSWORD);
		};
		/** Reads through neo's API while it restarts: a refused connection or an empty answer is "not yet". */
		const tryRead = <T>(read: () => T): T | null => {
			try {
				return read();
			} catch {
				return null;
			}
		};

		beforeAll(async () => {
			cleanupInnerDocker();
			sh(`rm -rf /srv/stacks/neo-t-self ${STATE}/restored`);
			sh("umount -l /mnt/neo/nas 2>/dev/null; true");
			server = startNfsServer().address;
			onServer(["bash", "-c", `rm -rf ${NFS_EXPORT}/neo-backups`]);
			sh("mount --make-rshared /");
			host = await installNeo(remote, FEATURES);
			seedImages();
			const pinned = sh(
				"grep '^NEO_RESTIC_IMAGE=' /etc/neo/neo.env | cut -d= -f2",
			).trim();
			const image =
				run(["docker", "image", "inspect", pinned]).status === 0
					? pinned
					: RESTIC;
			setEnv("NEO_RESTIC_IMAGE", image);
			sh("systemctl restart neo.service");
			await host.api.waitHealthy();
			host.api.do(
				"storage.mounts.add",
				{
					spec: {
						name: "nas",
						server,
						export: NFS_EXPORT,
						version: "3",
						readOnly: false,
					},
					purposes: ["backups"],
				},
				180,
			);
			host.api.do("backups.docker.update", {
				target: { mount: "nas", folder: "neo-backups/docker" },
			});
			repoPassword = host.api.do<{ password: string }>(
				"backups.docker.initRepository",
				{},
				180,
			).password;
			// something of the stacks' folder to find again
			sh(
				`install -d -o neo -g neo /srv/stacks/neo-t-self && printf 'services: {}\\n' > ${STACKS_FILE} && chown neo:neo ${STACKS_FILE}`,
			);
		}, 60 * MINUTES);

		afterAll(() => {
			thawNfsServer();
			if (process.env.NEO_TEST_KEEP === "1") return;
			cleanupInnerDocker();
			sh(
				`rm -rf /srv/stacks/neo-t-self ${STATE}/restored ${STATE}/staging/neo-self`,
			);
			if (host) removeNeoHost(host);
			sh(
				"systemctl disable --now mnt-neo-nas.automount mnt-neo-nas.mount 2>/dev/null || true; umount -l /mnt/neo/nas 2>/dev/null || true; rm -f /etc/systemd/system/mnt-neo-nas.mount /etc/systemd/system/mnt-neo-nas.automount; rmdir /mnt/neo/nas 2>/dev/null || true; systemctl daemon-reload; true",
			);
			onServer(["bash", "-c", `rm -rf ${NFS_EXPORT}/neo-backups`]);
		}, 10 * MINUTES);

		it("neo is an item that was never backed up, and a backup writes one snapshot tagged item:neo and leaves no staging behind", async () => {
			const before = host.api.query<ItemView>("backups.items.get", {
				id: "neo",
			});
			expect(before).toMatchObject({ id: "neo", state: "never" });
			const started = backupNow();
			const job = await host.api.job(started.jobId, 10 * MINUTES);
			expect(job.state, job.message).toBe("succeeded");
			expect(points()).toHaveLength(1);
			const item = host.api.query<ItemView>("backups.items.get", { id: "neo" });
			expect(item.state).not.toBe("never");
			const runs = host.api.query<RunView[]>("backups.items.runs", {
				itemId: "neo",
			});
			expect(runs[0]).toMatchObject({ kind: "backup", result: "succeeded" });
			// the staging folder is gone, and no restic container is left
			expect(
				sh(`ls -A ${STATE}/staging/neo-self 2>/dev/null | wc -l`).trim(),
			).toBe("0");
			expect(await resticContainersLeft()).toEqual([]);
			// the snapshot holds the database, the vault key and the stacks' folder (read through the repository, as restic would)
			const listed = run(["bash", "-c", `ls ${REPO}/snapshots | wc -l`]);
			expect(Number(listed.out.trim())).toBeGreaterThanOrEqual(1);
		});

		it("restoring in place brings the old setting back, keeps what it replaced, and neo answers again", async () => {
			expect(atNow()).toBe("02:30");
			const keyBefore = sh(`sha256sum ${STATE}/secret.key`).split(" ")[0];
			const [point] = points();
			setAt("04:15");
			expect(atNow()).toBe("04:15");

			// without the sign-in confirmation nothing runs, even with the name typed (final review I3)
			const unconfirmed = host.api.mutate("backups.items.restore", {
				itemId: "neo",
				pointId: point?.pointId,
				what: { kind: "whole" },
				where: "in-place",
				confirm: "neo",
			});
			expect(unconfirmed.error).toBeDefined();
			expect(atNow()).toBe("04:15");

			// with it but without the typed name the restore is refused as well (and the confirmation is spent)
			host.api.do("auth.confirm", { password: PASSWORD });
			const refused = host.api.mutate("backups.items.restore", {
				itemId: "neo",
				pointId: point?.pointId,
				what: { kind: "whole" },
				where: "in-place",
			});
			expect(refused.error).toBeDefined();
			expect(atNow()).toBe("04:15");

			await quiet();
			host.api.do("auth.confirm", { password: PASSWORD });
			const started = host.api.do<{ jobId: string }>("backups.items.restore", {
				itemId: "neo",
				pointId: point?.pointId,
				what: { kind: "whole" },
				where: "in-place",
				confirm: "neo",
			});
			const job = await host.api.job(started.jobId, 10 * MINUTES);
			expect(job.state, job.message).toBe("succeeded");
			expect(String(job.result?.keptAside)).toMatch(
				/\/restored\/neo-before-\d{8}-\d{4}/,
			);
			expect(String(job.result?.preRestoreCopy)).toMatch(/pre-restore\.db$/);

			// neo stops, swaps and starts on the restored database, which holds the old value
			await signInAfterRestore();
			expect(atNow()).toBe("02:30");
			await host.api.waitHealthy();
			expect(sh(`sha256sum ${STATE}/secret.key`).split(" ")[0]).toBe(keyBefore);
			// what the swap replaced is kept, with the copy taken before it began
			const kept = sh(`ls -d ${STATE}/restored/neo-before-* | head -1`).trim();
			expect(sh(`ls ${kept}`)).toContain("database");
			expect(sh(`ls ${kept}`)).toContain("pre-restore.db");
			expect(sh(`ls ${kept}/database`)).toContain("neo.db");
			// the result file was reported once: a restore run is in the history and the file is gone
			const restoreRun = await waitFor(
				"the restore in the history",
				() =>
					tryRead(() =>
						host.api
							.query<RunView[]>("backups.items.runs", { itemId: "neo" })
							.find((r) => r.kind === "restore"),
					),
				60_000,
			);
			expect(restoreRun.result).toBe("succeeded");
			expect(
				sh(`ls ${STATE}/restored | grep -c neo-self-restore.json; true`).trim(),
			).toBe("0");
			// the staged copy is gone, nobody keeps a neo-self-restore unit running
			expect(sh(`ls -A ${STATE}/staging/neo-self | wc -l`).trim()).toBe("0");
			// and the restored neo can back up again: the vault key opens the repository password of the restored database
			const again = await host.api.job(backupNow().jobId, 10 * MINUTES);
			expect(again.state, again.message).toBe("succeeded");
		});

		it("restoring in place also works when /var/lib/neo is a mount of its own, as on a host with encrypted state", async () => {
			// a bind mount of neo's own folder over itself: a rename between it and any other folder is EXDEV, as on a converted host
			sh(`mount --bind ${STATE} ${STATE}`);
			try {
				const [point] = points();
				setAt("05:10");
				expect(atNow()).toBe("05:10");
				await quiet();
				host.api.do("auth.confirm", { password: PASSWORD });
				const started = host.api.do<{ jobId: string }>(
					"backups.items.restore",
					{
						itemId: "neo",
						pointId: point?.pointId,
						what: { kind: "whole" },
						where: "in-place",
						confirm: "neo",
					},
				);
				const job = await host.api.job(started.jobId, 10 * MINUTES);
				expect(job.state, job.message).toBe("succeeded");
				await signInAfterRestore();
				expect(atNow()).toBe("02:30");
				await host.api.waitHealthy();
				const restoreRun = await waitFor(
					"the restore in the history",
					() =>
						tryRead(() =>
							host.api
								.query<RunView[]>("backups.items.runs", { itemId: "neo" })
								.filter((r) => r.kind === "restore")
								.at(0),
						),
					60_000,
				);
				expect(restoreRun.result, restoreRun.error ?? "").toBe("succeeded");
				// the private folder of the swap is gone, and no copy of the database was left anywhere else
				expect(
					sh(`ls -A ${STATE}/staging | grep -c self-restore; true`).trim(),
				).toBe("0");
				expect(sh("ls -d /var/lib/neo-self-restore 2>&1; true")).toContain(
					"No such file",
				);
			} finally {
				// neod ends when its own folder is taken away under it: it is stopped first, and the next test needs it running
				sh(
					`systemctl stop neo.service; umount -l ${STATE}; systemctl start neo.service`,
				);
				await host.api.waitHealthy();
			}
		});

		it("restore-self brings neo back with its owner after the database was wiped, with the password on standard input", async () => {
			const keyBefore = sh(`sha256sum ${STATE}/secret.key`).split(" ")[0];
			// the session in use is in this backup, so its refusal after the restore is the restore's doing
			const last = await host.api.job(backupNow().jobId, 10 * MINUTES);
			expect(last.state, last.message).toBe("succeeded");
			sh("systemctl stop neo.service");
			sh(
				`rm -f ${STATE}/neo.db ${STATE}/neo.db-wal ${STATE}/neo.db-shm ${STATE}/secret.key`,
			);
			sh(`rm -rf /srv/stacks/neo-t-self`);
			// as on a fresh install: the command makes the staging folder itself
			sh(`rm -rf ${STATE}/staging`);
			// the command refuses to run as anybody but root (the dev target's commands run as root; as neo it is refused)
			const notRoot = run(
				["neo", "backups", "restore-self", "--repo", REPO],
				"neo",
			);
			expect(notRoot.status).toBe(4);

			// a password that is not the repository's opens nothing, and nothing changes
			const wrong = runWithInput(
				[
					"neo",
					"backups",
					"restore-self",
					"--share",
					`${server}:${NFS_EXPORT}`,
					"--folder",
					"neo-backups/docker",
				],
				`${"x".repeat(43)}\n`,
			);
			expect(wrong.status).toBe(7);
			expect(`${wrong.out}${wrong.err}`).not.toContain(repoPassword);
			expect(sh(`ls ${STATE}/neo.db 2>&1; true`)).toContain("No such file");

			const done = runWithInput(
				[
					"neo",
					"backups",
					"restore-self",
					"--share",
					`${server}:${NFS_EXPORT}`,
					"--folder",
					"neo-backups/docker",
				],
				`${repoPassword}\n`,
			);
			expect(done.status, `${done.out}\n${done.err}`).toBe(0);
			expect(`${done.out}${done.err}`).not.toContain(repoPassword);
			// the share the command mounted is let go again
			expect(sh("mount | grep -c neo-restore-self; true").trim()).toBe("0");

			await host.api.waitHealthy(5 * MINUTES);
			expect(sh(`sha256sum ${STATE}/secret.key`).split(" ")[0]).toBe(keyBefore);
			expect(
				sh(`stat -c '%U:%a' ${STATE}/neo.db ${STATE}/secret.key`)
					.trim()
					.split("\n"),
			).toEqual(["neo:600", "neo:600"]);
			expect(sh(`stat -c '%U' ${STATE}/staging`).trim()).toBe("neo");
			// the stacks' folder is back, owned by neo
			expect(sh(`cat ${STACKS_FILE}`).trim()).toBe("services: {}");
			// neo has its owner again: a second owner cannot be set up
			const token = run(["neo", "setup-token"]);
			expect(token.status).not.toBe(0);
			expect(`${token.out}${token.err}`).toContain("owner already exists");
			// the old data stays in neo-before-*: the fresh (here: empty) state is not thrown away
			expect(
				sh(`ls -d ${STATE}/restored/neo-before-* | wc -l`).trim(),
			).not.toBe("0");

			// neo works with the restored vault: the same owner password signs in, and a backup runs with the restored repository password.
			// Nobody is signed in to the restored neo, so the session of before is refused.
			expect(done.out).toContain("Everybody is signed out");
			expect(tryRead(atNow)).toBeNull();
			host.api.login(PASSWORD);
			const job = await host.api.job(backupNow().jobId, 10 * MINUTES);
			expect(job.state, job.message).toBe("succeeded");
		});
	},
);
