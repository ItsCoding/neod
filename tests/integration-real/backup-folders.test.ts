import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cleanupInnerDocker, TEST_IMAGES } from "./docker-host.js";
import { seedImages } from "./docker-install.js";
import { run, sh, skipRealHost } from "./helpers.js";
import { installNeo, type NeoHost, removeNeoHost } from "./neo-host.js";
import {
	NFS_EXPORT,
	nfsSkipReason,
	onServer,
	startNfsServer,
	thawNfsServer,
} from "./nfs-server.js";
import { setEnv } from "./vm-api.js";

// B1 on a real host: a host-folder backup item (restic in the pinned container reads the folder through a bind mount, one file
// system only, as root) to the repository on an NFS share, through the running neo.service and the `backups.items.*` API.
// The folder is made by the test (`/srv/neo-t-folders`); restore comes back as a copy in neo's restore area and in place with the
// current content moved aside. Not verified here (NUC only): folders of a real size, the real share and its squashing.
const remote = `/var/tmp/neo-backup-folders-${process.pid}`;
const MINUTES = 60_000;
const RESTIC = TEST_IMAGES.restic?.tag ?? "restic/restic:0.18.1";
const SHARE = "/mnt/neo/nas";
const FOLDER = "/srv/neo-t-folders";
const RESTORED = "/var/lib/neo/restored";
const FEATURES = [
	"home",
	"docker",
	"docker.backups",
	"settings",
	"settings.storage",
];

const skipNfs = skipRealHost ? "not a real-host run" : nfsSkipReason();
if (skipNfs && !skipRealHost)
	console.warn(`backup-folders: cases skipped: ${skipNfs}`);

interface ItemView {
	id: string;
	name: string;
	state: string;
	running: boolean;
}
interface PointView {
	pointId: string;
	at: number;
}
interface RunView {
	result: string;
	trigger: string;
	error: string | null;
}

describe.skipIf(skipRealHost || skipNfs !== null)(
	"host folder backup items on a mounted share",
	{ timeout: 10 * MINUTES },
	() => {
		let host: NeoHost;
		let id = "";
		const NAME = "Test folders";

		const backupNow = () =>
			host.api.do<{ jobId: string }>("backups.items.runNow", { id });
		const points = () =>
			host.api.query<PointView[]>("backups.items.points", { id });
		const item = () => host.api.query<ItemView>("backups.items.get", { id });
		const restoreBody = (over: Record<string, unknown>) => ({
			itemId: id,
			what: { kind: "whole" },
			...over,
		});
		const restore = (over: Record<string, unknown>) =>
			host.api.mutate("backups.items.restore", restoreBody(over));
		const restoreJob = (over: Record<string, unknown>) =>
			host.api.do<{ jobId: string }>(
				"backups.items.restore",
				restoreBody(over),
			);

		beforeAll(async () => {
			cleanupInnerDocker();
			sh(`rm -rf ${FOLDER} ${RESTORED}`);
			sh(`umount -l ${SHARE} 2>/dev/null; true`);
			const server = startNfsServer().address;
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
			host.api.do("backups.docker.initRepository", {}, 180);
			sh(`mkdir -p ${FOLDER}/sub && echo v1 > ${FOLDER}/a.txt`);
			sh(`echo deep > ${FOLDER}/sub/b.txt`);
		}, 60 * MINUTES);

		afterAll(() => {
			thawNfsServer();
			if (process.env.NEO_TEST_KEEP === "1") return;
			cleanupInnerDocker();
			sh(`rm -rf ${FOLDER} ${RESTORED}`);
			if (host) removeNeoHost(host);
			sh(
				"systemctl disable --now mnt-neo-nas.automount mnt-neo-nas.mount 2>/dev/null || true; umount -l /mnt/neo/nas 2>/dev/null || true; rm -f /etc/systemd/system/mnt-neo-nas.mount /etc/systemd/system/mnt-neo-nas.automount; rmdir /mnt/neo/nas 2>/dev/null || true; systemctl daemon-reload; true",
			);
			onServer(["bash", "-c", `rm -rf ${NFS_EXPORT}/neo-backups`]);
		}, 10 * MINUTES);

		it("folders of the system itself are refused, a normal one is made as an item that was never backed up", () => {
			for (const path of ["/proc", "/var/lib/neo", "/etc/neo", "/tmp"]) {
				const answer = host.api.mutate("backups.items.folders.create", {
					name: "bad",
					config: { kind: "host-folders", paths: [path], excludes: [] },
				});
				expect(answer.error, path).toBeDefined();
			}
			const made = host.api.do<ItemView>("backups.items.folders.create", {
				name: NAME,
				config: { kind: "host-folders", paths: [FOLDER], excludes: [] },
			});
			id = made.id;
			expect(made).toMatchObject({ name: NAME, state: "never" });
			expect(id).toMatch(/^fld-/);
		});

		it("a backup writes a snapshot tagged with the item, and the item is protected", async () => {
			const started = backupNow();
			const job = await host.api.job(started.jobId, 5 * MINUTES);
			expect(job.state, job.message).toBe("succeeded");
			expect(item().state).not.toBe("never");
			expect(points()).toHaveLength(1);
			const runs = host.api.query<RunView[]>("backups.items.runs", {
				itemId: id,
			});
			expect(runs[0]).toMatchObject({ result: "succeeded", trigger: "manual" });
			// no restic container is left behind
			expect(
				run(["docker", "ps", "-aq", "--filter", "label=dev.neo.backup=1"])
					.out.split("\n")
					.filter(Boolean),
			).toEqual([]);
		});

		it("a restore as a copy lands in neo's restore area and leaves the folder alone", async () => {
			sh(`echo v2 > ${FOLDER}/a.txt`);
			const [point] = points();
			const started = restoreJob({ pointId: point?.pointId, where: "copy" });
			const job = await host.api.job(started.jobId, 5 * MINUTES);
			expect(job.state, job.message).toBe("succeeded");
			const copy = sh(`find ${RESTORED} -path '*${FOLDER}/a.txt'`).trim();
			expect(copy).not.toBe("");
			expect(sh(`cat ${copy}`).trim()).toBe("v1");
			expect(sh(`cat ${FOLDER}/a.txt`).trim()).toBe("v2");
		});

		it("restoring in place needs the item's name; with it the old content is kept aside", async () => {
			const [point] = points();
			const refused = restore({
				pointId: point?.pointId,
				where: "in-place",
				confirm: "test folders",
			});
			expect(refused.error).toBeDefined();
			expect(sh(`cat ${FOLDER}/a.txt`).trim()).toBe("v2");
			const started = restoreJob({
				pointId: point?.pointId,
				where: "in-place",
				confirm: NAME,
			});
			const job = await host.api.job(started.jobId, 5 * MINUTES);
			expect(job.state, job.message).toBe("succeeded");
			expect(sh(`cat ${FOLDER}/a.txt`).trim()).toBe("v1");
			expect(sh(`cat ${FOLDER}/sub/b.txt`).trim()).toBe("deep");
			// the old content was renamed into a hidden folder of the folder itself (one file system, no copy and delete)
			expect(String(job.result?.keptAside)).toMatch(
				new RegExp(`^${FOLDER}/\\.neo-before-restore-\\d{8}-\\d{4}$`),
			);
			const before = sh(
				`find ${FOLDER} -path '*/.neo-before-restore-*/a.txt'`,
			).trim();
			expect(before).not.toBe("");
			expect(sh(`cat ${before}`).trim()).toBe("v2");
		});

		it("a folder with a drive mounted inside is not restored in place, and nothing is moved", async () => {
			// a tmpfs stands for the drive: another file system below the folder
			sh(`mkdir -p ${FOLDER}/usb && mount -t tmpfs tmpfs ${FOLDER}/usb`);
			sh(`echo drive > ${FOLDER}/usb/movie.mkv`);
			try {
				const [point] = points();
				const started = restoreJob({
					pointId: point?.pointId,
					where: "in-place",
					confirm: NAME,
				});
				const job = await host.api.job(started.jobId, 5 * MINUTES);
				expect(job.state).toBe("failed");
				expect(job.message).toMatch(/mount point/);
				expect(job.message).toMatch(/as a copy/);
				expect(sh(`cat ${FOLDER}/usb/movie.mkv`).trim()).toBe("drive");
				expect(sh(`cat ${FOLDER}/a.txt`).trim()).toBe("v1");
				// no second hidden folder: only the one of the restore before this one
				expect(
					sh(`ls -A ${FOLDER}`)
						.split("\n")
						.filter((n) => n.startsWith(".neo-before-restore-")),
				).toHaveLength(1);
			} finally {
				sh(`umount ${FOLDER}/usb; rmdir ${FOLDER}/usb`);
			}
		});
	},
);
