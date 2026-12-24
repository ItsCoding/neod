import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { STDIN_ON_FD3 } from "../../apps/server/src/backups/browse/stream.js";
import { stdinBackupArgs } from "../../apps/server/src/backups/vm-stream.js";
import { minimalSpec } from "../../packages/host/src/contract/vm.contract.js";
import { TEST_IMAGES } from "./docker-host.js";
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
import { setEnv, waitFor } from "./vm-api.js";
import { realFixture, rootVirsh } from "./vm-host.js";

// VM backups without a local copy (the stream route) on a real host, through the running neo.service: the disks of a running
// machine go from the pool straight into the restic repository on an NFS share, are verified and restored from there, and a
// backup that is killed or cancelled on the way leaves no layer, no half backup and loses nothing the machine wrote. The first
// case proves, with the pinned restic image itself, what the route rests on: restic keeps no snapshot of input that ended early.
// The machines here boot nothing: what a guest writes is written through QEMU (`qemu-io` on the disk's device).
// Not verified here (NUC only): a guest that writes on its own, KVM speed, a NAS that goes away.
const remote = `/var/tmp/neo-vm-stream-${process.pid}`;
const MINUTES = 60_000;
const RESTIC = TEST_IMAGES.restic?.tag ?? "restic/restic:0.18.1";
const FEATURES = [
	"home",
	"machines",
	"machines.backups",
	"docker",
	"docker.backups",
	"settings",
	"settings.storage",
	"settings.backups",
];
const SHARE = "/mnt/neo/nas";
const REPO = `${SHARE}/neo-backups/docker`;
const POOL = "/var/lib/libvirt/images/neo-vms";
const KEEP = "/var/tmp/sv-keep";
const ENV_FILE = "/var/tmp/sv-restic.env";
const POLL = "/var/tmp/sv-poll";
const PROOF = "/var/tmp/sv-proof";
/**
 * Stands before /usr/bin/virsh on the PATH of neo.service and of neod's job units while a case holds a backup back with it:
 * both of them run it, so also for every look at a disk's header.
 */
const SHIM = "/usr/local/bin/virsh";
/** Armed by the test: the shim then holds the next call it is written for, the snapshot call or the reading of a disk. */
const ARM = "/var/lib/neo/sv-arm";
/** Made by the shim when it holds a call; the call goes on when this is gone. */
const WANT = "/var/lib/neo/sv-want";
/**
 * What restic gets of a held disk before the rest is kept back: more than the pipes in between can take, and more than a
 * look at the header takes (2 MiB). So only a reader of the whole disk gets this far, and only that one is held.
 */
const SENT_FIRST = 8 * 2 ** 20;
const ALIVE = "/var/tmp/sv-alive";
/** A disk's content written out, to hash it. */
const VIEW = "/var/tmp/sv-view.raw";
/** What the staging folder may hold while disks of 48 MiB each are backed up: the head only. */
const STAGING_LIMIT = 16 * 2 ** 20;

const skipNfs = skipRealHost ? "not a real-host run" : nfsSkipReason();
if (skipNfs && !skipRealHost)
	console.warn(`vm-backup-stream: cases skipped: ${skipNfs}`);

interface Row {
	id: string;
	state: string;
	consistent: string | null;
	verifiedAt: number | null;
	message: string | null;
}
interface Snapshot {
	id: string;
	tags: string[];
}

/** A word of a shell script, whatever it holds. */
const quote = (word: string): string => `'${word.replaceAll("'", "'\\''")}'`;

describe.skipIf(skipRealHost || skipNfs !== null)(
	"vm backups that are streamed into the repository",
	{ timeout: 10 * MINUTES },
	() => {
		let host: NeoHost;
		let image = "";
		/** The first good backup of the machine, and the SHA-256 of its two disks as they were then. */
		const first = { id: "", sha: {} as Record<string, string> };

		const api = () => host.api;
		const domainState = (name: string) =>
			rootVirsh(["domstate", "--domain", name]).out.trim();
		const disks = (name: string, ...flags: string[]) => {
			const out: Record<string, string> = {};
			for (const line of rootVirsh([
				"domblklist",
				"--domain",
				name,
				...flags,
			]).out.split("\n")) {
				const [target, path] = line.trim().split(/\s+/);
				if (path?.startsWith("/") && target) out[target] = path;
			}
			return out;
		};
		const poolFiles = () => sh(`ls -1 ${POOL}`).split("\n").filter(Boolean);
		const layers = () => poolFiles().filter((f) => f.includes(".neo-bk-"));
		const fileSha = (path: string) =>
			sh(`sha256sum ${path}`).split(" ")[0] ?? "";

		/** Looks every 200 ms at the pool and the staging folder until it is stopped. */
		function watch() {
			sh(
				`rm -f ${POLL}.log; touch ${POLL}; setsid bash -c 'while [ -e ${POLL} ]; do ls -1 ${POOL} | sed "s/^/pool /" >> ${POLL}.log; echo "staging $(du -sb /var/lib/neo/staging 2>/dev/null | cut -f1)" >> ${POLL}.log; sleep 0.2; done' >/dev/null 2>&1 &`,
			);
			return () => {
				sh(`rm -f ${POLL}`);
				const lines = sh(`sleep 0.5; cat ${POLL}.log`).split("\n");
				return {
					files: new Set(
						lines.filter((l) => l.startsWith("pool ")).map((l) => l.slice(5)),
					),
					stagingPeak: Math.max(
						0,
						...lines
							.filter((l) => l.startsWith("staging "))
							.map((l) => Number(l.slice(8)) || 0),
					),
				};
			};
		}

		/** restic in its image on the repository of the share, read only. */
		const restic = (args: string) =>
			sh(
				`docker run --rm --network none --user "$(id -u neo):$(id -g neo)" --env-file ${ENV_FILE} -v ${REPO}:/repo:ro ${image} --repo /repo --no-lock --no-cache ${args}`,
			);
		const snapshotsOf = (backupId: string): Snapshot[] =>
			(
				JSON.parse(restic("snapshots --json")) as {
					id: string;
					tags?: string[];
				}[]
			)
				.map((s) => ({ id: s.id, tags: s.tags ?? [] }))
				.filter((s) => s.tags.includes(`backup:${backupId}`));

		async function backUp(name: string): Promise<Row> {
			const started = api().do<{ backupId: string; jobId: string }>(
				"backups.machine.run",
				{ name },
				120,
			);
			const job = await api().job(started.jobId, 8 * MINUTES);
			expect(job.state, job.message).toBe("succeeded");
			return api().query<Row>("backups.get", { id: started.backupId });
		}

		async function restore(input: Record<string, unknown>) {
			const started = api().do<{ jobId: string }>(
				"backups.restore",
				{ opId: api().opId(), ...input },
				120,
			);
			const job = await api().job(started.jobId, 8 * MINUTES);
			expect(job.state, job.message).toBe("succeeded");
		}

		async function start(name: string) {
			api().do("machines.power", { name, action: "start", opId: api().opId() });
			await waitFor(
				`${name} running`,
				() => domainState(name) === "running" || null,
				3 * MINUTES,
				1000,
			);
		}

		const forceOff = async (name: string) => {
			rootVirsh(["destroy", "--domain", name]);
			await waitFor(
				`${name} off`,
				() => domainState(name) === "shut off" || null,
				MINUTES,
				500,
			);
		};

		/** A qcow2 disk of 256 MiB with 48 MiB of data, in the pool. */
		const fill = (volume: string) =>
			sh(
				`head -c 48M /dev/urandom > /var/tmp/sv.raw && truncate -s 256M /var/tmp/sv.raw && qemu-img convert -f raw -O qcow2 /var/tmp/sv.raw ${POOL}/${volume} && rm -f /var/tmp/sv.raw`,
			);

		/** A machine that boots nothing, with `count` filled disks. */
		async function machine(name: string, count: number) {
			const { driver } = await realFixture();
			const base = minimalSpec(name, await driver.capabilities());
			const spec = {
				...base,
				disks: ["vda", "vdb"].slice(0, count).map((target) => ({
					target,
					bus: "virtio" as const,
					pool: "neo-vms" as const,
					volume: `${name}-${target}.qcow2`,
					format: "qcow2" as const,
				})),
			};
			for (const disk of spec.disks) {
				const made = rootVirsh([
					"vol-create-as",
					"--pool",
					"neo-vms",
					"--name",
					disk.volume,
					"--capacity",
					"256M",
					"--format",
					"qcow2",
				]);
				if (made.status !== 0) throw new Error(made.out);
				fill(disk.volume);
			}
			rootVirsh(["pool-refresh", "--pool", "neo-vms"]);
			await driver.define(spec);
		}

		/**
		 * `qemu-io` on a disk of the running `sv-a`, through its device as a guest's requests go. What `qemu-io` reports, also a
		 * write that failed, goes to QEMU's own output and not to the monitor (QEMU 10.0, `qemu-io-cmds.c`): the answer here is
		 * empty unless the command did not run at all. Whether bytes arrived is therefore only ever read from the files.
		 */
		const inGuest = (target: "vda" | "vdb", command: string) => {
			const said = rootVirsh([
				"qemu-monitor-command",
				"sv-a",
				"--hmp",
				`qemu-io -d /machine/peripheral/virtio-disk${target === "vda" ? 0 : 1}/virtio-backend "${command}"`,
			]);
			return [said.status, said.out.trim()];
		};
		/** The bytes read through a disk's file (and what it leans on) by the `qemu-io` tool, which prints what it finds. */
		const fileHolds = (
			path: string,
			pattern: string,
			at = "1M",
			length = "64k",
		) => {
			const out = sh(
				`qemu-io -r -U -f qcow2 -c 'read -P ${pattern} ${at} ${length}' ${path}`,
			);
			expect(out).toMatch(/^read (\d+)\/\1 bytes/m);
			expect(out).not.toContain("Pattern verification failed");
		};
		/** Writes into the running machine, flushes, and reads it back from the file the machine runs on. */
		const guestWrites = (
			target: "vda" | "vdb",
			pattern: string,
			at = "1M",
			length = "64k",
		) => {
			expect(inGuest(target, `write -P ${pattern} ${at} ${length}`)).toEqual([
				0,
				"",
			]);
			expect(inGuest(target, "flush")).toEqual([0, ""]);
			fileHolds(disks("sv-a")[target] as string, pattern, at, length);
		};
		/** SHA-256 of all a disk holds, read through its file and what that leans on. */
		const content = (path: string) => {
			sh(`qemu-img convert -U -f qcow2 -O raw ${path} ${VIEW}`);
			const sum = fileSha(VIEW);
			sh(`rm -f ${VIEW}`);
			return sum;
		};
		/** What both disks of `sv-a` hold now. A machine that runs flushes first. */
		const contents = () => {
			if (domainState("sv-a") === "running")
				for (const target of ["vda", "vdb"] as const)
					expect(inGuest(target, "flush")).toEqual([0, ""]);
			const now = disks("sv-a");
			return {
				vda: content(now.vda as string),
				vdb: content(now.vdb as string),
			};
		};
		const definitionOf = (name: string) =>
			rootVirsh(["dumpxml", "--domain", name, "--inactive", "--security-info"])
				.out;
		const marked = () =>
			rootVirsh(["dumpxml", "--domain", "sv-a", "--inactive"]).out.includes(
				"urn:neod:backup-merge",
			);

		/**
		 * Starts a backup of `sv-a` and holds it while a disk is being sent: the machine is on its layers. An upload is over
		 * in a second or two, so it is not left to luck to catch one: the job's virsh hands over the first part of the first
		 * disk and keeps the rest while `WANT` is there, and restic cannot end before its input does. The job starts no
		 * container before the one of that disk. Removing `WANT` lets the rest of the disk through.
		 * The looks at the disks' headers run the shim too, and before the disk is read. They stop reading early, which
		 * fails their first call: `ARM` is removed only after a call that delivered all of the first part.
		 */
		function heldBackup() {
			sh(
				`printf '%s\\n' '#!/bin/sh' 'for a in "$@"; do if [ "$a" = vol-download ] && [ -e ${ARM} ]; then /usr/bin/virsh "$@" --length ${SENT_FIRST} || exit 1; rm -f ${ARM}; touch ${WANT}; while [ -e ${WANT} ]; do sleep 0.1; done; set -- "$@" --offset ${SENT_FIRST}; break; fi; done' 'exec /usr/bin/virsh "$@"' > ${SHIM}; chmod 755 ${SHIM}; rm -f ${WANT}; touch ${ARM}; chown neo ${ARM}`,
			);
			const started = api().do<{ backupId: string; jobId: string }>(
				"backups.machine.run",
				{ name: "sv-a" },
				120,
			);
			const container = sh(
				`for i in $(seq 1 1200); do if [ -e ${WANT} ]; then c=$(docker ps -q --filter label=dev.neo.job=${started.jobId}); if [ -n "$c" ]; then echo $c; exit 0; fi; fi; sleep 0.1; done; echo "no upload of a disk of sv-a could be held" >&2; exit 1`,
			).trim();
			expect(
				sh(
					`docker inspect --format '{{.State.Running}} {{json .Config.Cmd}}' ${container}`,
				),
			).toMatch(/^true .*part:disk/);
			expect(layers()).not.toEqual([]);
			expect(disks("sv-a").vda).toContain(".neo-bk-");
			return { ...started, container };
		}

		/**
		 * After a case that held, killed or cancelled a backup, however it ended: neod runs and `sv-a` runs on disks of its
		 * own again, so that one failed case does not take the next ones with it. What the product did not put right in a minute
		 * is done by hand here (the case has failed by then).
		 */
		async function tidy(definition: string, backup?: { jobId: string }) {
			// by label, so that also a container goes that `heldBackup` found and then refused
			run([
				"bash",
				"-c",
				"docker ps -aq --filter label=dev.neo.backup=1 | xargs -r docker rm -f",
			]);
			// after the container, so that a backup still held does not succeed on the way out
			run(["rm", "-f", SHIM, ARM, WANT]);
			run(["systemctl", "start", "neo.service"]);
			await api()
				.waitHealthy()
				.catch(() => undefined);
			await waitFor(
				"no layer",
				() => layers().length === 0 || null,
				MINUTES,
				1000,
			).catch(() => {
				if (backup)
					run(["systemctl", "stop", `neo-job-${backup.jobId}.service`]);
				rootVirsh(["destroy", "--domain", "sv-a"]);
				rootVirsh(["define", "/dev/stdin"], definition);
				for (const layer of layers()) sh(`rm -f ${POOL}/${layer}`);
				rootVirsh(["pool-refresh", "--pool", "neo-vms"]);
			});
			// the layers are gone before the job has ended, and until then the next backup of the machine is refused
			await waitFor(
				"sv-a to be free",
				() =>
					api().query<{ busy: unknown }>("machines.get", { name: "sv-a" })
						.busy === null || null,
				2 * MINUTES,
				1000,
			).catch(() => undefined);
			if (domainState("sv-a") !== "running") {
				rootVirsh(["destroy", "--domain", "sv-a"]);
				rootVirsh(["start", "--domain", "sv-a"]);
			}
		}

		/**
		 * Kills the job's unit: what a crash or a power loss in the middle of a backup leaves behind. neod is stopped first, so
		 * that it does not start to mend it before the case has set the scene; `neo.service` is started by the case.
		 */
		function kill(backup: { jobId: string }) {
			sh("systemctl stop neo.service");
			sh(`systemctl kill -s KILL neo-job-${backup.jobId}.service`);
		}

		/** Runs a case while a backup of `sv-a` is held on its way, and tidies up however the case ends. */
		async function whileHeld(
			body: (
				held: ReturnType<typeof heldBackup>,
				before: Record<string, string>,
			) => Promise<void>,
		) {
			const before = disks("sv-a");
			const definition = definitionOf("sv-a");
			let held: ReturnType<typeof heldBackup> | undefined;
			try {
				held = heldBackup();
				await body(held, before);
			} finally {
				await tidy(definition, held);
			}
		}

		/** After neo is back: the machine is on its disks, the layers are gone, and the backup is a failed one. */
		async function expectMerged(
			backupId: string,
			before: Record<string, string>,
		) {
			await waitFor(
				"the layers to be merged",
				() => layers().length === 0 || null,
				MINUTES,
				1000,
			);
			expect(disks("sv-a")).toEqual(before);
			expect(disks("sv-a", "--inactive")).toEqual(before);
			await waitFor(
				"the backup to be marked failed",
				() =>
					api().query<Row>("backups.get", { id: backupId }).state ===
						"failed" || null,
				MINUTES,
				1000,
			);
		}

		beforeAll(async () => {
			sh(`umount -l ${SHARE} 2>/dev/null; true`);
			const server = startNfsServer().address;
			onServer(["bash", "-c", `rm -rf ${NFS_EXPORT}/neo-backups`]);
			sh("mount --make-rshared /");
			host = await installNeo(remote, FEATURES);
			seedImages();
			const pinned = sh(
				"grep '^NEO_RESTIC_IMAGE=' /etc/neo/neo.env | cut -d= -f2",
			).trim();
			image =
				run(["docker", "image", "inspect", pinned]).status === 0
					? pinned
					: RESTIC;
			setEnv("NEO_RESTIC_IMAGE", image);
			sh("systemctl restart neo.service");
			await api().waitHealthy();
			api().do(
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
			api().do("backups.docker.update", {
				target: { mount: "nas", folder: "neo-backups/docker" },
			});
			const made = api().do<{ password: string }>(
				"backups.docker.initRepository",
				{},
				180,
			);
			sh(
				`umask 077; printf 'RESTIC_PASSWORD=%s\\n' ${quote(made.password)} > ${ENV_FILE}`,
			);
			await machine("sv-a", 2);
			await machine("sv-b", 1);
			const snap = rootVirsh([
				"snapshot-create-as",
				"--domain",
				"sv-b",
				"--name",
				"mine",
			]);
			if (snap.status !== 0) throw new Error(`snapshot-create-as: ${snap.out}`);
			await start("sv-a");
			await start("sv-b");
		}, 30 * MINUTES);

		afterAll(() => {
			thawNfsServer();
			if (process.env.NEO_TEST_KEEP === "1") return;
			sh(`rm -f ${POLL} ${SHIM} ${ARM} ${WANT} ${ALIVE}`);
			for (const name of rootVirsh(["list", "--all", "--name"])
				.out.split("\n")
				.map((n) => n.trim())
				.filter((n) => n.startsWith("sv-"))) {
				rootVirsh(["destroy", "--domain", name]);
				rootVirsh([
					"undefine",
					"--domain",
					name,
					"--nvram",
					"--snapshots-metadata",
					"--managed-save",
				]);
			}
			sh(
				`rm -rf ${KEEP} ${PROOF} ${ENV_FILE} ${POLL}.log ${VIEW} /var/tmp/sv.raw; rm -f ${POOL}/sv-* ${POOL}/neo-backup-*; true`,
			);
			rootVirsh(["pool-refresh", "--pool", "neo-vms"]);
			if (host) removeNeoHost(host);
			sh(
				"systemctl disable --now mnt-neo-nas.automount mnt-neo-nas.mount 2>/dev/null || true; umount -l /mnt/neo/nas 2>/dev/null || true; rm -f /etc/systemd/system/mnt-neo-nas.mount /etc/systemd/system/mnt-neo-nas.automount; rmdir /mnt/neo/nas 2>/dev/null || true; systemctl daemon-reload; true",
			);
			onServer(["bash", "-c", `rm -rf ${NFS_EXPORT}/neo-backups`]);
		}, 10 * MINUTES);

		it("restic of the pinned image keeps no snapshot of input that is shorter or longer than announced", () => {
			const container = `docker run --rm -i --network none -v ${PROOF}/repo:/repo -e RESTIC_PASSWORD=proof`;
			sh(`rm -rf ${PROOF}; mkdir -p ${PROOF}/repo`);
			sh(`${container} ${image} --repo /repo --no-cache init`);
			const args = stdinBackupArgs(1000, "vda.qcow2", ["part:disk"]);
			// exactly as neod starts it: the shell keeps the container's input open as descriptor 3 for restic's command
			const backup = `${container} --entrypoint sh ${image} -c ${quote(STDIN_ON_FD3)} restic --repo /repo --no-cache ${args.map(quote).join(" ")}`;
			const feed = (bytes: number) =>
				run([
					"bash",
					"-c",
					`head -c ${bytes} ${PROOF}/input | ${backup} >/dev/null 2>&1`,
				]).status;
			const count = () =>
				(
					(JSON.parse(
						sh(
							`${container} ${image} --repo /repo --no-cache snapshots --json`,
						),
					) as unknown[] | null) ?? []
				).length;
			sh(`head -c 1001 /dev/urandom > ${PROOF}/input`);
			expect(feed(999)).not.toBe(0);
			expect(feed(0)).not.toBe(0);
			expect(feed(1001)).not.toBe(0);
			expect(count()).toBe(0);
			expect(feed(1000)).toBe(0);
			expect(count()).toBe(1);
			expect(
				sh(
					`${container} ${image} --repo /repo --no-cache dump latest /vda.qcow2 | sha256sum`,
				).split(" ")[0],
			).toBe(sh(`head -c 1000 ${PROOF}/input | sha256sum`).split(" ")[0]);
		});

		it("a running machine is backed up without a copy of its disks and is back on them afterwards", async () => {
			const before = disks("sv-a");
			for (const [target, path] of Object.entries(before))
				first.sha[target] = fileSha(path);
			const definition = definitionOf("sv-a");
			const stop = watch();
			// a failure leaves the machine as the next cases need it
			const row = await backUp("sv-a").catch(async (error: unknown) => {
				stop();
				await tidy(definition);
				throw error;
			});
			const seen = stop();
			first.id = row.id;
			expect(row).toMatchObject({
				state: "succeeded",
				message: null,
				consistent: "crash-consistent",
			});
			const names = [...seen.files];
			expect(names.filter((f) => f.startsWith("neo-backup-"))).toEqual([]);
			expect(names.some((f) => f.includes(".neo-bk-"))).toBe(true);
			expect(seen.stagingPeak).toBeLessThan(STAGING_LIMIT);
			expect(domainState("sv-a")).toBe("running");
			expect(disks("sv-a")).toEqual(before);
			expect(disks("sv-a", "--inactive")).toEqual(before);
			expect(layers()).toEqual([]);

			const made = snapshotsOf(row.id);
			const head = made.filter((s) => s.tags.includes("part:head"));
			const parts = made.filter((s) => s.tags.includes("part:disk"));
			expect([head.length, parts.length]).toEqual([1, 2]);
			const manifest = JSON.parse(
				restic(`dump ${head[0]?.id} /vm/manifest.json`),
			) as { disks: { target: string; sha256: string; snapshot: string }[] };
			for (const disk of manifest.disks) {
				expect(disk.sha256).toBe(first.sha[disk.target]);
				const part = parts.find((s) => s.tags.includes(`disk:${disk.target}`));
				expect(part?.id).toBe(disk.snapshot);
				expect(
					restic(
						`dump ${disk.snapshot} /${disk.target}.qcow2 | sha256sum`,
					).split(" ")[0],
				).toBe(disk.sha256);
			}
		});

		it("verify reads every disk back without writing it here", async () => {
			const stop = watch();
			const { jobId } = api().do<{ jobId: string }>("backups.verify", {
				id: first.id,
			});
			const job = await api().job(jobId, 8 * MINUTES);
			expect(job.state, job.message).toBe("succeeded");
			expect(stop().stagingPeak).toBeLessThan(STAGING_LIMIT);
			expect(
				api().query<Row>("backups.get", { id: first.id }).verifiedAt,
			).not.toBeNull();
		});

		it("restores as a new machine whose disks are the same and which starts", async () => {
			await restore({
				backupId: first.id,
				mode: "new",
				name: "sv-a-new",
				startAfter: false,
			});
			const original = disks("sv-a");
			expect(Object.keys(disks("sv-a-new")).sort()).toEqual(["vda", "vdb"]);
			for (const [target, path] of Object.entries(disks("sv-a-new")))
				sh(`qemu-img compare -U -f qcow2 -F qcow2 ${original[target]} ${path}`);
			await start("sv-a-new");
			await forceOff("sv-a-new");
		});

		it("restores over the machine: the disks are the backed up ones and the old ones are removed", async () => {
			try {
				await forceOff("sv-a");
				const old = disks("sv-a");
				sh(`rm -rf ${KEEP}; mkdir -p ${KEEP}`);
				for (const [target, path] of Object.entries(old)) {
					sh(`cp --sparse=always ${path} ${KEEP}/${target}.qcow2`);
					sh(`qemu-io -f qcow2 -c 'write -P 0xcd 0 4096' ${path} >/dev/null`);
				}
				await restore({
					backupId: first.id,
					mode: "overwrite",
					confirmName: "sv-a",
					safetySnapshot: false,
				});
				const now = disks("sv-a");
				for (const [target, path] of Object.entries(now)) {
					expect(path).not.toBe(old[target]);
					sh(
						`qemu-img compare -U -f qcow2 -F qcow2 ${KEEP}/${target}.qcow2 ${path}`,
					);
				}
				for (const path of Object.values(old))
					expect(run(["test", "-e", path]).status).not.toBe(0);
				await start("sv-a");
			} finally {
				// the cases after this one need the machine running
				if (domainState("sv-a") !== "running")
					rootVirsh(["start", "--domain", "sv-a"]);
			}
		});

		it("deleting a backup forgets its head and its parts", async () => {
			expect(snapshotsOf(first.id)).toHaveLength(3);
			api().do("backups.delete", { id: first.id }, 120);
			await waitFor(
				"the snapshots to be forgotten",
				() => snapshotsOf(first.id).length === 0 || null,
				3 * MINUTES,
				2000,
			);
		});

		it("what the machine writes while it is backed up is there after the merge and a restart, and not in the backup", async () => {
			const before = disks("sv-a");
			const clean = contents();
			const frozen = fileSha(before.vda as string);
			const definition = definitionOf("sv-a");
			let held: ReturnType<typeof heldBackup> | undefined;
			try {
				held = heldBackup();
				guestWrites("vda", "0x5a");
				guestWrites("vdb", "0x5b");
				const written = contents();
				expect(written.vda).not.toBe(clean.vda);
				expect(written.vdb).not.toBe(clean.vdb);
				sh(`rm -f ${WANT}`);
				const job = await api().job(held.jobId, 8 * MINUTES);
				expect(job.state, job.message).toBe("succeeded");
				expect(disks("sv-a")).toEqual(before);
				expect(disks("sv-a", "--inactive")).toEqual(before);
				expect(layers()).toEqual([]);
				expect(contents()).toEqual(written);
				await forceOff("sv-a");
				expect(contents()).toEqual(written);
				await start("sv-a");
				expect(contents()).toEqual(written);
				// the backup is the disks of the moment before the writes: as the repository holds them, and as they come back
				const part = snapshotsOf(held.backupId).find((p) =>
					p.tags.includes("disk:vda"),
				);
				expect(
					restic(`dump ${part?.id} /vda.qcow2 | sha256sum`).split(" ")[0],
				).toBe(frozen);
				await restore({
					backupId: held.backupId,
					mode: "new",
					name: "sv-a-w",
					startAfter: false,
				});
				const back = disks("sv-a-w");
				expect({
					vda: content(back.vda as string),
					vdb: content(back.vdb as string),
				}).toEqual(clean);
			} finally {
				await tidy(definition, held);
			}
		});

		// the cancel arrives while libvirtd is at the snapshot: a virsh that dies there leaves libvirtd to switch the disks to
		// files nobody waits for. QEMU is frozen for the call, so that the cancel is certain to fall into it.
		it("a backup cancelled in the middle of the snapshot call waits for it and merges", async () => {
			const before = disks("sv-a");
			const qemu = sh("cat /run/libvirt/qemu/sv-a.pid").trim();
			sh(
				`printf '%s\\n' '#!/bin/sh' 'for a in "$@"; do if [ "$a" = snapshot-create-as ] && [ -e ${ARM} ]; then rm -f ${ARM}; touch ${WANT}; while [ -e ${WANT} ]; do sleep 0.1; done; break; fi; done' 'exec /usr/bin/virsh "$@"' > ${SHIM}; chmod 755 ${SHIM}; rm -f ${WANT} ${ALIVE}; touch ${ARM}; chown neo ${ARM}`,
			);
			const definition = definitionOf("sv-a");
			const stop = watch();
			let seen: ReturnType<typeof stop> | undefined;
			let running: { jobId: string } | undefined;
			try {
				const started = api().do<{ backupId: string; jobId: string }>(
					"backups.machine.run",
					{ name: "sv-a" },
					120,
				);
				running = started;
				sh(
					`for i in $(seq 1 600); do if [ -e ${WANT} ]; then kill -STOP ${qemu}; rm -f ${WANT}; exit 0; fi; sleep 0.1; done; echo "no snapshot call was seen"; exit 1`,
				);
				// five seconds after the cancel: is virsh still there? then QEMU goes on
				sh(
					`setsid bash -c 'sleep 6; pgrep -f "snapshot-create-a[s]" > ${ALIVE}; kill -CONT ${qemu}' >/dev/null 2>&1 &`,
				);
				await new Promise((r) => setTimeout(r, 1000));
				api().do("jobs.cancel", { id: started.jobId }, 180);
				const job = await api().job(started.jobId, 8 * MINUTES);
				expect(job.state, job.message).toBe("cancelled");
				expect(sh(`cat ${ALIVE}`).trim()).not.toBe("");
				await waitFor(
					"the layers to be merged",
					() => layers().length === 0 || null,
					MINUTES,
					1000,
				);
				expect(disks("sv-a")).toEqual(before);
				expect(disks("sv-a", "--inactive")).toEqual(before);
				expect(
					api().query<Row>("backups.get", { id: started.backupId }),
				).toMatchObject({ state: "failed", message: "Cancelled" });
				// the snapshot did happen
				seen = stop();
				expect([...seen.files].some((f) => f.includes(".neo-bk-"))).toBe(true);
				// and what the machine writes from now on is in its disk, also after it was switched off
				guestWrites("vda", "0x5c");
				const written = contents();
				await forceOff("sv-a");
				fileHolds(before.vda as string, "0x5c");
				expect(contents()).toEqual(written);
			} finally {
				sh(`kill -CONT ${qemu}; rm -f ${SHIM} ${ARM} ${WANT}; true`);
				if (!seen) stop();
				await tidy(definition, running);
			}
		});

		it("a killed backup of a running machine leaves it on its disks, a failed row, and the next backup works", async () => {
			await whileHeld(async (held, before) => {
				guestWrites("vda", "0x6a");
				const written = contents();
				kill(held);
				sh("systemctl start neo.service");
				await api().waitHealthy();
				await expectMerged(held.backupId, before);
				expect(domainState("sv-a")).toBe("running");
				expect(contents()).toEqual(written);
				sh(`docker rm -f ${held.container}`);
				expect((await backUp("sv-a")).state).toBe("succeeded");
			});
		});

		// a virsh that was killed during the merge leaves QEMU with the block job: it is aborted and the layer committed again
		it("a merge that was cut in the middle is done again, and nothing written is lost", async () => {
			await whileHeld(async (held, before) => {
				guestWrites("vda", "0x6b");
				// enough that the merge, held to 1 MiB/s, is still going when the job dies
				guestWrites("vda", "0x6c", "8M", "16M");
				const written = contents();
				const commit = rootVirsh([
					"blockcommit",
					"sv-a",
					"vda",
					"--active",
					"--bandwidth",
					"1",
				]);
				expect(commit.status, commit.out).toBe(0);
				expect(rootVirsh(["blockjob", "sv-a", "vda", "--raw"]).out).toContain(
					"type=",
				);
				kill(held);
				sh("systemctl start neo.service");
				await api().waitHealthy();
				await expectMerged(held.backupId, before);
				expect(contents()).toEqual(written);
			});
		});

		it("the same when the machine stopped meanwhile: it stays stopped, on its disks, with what it wrote", async () => {
			await whileHeld(async (held, before) => {
				guestWrites("vda", "0x7a");
				const written = contents();
				kill(held);
				await forceOff("sv-a");
				sh("systemctl start neo.service");
				await api().waitHealthy();
				await expectMerged(held.backupId, before);
				await waitFor(
					"sv-a off again",
					() => (domainState("sv-a") === "shut off" && !marked()) || null,
					MINUTES,
					500,
				);
				fileHolds(before.vda as string, "0x7a");
				expect(contents()).toEqual(written);
			});
		});

		// what a neod that ended between `start --paused` and `destroy` leaves: the machine paused, with its mark
		it("a stopped machine whose merge neod did not finish is merged and put back off", async () => {
			await whileHeld(async (held, before) => {
				guestWrites("vda", "0x7b");
				const written = contents();
				kill(held);
				await forceOff("sv-a");
				const set = rootVirsh([
					"metadata",
					"sv-a",
					"--uri",
					"urn:neod:backup-merge",
					"--key",
					"neomerge",
					"--set",
					`<merge run='${held.jobId}'/>`,
					"--config",
				]);
				expect(set.status, set.out).toBe(0);
				expect(marked()).toBe(true);
				expect(rootVirsh(["start", "sv-a", "--paused"]).status).toBe(0);
				sh("systemctl start neo.service");
				await api().waitHealthy();
				await expectMerged(held.backupId, before);
				await waitFor(
					"sv-a off again",
					() => (domainState("sv-a") === "shut off" && !marked()) || null,
					MINUTES,
					500,
				);
				fileHolds(before.vda as string, "0x7b");
				expect(contents()).toEqual(written);
			});
		});

		// the recovery removes a layer no machine uses only when it was never written into: told from the file libvirt made
		it("a layer libvirt made is seen as empty until something is written into it", async () => {
			const { driver } = await realFixture();
			// the layer is made behind neod's back: a resync or the hourly round would merge it away in between
			sh("systemctl stop neo.service");
			try {
				await machine("sv-c", 1);
				expect(rootVirsh(["start", "sv-c"]).status).toBe(0);
				await driver.beginBackupSnapshot("sv-c", "emptylayer00", ["vda"]);
				const layer = layers().find((f) => f.startsWith("sv-c")) ?? "";
				expect(layer).not.toBe("");
				expect(await driver.removeBackupLayer(layer, { remove: false })).toBe(
					"used",
				);
				rootVirsh(["destroy", "--domain", "sv-c"]);
				rootVirsh(["undefine", "--domain", "sv-c", "--nvram"]);
				expect(await driver.removeBackupLayer(layer, { remove: false })).toBe(
					"empty",
				);
				sh(`qemu-io -f qcow2 -c 'write -P 1 0 64k' ${POOL}/${layer}`);
				expect(await driver.removeBackupLayer(layer, { remove: true })).toBe(
					"data",
				);
			} finally {
				rootVirsh(["destroy", "--domain", "sv-c"]);
				rootVirsh(["undefine", "--domain", "sv-c", "--nvram"]);
				sh(`rm -f ${POOL}/sv-c-*`);
				rootVirsh(["pool-refresh", "--pool", "neo-vms"]);
				sh("systemctl start neo.service");
				await api().waitHealthy();
			}
		});

		it("a machine with a snapshot of its own is copied the old way and says so", async () => {
			const stop = watch();
			const row = await backUp("sv-b");
			const seen = stop();
			expect(row.message).toMatch(/^Copied the old way/);
			expect([...seen.files].some((f) => f.startsWith("neo-backup-"))).toBe(
				true,
			);
			expect(layers()).toEqual([]);
		});
	},
);
