import { execFile, execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { type AddressInfo, connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import {
	BUSY_TEXT,
	fileOf,
	LOCK_DIR,
	volumeKey,
} from "../../apps/server/src/agent/volume-locks.js";
import { boxHelper } from "../../apps/server/src/backups/box-test-helper.js";
import { startRestore } from "../../apps/server/src/backups/restore.js";
import { makeRig } from "../../apps/server/src/backups/test-rig.js";
import { clientOf } from "../../apps/server/src/machines/move-rig.js";
import { createBoxHelper } from "../../packages/host/src/box/box-helper.js";
import {
	connectionLink,
	createCompositeVm,
} from "../../packages/host/src/box/composite-vm.js";
import {
	BoxConnection,
	type BoxState,
} from "../../packages/host/src/box/connection.js";
import { createRemoteVm } from "../../packages/host/src/box/remote-vm.js";
import { sshTransport } from "../../packages/host/src/box/transport.js";
import { minimalSpec } from "../../packages/host/src/contract/vm.contract.js";
import { createMockVm } from "../../packages/host/src/mock/vm.js";
import {
	BackupManifest,
	type BoxId,
	FIRMWARE_MAX_BYTES,
	type JobView,
	type RestoreInput,
} from "../../packages/shared/src/index.js";
import { releaseTarball, skipRealHost } from "./helpers.js";
import {
	runSecond,
	SECOND_NAME,
	SECOND_SSH_PORT,
	startSecond,
	stopSecond,
} from "./second-target.js";

// Backups of a machine on box 2 that are read where its disks lie, over REAL ssh between two containers. Box 2 is the second
// dev-target container installed with the worker role: the real agent, the real unit that holds a machine's layer (in its real
// sandbox), a real libvirt, QEMU and swtpm. Box 1 is this test process: the engine, the job (in this process, not as a unit), the
// recovery and the composite driver, with a repository in memory (FakeRestic).
//
// Nothing here waits for a job to be slow enough. What must stand still is held where it comes from: a disk's stream at box 1's
// reader, a call of libvirt by a `virsh` in front of the real one on box 2, a copy inside libvirtd by a `qemu-img` in front of the
// real one. A cut cable is a relay in this process that goes silent. The machines boot nothing: what a guest writes is written
// through QEMU (`qemu-io` on the disk's device).
//
// Not as on a real box 2: the unit's lease is patched to 30 seconds in the installed code (it is 5 minutes), libvirt-guests
// waits 5 seconds instead of 300 for guests at a restart (these never answer the power button), and the journal is kept on disk.
// A case that fails prints what is on both sides before anything is cleared away (`seen`).
// Not verified here: the job as a unit of its own on box 1 (and a restart of neod), an update of box 2 while a backup runs (both
// need a real box 1), a second real machine and the speed of a real link.

const HOST = "127.0.0.1";
const BOX_ID = "box-00000b02" as BoxId;
const WORK_IN_BOX = "/var/tmp/neo-box-bks-test";
const POOL = "/var/lib/libvirt/images/neo-vms";
const JOBS = "/var/lib/neo/jobs";
const LAYER_CODE = "/opt/neo/current/app/dist/jobs/kinds/vm-layer.js";
const WATCH = "/var/tmp/bks-watch";
const LEASE_MS = 30_000;
const MIB = 2 ** 20;
const GONE = `The connection to box 2 was gone for more than 5 minutes, so box 2 put its disk back together by itself. This backup was not kept. The next one starts from the beginning`;

/** The machines of this file: how many disks, how much of each is written (more than the buffers between the two hold), a TPM. */
const MACHINES = {
	"bs-a": { disks: 2, fill: 32, tpm: true },
	"bs-b": { disks: 1, fill: 48, tpm: false },
} as const;
type Name = keyof typeof MACHINES;
type Target = "vda" | "vdb";

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

// Everything that is asked of docker while a case runs is waited for without blocking: the job's renewals, its streams and
// the relay below all live in this process, and a lease of seconds would run out under a blocked event loop.
const docker = (args: string[], input = "") =>
	new Promise<string>((done, fail) => {
		const child = execFile(
			"docker",
			args,
			{ maxBuffer: 1 << 24, timeout: 600_000 },
			(error, stdout, stderr) =>
				error
					? fail(new Error(`${args.join(" ")} failed: ${stdout}${stderr}`))
					: done(stdout),
		);
		child.stdin?.on("error", () => {});
		child.stdin?.end(input);
	});
/** A command in box 2, as root. */
const second = (args: string[], input?: string) =>
	docker(["exec", "-i", SECOND_NAME, ...args], input);
/** Whether a command in box 2 ends well. */
const ok = (args: string[]) =>
	second(args).then(
		() => true,
		() => false,
	);
const sh = (script: string) => second(["bash", "-c", script]);
// by its path: a `virsh` that holds calls back stands in front of it while a case runs
const virsh = (...args: string[]) =>
	second(["/usr/bin/virsh", "-c", "qemu:///system", ...args]);

/** A promise that has to settle: a hang says what hung, not only that the case's own time ran out. */
function within<T>(
	what: string,
	promise: Promise<T>,
	ms = 120_000,
): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	return Promise.race([
		promise,
		new Promise<never>((_done, fail) => {
			timer = setTimeout(
				() => fail(new Error(`gave up waiting for ${what}`)),
				ms,
			);
		}),
	]).finally(() => clearTimeout(timer));
}

/** Waits for a condition, never for a time: `check` is asked until it answers, and the wait has an end. */
async function until<T>(
	what: string,
	check: () =>
		| T
		| null
		| undefined
		| false
		| Promise<T | null | undefined | false>,
	ms = 60_000,
	every = 300,
): Promise<T> {
	const deadline = Date.now() + ms;
	for (;;) {
		const found = await check();
		if (found) return found;
		if (Date.now() > deadline) throw new Error(`gave up waiting for ${what}`);
		await sleep(every);
	}
}

/**
 * Box 1's cable to box 2's sshd. `cut`: what is open stays open and silent for good (nothing tells either end), and what is new
 * is refused until `restore`. Box 2 itself is not touched.
 */
function cableTo(port: number) {
	const open = new Set<[Socket, Socket]>();
	let down = false;
	const server = createServer((near) => {
		near.on("error", () => {});
		if (down) return void near.destroy();
		const far = connect(port, HOST);
		const pair: [Socket, Socket] = [near, far];
		open.add(pair);
		const over = () => {
			open.delete(pair);
			near.destroy();
			far.destroy();
		};
		far.on("error", over);
		near.once("close", over);
		far.once("close", over);
		near.pipe(far);
		far.pipe(near);
	});
	return {
		listen: () =>
			new Promise<number>((done) =>
				server.listen(0, HOST, () =>
					done((server.address() as AddressInfo).port),
				),
			),
		cut() {
			down = true;
			for (const [near, far] of open) {
				near.unpipe(far);
				far.unpipe(near);
				near.pause();
				far.pause();
			}
		},
		restore() {
			down = false;
		},
		close() {
			for (const [near, far] of open) {
				near.destroy();
				far.destroy();
			}
			server.close();
		},
	};
}

describe.skipIf(skipRealHost)(
	"backups of a machine on box 2 read where its disks lie, between two containers",
	() => {
		let work = "";
		let cable: ReturnType<typeof cableTo>;
		let connection: BoxConnection;
		let transport: ReturnType<typeof sshTransport>;
		let driver: ReturnType<typeof createRemoteVm>;
		let local: ReturnType<typeof createMockVm>;
		let rig: Awaited<ReturnType<typeof makeRig>>;
		/** How many layer files box 2 had at each read of a machine's UEFI and TPM state. */
		const firmwareReads: number[] = [];
		/** Lets a job go that a case holds at its start. */
		let letJobGo: (() => void) | null = null;

		const online = () =>
			until<BoxState>(
				"box 2 to be online",
				() => connection.state.link === "online" && connection.state,
				120_000,
			);

		/**
		 * `online` is the link's last word: a cable that was cut and put back leaves a control session that is dead without
		 * saying so, until box.ping is missed (45 s). What is asked over it meanwhile fails then, in whatever case runs.
		 */
		const answers = async () => {
			const since = Date.now();
			await until(
				"box 2 to answer",
				() =>
					driver.capabilities().then(
						() => true,
						() => false,
					),
				120_000,
				1000,
			);
			if (Date.now() - since > 5000)
				process.stderr.write(
					`[box-vm-backup-stream] box 2 answered again after ${Date.now() - since} ms\n`,
				);
		};

		const booted = () =>
			until(
				"box 2 to have booted",
				async () => {
					// a degraded system answers with another exit status and the same word
					const state = await sh("systemctl is-system-running || true").catch(
						() => "",
					);
					return ["running", "degraded"].includes(state.trim());
				},
				180_000,
				1000,
			);

		// ---- what is on box 2 ----

		const layerFiles = async () =>
			(await second(["ls", "-1", POOL]))
				.split("\n")
				.filter((f) => f.includes(".neo-bk-"));
		const diskPaths = async (name: string, inactive = false) => {
			const out = {} as Record<Target, string>;
			const listed = await virsh(
				"domblklist",
				"--domain",
				name,
				...(inactive ? ["--inactive"] : []),
			);
			for (const line of listed.split("\n")) {
				const [target, path] = line.trim().split(/\s+/);
				if (path?.startsWith("/") && target) out[target as Target] = path;
			}
			return out;
		};
		const targetsOf = (name: Name): Target[] =>
			MACHINES[name].disks === 2 ? ["vda", "vdb"] : ["vda"];
		const sha256On = async (path: string) =>
			(await second(["sha256sum", path])).split(" ")[0] ?? "";
		const domainState = async (name: string) =>
			(await virsh("domstate", "--domain", name)).trim();
		const layerState = async (id: string) =>
			JSON.parse(await second(["cat", `${JOBS}/${id}/layer.json`])) as {
				phase: string;
				cause: string | null;
				result: string | null;
				message: string;
			};
		const unitActive = (id: string) =>
			ok(["systemctl", "is-active", `neo-job-${id}.service`]);
		/** The virsh that sends a disk of `name` to box 1 is still at it. */
		const downloading = (name: Name) =>
			ok(["pgrep", "-f", `^virsh .*vol-download.*${name}-disk0`]);

		const inGuest = (name: string, target: Target, command: string) =>
			virsh(
				"qemu-monitor-command",
				name,
				"--hmp",
				`qemu-io -d /machine/peripheral/virtio-disk${target === "vda" ? 0 : 1}/virtio-backend "${command}"`,
			);
		/** The bytes read through a disk's file (and what it leans on) are `pattern`. */
		const fileHolds = async (path: string, pattern: string) => {
			const out = await second([
				"qemu-io",
				"-r",
				"-U",
				"-f",
				"qcow2",
				"-c",
				`read -P ${pattern} 1M 64k`,
				path,
			]);
			expect(out).toMatch(/^read (\d+)\/\1 bytes/m);
			expect(out).not.toContain("Pattern verification failed");
		};
		/** Writes into the running machine, flushes, and reads it back from the file the machine runs on. */
		const guestWrites = async (
			name: string,
			target: Target,
			pattern: string,
		) => {
			await inGuest(name, target, `write -P ${pattern} 1M 64k`);
			await inGuest(name, target, "flush");
			await fileHolds((await diskPaths(name))[target], pattern);
		};

		/** A `virsh` or `qemu-img` in front of the real one on box 2 that holds a call with an armed word until it is let go. */
		const shim = async (tool: "virsh" | "qemu-img") => {
			await second(
				[
					"sh",
					"-c",
					`cat > /usr/local/bin/${tool} && chmod 755 /usr/local/bin/${tool}`,
				],
				[
					"#!/bin/sh",
					'for a in "$@"; do',
					`  if [ -e ${LOCK_DIR}/test-arm-"$a" ]; then`,
					`    rm -f ${LOCK_DIR}/test-arm-"$a"; touch ${LOCK_DIR}/test-held-"$a"; i=0`,
					`    while [ -e ${LOCK_DIR}/test-held-"$a" ] && [ "$i" -lt 1800 ]; do sleep 0.1; i=$((i+1)); done`,
					"    break",
					"  fi",
					"done",
					`exec /usr/bin/${tool} "$@"`,
					"",
				].join("\n"),
			);
		};
		// the lock folder: the only place the unit's sandbox and the agent both may write
		const arm = (word: string) =>
			sh(
				`install -d -o neo -g neo -m 700 ${LOCK_DIR} && touch ${LOCK_DIR}/test-arm-${word} && chown neo:neo ${LOCK_DIR}/test-arm-${word}`,
			);
		const heldAt = (word: string) =>
			until(
				`the held ${word}`,
				() => ok(["test", "-e", `${LOCK_DIR}/test-held-${word}`]),
				90_000,
			);
		const letGo = (word: string) =>
			second(["rm", "-f", `${LOCK_DIR}/test-held-${word}`]);

		// ---- what box 1 does ----

		/** The stream of a disk the job reads, held after its first bytes. */
		const gates: {
			prefix: string;
			hit(): void;
			wait: Promise<void>;
			release(): void;
		}[] = [];
		const holdRead = (name: Name) => {
			let hit: () => void = () => {};
			let release: () => void = () => {};
			const reached = new Promise<void>((r) => {
				hit = r;
			});
			const wait = new Promise<void>((r) => {
				release = r;
			});
			gates.push({ prefix: `${name}-`, hit, wait, release });
			return {
				reached: () =>
					Promise.race([
						reached,
						sleep(120_000).then(() => {
							throw new Error(`no disk of ${name} was read`);
						}),
					]),
				release,
			};
		};

		const ended = async (jobId: string, ms = 300_000): Promise<JobView> => {
			await until(
				`job ${jobId} to end`,
				() => {
					const view = rig.jobs.get(jobId) as JobView | undefined;
					return (
						view &&
						["succeeded", "failed", "cancelled", "interrupted"].includes(
							view.state,
						)
					);
				},
				ms,
			);
			await rig.jobs.ended(jobId);
			return rig.jobs.get(jobId) as JobView;
		};
		const jobLog = (jobId: string) =>
			rig.jobs.logLines(jobId, 0, 2000, true).lines.join("\n");

		/** What is there when a case failed: the layer units with their journal and logs, the layer files, the jobs of box 1. */
		const seen = async (): Promise<string> => {
			const box2 = await sh(
				[
					"echo '--- units'; systemctl list-units --all --no-legend 'neo-job-*'",
					"echo '--- journal'; journalctl -n 80 --no-pager -u 'neo-job-*' -u polkit -u libvirtd -u libvirt-guests",
					`for d in ${JOBS}/*/; do [ -e "$d/params.json" ] || continue; echo "--- $d"; cat "$d/layer.json"; echo; tail -n 20 "$d/log"; done`,
					`echo '--- layers'; ls -1 ${POOL}`,
					"echo '--- machines'; timeout 20 /usr/bin/virsh -c qemu:///system list --all",
					"true",
				].join("; "),
			).catch((error: unknown) => `box 2 does not answer: ${String(error)}`);
			const jobs = rig.jobs
				.list()
				.slice(0, 3)
				.map(
					(job) => `${job.id} ${job.state} ${job.message}\n${jobLog(job.id)}`,
				);
			return `${box2}\n--- jobs of box 1\n${jobs.join("\n")}\n`;
		};

		const free = (name: string) =>
			until(
				`${name} to be free`,
				() => {
					try {
						rig.machines.assertNotBusy(name);
						return true;
					} catch {
						return false;
					}
				},
				120_000,
			);

		const run = async (name: Name) => {
			await free(name);
			return await rig.backups.run({ name });
		};
		const backUp = async (name: Name) => {
			const started = await run(name);
			const view = await ended(started.jobId);
			expect(view.state, view.message).toBe("succeeded");
			return started;
		};

		const heads = () =>
			(rig.restic?.repo?.snapshots ?? []).filter((s) =>
				s.tags.includes("part:head"),
			);
		const headsOf = (backupId: string) =>
			heads().filter((s) => s.tags.includes(`backup:${backupId}`));
		const manifestOf = (backupId: string) =>
			BackupManifest.parse(
				JSON.parse(
					headsOf(backupId)[0]?.files?.get("/vm/manifest.json")?.toString() ??
						"{}",
				),
			);
		const shas = (backupId: string) =>
			Object.fromEntries(
				manifestOf(backupId).disks.map((d) => [d.target, d.sha256]),
			);

		const restore = async (backupId: string, name: string, box: BoxId) => {
			const started = await startRestore(rig.backups, {
				backupId,
				mode: "new",
				name,
				box,
				startAfter: false,
				opId: randomUUID(),
			} as RestoreInput);
			const view = await ended(started.jobId);
			expect(view.state, view.message).toBe("succeeded");
		};

		// ---- the machines ----

		async function makeMachine(name: Name): Promise<void> {
			const o = MACHINES[name];
			const caps = await driver.capabilities();
			const base = minimalSpec(name, caps, { tpm: o.tpm });
			const disks = targetsOf(name).map((target, i) => ({
				target,
				bus: "virtio" as const,
				pool: "neo-vms" as const,
				volume: `${name}-disk${i}.qcow2`,
				format: "qcow2" as const,
			}));
			for (const disk of disks) {
				await driver.createVolume("neo-vms", disk.volume, 128 * MIB, "qcow2");
				await sh(
					`head -c ${o.fill}M /dev/urandom > /var/tmp/bks.raw && truncate -s 128M /var/tmp/bks.raw && qemu-img convert -f raw -O qcow2 /var/tmp/bks.raw ${POOL}/${disk.volume} && rm -f /var/tmp/bks.raw`,
				);
			}
			await virsh("pool-refresh", "--pool", "neo-vms");
			await driver.define({ ...base, disks });
		}

		/** The machine is there, runs on disks of its own and nothing works on it. */
		async function fresh(name: Name): Promise<void> {
			if (!(await driver.get(name))) await makeMachine(name);
			if ((await domainState(name)) !== "running") {
				await driver.power(name, "start");
				await until(
					`${name} to run`,
					async () => (await domainState(name)) === "running",
					120_000,
				);
			}
			expect(await layerFiles()).toEqual([]);
			await rig.machines.refresh();
			await free(name);
		}

		beforeAll(async () => {
			work = mkdtempSync(join(tmpdir(), "neo-box-bks-"));
			stopSecond();
			startSecond();
			// the worker role of the installer, on the release this checkout built
			mkdirSync(join(work, "rel"));
			execFileSync("tar", ["-xzf", releaseTarball(), "-C", join(work, "rel")]);
			await second(["mkdir", "-p", `${WORK_IN_BOX}/rel`]);
			execFileSync("docker", [
				"cp",
				`${work}/rel/.`,
				`${SECOND_NAME}:${WORK_IN_BOX}/rel/`,
			]);
			for (const k of ["agent", "terminal"])
				execFileSync("ssh-keygen", [
					"-q",
					"-t",
					"ed25519",
					"-N",
					"",
					"-f",
					join(work, k),
				]);
			const pub = (k: string) =>
				readFileSync(join(work, `${k}.pub`), "utf8")
					.trim()
					.split(" ")
					.slice(0, 2)
					.join(" ");
			await second(
				["sh", "-c", `cat > ${WORK_IN_BOX}/keys`],
				`from ${HOST}\nagent ${pub("agent")}\nterminal ${pub("terminal")}\n`,
			);
			const install = runSecond(
				[
					"bash",
					`${WORK_IN_BOX}/rel/neo/install/install.sh`,
					"--yes",
					"--allow-tcg",
					"--skip-bridge",
					"--no-tailscale",
					"--no-docker",
					"--role",
					"worker",
					"--agent-keys",
					`${WORK_IN_BOX}/keys`,
					"--login-user",
					"user",
				],
				{ timeoutMs: 1_800_000 },
			);
			if (
				install.status !== 0 ||
				!/verify: \d+ passed, 0 failed/.test(install.out)
			)
				throw new Error(
					`the worker install failed: ${install.out}${install.err}`,
				);
			// the container sees box 1 as Docker's gateway, not as 127.0.0.1: the `from=` of the key is widened here
			await second([
				"sed",
				"-i",
				's/from="[^"]*"/from="*"/',
				"/etc/neo/ssh/agent.keys",
			]);
			// the machines here boot nothing and ignore the power button: libvirt-guests would wait 300 s for them at a restart
			await sh("echo SHUTDOWN_TIMEOUT=5 >> /etc/default/libvirt-guests");
			// a journal that lives through a restart, so that `seen` can show in which order the services stopped
			await sh("mkdir -p /var/log/journal && journalctl --flush");
			// a lease of seconds, so that a case can wait for its end
			await second([
				"sed",
				"-i",
				`s/^export const LEASE_MS = .*;$/export const LEASE_MS = ${LEASE_MS};/`,
				LAYER_CODE,
			]);
			expect(
				(await second(["grep", "^export const LEASE_MS", LAYER_CODE])).trim(),
			).toBe(`export const LEASE_MS = ${LEASE_MS};`);
			const hostKey = (
				await second(["cat", "/etc/ssh/ssh_host_ed25519_key.pub"])
			)
				.trim()
				.split(" ")
				.slice(0, 2)
				.join(" ");
			const release = (
				await second(["cat", "/opt/neo/current/VERSION"])
			).trim();

			cable = cableTo(Number(SECOND_SSH_PORT));
			transport = sshTransport({
				address: HOST,
				port: await cable.listen(),
				hostKey,
				privateKey: readFileSync(join(work, "agent"), "utf8"),
				tmpDir: work,
			});
			connection = new BoxConnection({
				name: "box-2",
				release,
				transport,
				timing: {
					reconnectMs: [500, 1000],
					pingIntervalMs: 2000,
					helloTimeoutMs: 30_000,
				},
			});
			connection.start();
			await online();
			local = createMockVm();
			driver = createRemoteVm({ connection, box: BOX_ID, local });
			// a backup of box 2 may be restored on box 1: the mock then has box 2's processor
			const { arch } = await driver.capabilities();
			const localCaps = local.capabilities.bind(local);
			local.capabilities = async () => ({ ...(await localCaps()), arch });
			const read = driver.readVolume.bind(driver);
			driver.readVolume = async (pool, name, opts) => {
				const volume = await read(pool, name, opts);
				// only the job reads with a signal; a look at a disk's header does not
				const at = opts?.signal
					? gates.findIndex((g) => name.startsWith(g.prefix))
					: -1;
				if (at < 0) return volume;
				const [gate] = gates.splice(at, 1);
				let first = true;
				const held = new Transform({
					transform(chunk, _encoding, done) {
						if (!first) return done(null, chunk);
						first = false;
						gate?.hit();
						void gate?.wait.then(() => done(null, chunk));
					},
				});
				volume.stream.on("error", (error) => held.destroy(error));
				held.once("close", () => volume.stream.destroy());
				volume.stream.pipe(held);
				return { bytes: volume.bytes, stream: held as Readable };
			};
			const box2Helper = createBoxHelper(connection);
			const call = box2Helper.call.bind(box2Helper);
			box2Helper.call = ((op, args, opts) => {
				if (op !== "vm.firmware.read") return call(op, args as never, opts);
				return layerFiles().then((files) => {
					firmwareReads.push(files.length);
					return call(op, args as never, opts);
				});
			}) as typeof box2Helper.call;
			const composite = createCompositeVm({ local });
			composite.attach(
				BOX_ID,
				driver,
				connectionLink(connection, "box-2"),
				box2Helper,
			);
			rig = await makeRig({
				restic: true,
				vm: composite as never,
				boxName: () => "box 2",
				hostHelper: clientOf(boxHelper({ maxBytes: FIRMWARE_MAX_BYTES })),
				watch: { everyMs: 500 },
				lostMs: LEASE_MS,
				awayWait: { maxMs: 45_000, pollMs: 1000, sleep },
				busyWait: { maxMs: 180_000, pollMs: 2000 },
			});
			await rig.machines.refresh();
			// as neod runs: it looks for layers when it starts and when a computer is back
			await rig.backups.start();
		}, 2_400_000);

		/** Whatever a case left behind, also one that failed: the next one starts on a whole box 2. */
		afterEach(async ({ task }) => {
			// first of all, while everything still is as the case left it
			if (task.result?.state === "fail")
				process.stderr.write(
					`[box-vm-backup-stream] what was there when "${task.name}" failed:\n${await seen().catch(String)}`,
				);
			letJobGo?.();
			letJobGo = null;
			for (const gate of gates.splice(0)) gate.release();
			cable.restore();
			await docker(["start", SECOND_NAME]);
			await booted();
			await sh(
				`rm -f /usr/local/bin/virsh /usr/local/bin/qemu-img ${LOCK_DIR}/test-* ${WATCH}; systemctl start libvirtd.socket libvirtd.service`,
			);
			await online();
			await answers();
			for (const job of rig.jobs.list({ active: true })) {
				await rig.jobs.cancel(job.id).catch(() => undefined);
				await ended(job.id).catch(() => undefined);
			}
			// a unit that is stopped merges its layer
			await sh("systemctl stop 'neo-job-*.service' 2>/dev/null; true");
			await rig.backups.recoverOverlays();
			// a layer a failed case could not merge goes with its machine; the next case that needs it makes a new one
			for (const name of Object.keys(MACHINES)) {
				const left = await layerFiles();
				if (!left.some((f) => f.startsWith(`${name}-`))) continue;
				await sh(
					`virsh destroy ${name}; virsh undefine ${name} --nvram --tpm --snapshots-metadata --checkpoints-metadata --managed-save; rm -f ${POOL}/${name}-*; virsh pool-refresh --pool neo-vms; true`,
				);
			}
		}, 600_000);

		afterAll(async () => {
			rig?.dispose();
			try {
				// each by its name: a hang has to say what hung
				await within(
					"the driver to be disposed",
					Promise.resolve(driver?.dispose()),
					60_000,
				);
				await within(
					"the connection to stop",
					Promise.resolve(connection?.stop()),
					60_000,
				);
				await within(
					"the transport to be disposed",
					Promise.resolve(transport?.dispose()),
					60_000,
				);
			} finally {
				cable?.close();
				stopSecond();
				if (work) rmSync(work, { recursive: true, force: true });
			}
		}, 300_000);

		test("a running machine with two disks, UEFI and a TPM: what it writes meanwhile is not in the backup and is on its disks afterwards; restored on either computer the disks are the backed up bytes", async () => {
			await fresh("bs-a");
			const before = await diskPaths("bs-a");
			const reads = firmwareReads.length;
			// every file that is in box 2's pool while the backup runs
			await sh(
				`rm -f ${WATCH}.done; touch ${WATCH}; : > ${WATCH}.log; setsid bash -c 'i=0; while [ -e ${WATCH} ] && [ $i -lt 1500 ]; do ls -1 ${POOL} >> ${WATCH}.log; sleep 0.2; i=$((i+1)); done; touch ${WATCH}.done' >/dev/null 2>&1 &`,
			);
			const gate = holdRead("bs-a");
			const started = await run("bs-a");
			await gate.reached();

			// the layer is kept by a unit of box 2, in its sandbox, stopped at a shutdown before polkit, libvirt and its guests
			const unit = await second([
				"systemctl",
				"show",
				`neo-job-${started.jobId}.service`,
				"-p",
				"After",
				"-p",
				"KillMode",
				"-p",
				"PrivateNetwork",
				"-p",
				"ReadWritePaths",
			]);
			expect(unit).toMatch(/^After=.*\bpolkit\.service\b/m);
			expect(unit).toMatch(/^After=.*\blibvirtd\.service\b/m);
			expect(unit).toMatch(/^After=.*\blibvirt-guests\.service\b/m);
			expect(unit).toContain("KillMode=mixed");
			expect(unit).toContain("PrivateNetwork=yes");
			expect(unit).toContain(`${JOBS}/${started.jobId}`);
			const layered = await diskPaths("bs-a");
			for (const target of targetsOf("bs-a"))
				expect(layered[target]).toContain(`.neo-bk-${started.jobId}`);
			// the point in time of the backup: the files under the layers do not change from here on
			const frozen = {
				vda: await sha256On(before.vda),
				vdb: await sha256On(before.vdb),
			};
			await guestWrites("bs-a", "vda", "0x5a");
			await guestWrites("bs-a", "vdb", "0x5b");

			gate.release();
			const view = await ended(started.jobId);
			expect(view.state, view.message).toBe("succeeded");
			expect(await layerState(started.jobId)).toMatchObject({
				phase: "ended",
				cause: "asked",
				result: "merged",
			});
			expect(shas(started.backupId)).toEqual(frozen);
			const manifest = manifestOf(started.backupId);
			expect(manifest.consistent).toBe("crash-consistent");
			// the UEFI variables and the TPM state came through box 2's helper while the machine was on its two layers
			expect(firmwareReads.slice(reads)).toEqual([2]);
			expect(manifest.nvram).not.toBeNull();
			expect(manifest.tpm?.files.length).toBeGreaterThan(0);
			// back on its disks, with what it wrote; nothing of the backup is left and no copy of a disk was ever made
			expect(await diskPaths("bs-a")).toEqual(before);
			expect(await diskPaths("bs-a", true)).toEqual(before);
			expect(
				await virsh("dumpxml", "--domain", "bs-a", "--inactive"),
			).not.toContain(".neo-bk-");
			expect(await layerFiles()).toEqual([]);
			await fileHolds(before.vda, "0x5a");
			await fileHolds(before.vdb, "0x5b");
			expect(await sha256On(before.vda)).not.toBe(frozen.vda);
			await second(["rm", "-f", WATCH]);
			await until("the watch of the pool to end", () =>
				ok(["test", "-e", `${WATCH}.done`]),
			);
			const listed = await sh(`sort -u ${WATCH}.log`);
			expect(listed).toContain(`.neo-bk-${started.jobId}`);
			expect(listed).not.toContain("neo-backup-");

			// restored on box 2 and on box 1's driver: the same bytes
			await restore(started.backupId, "bs-a-two", BOX_ID);
			const two = await diskPaths("bs-a-two");
			for (const target of targetsOf("bs-a"))
				expect(await sha256On(two[target])).toBe(frozen[target]);
			await restore(started.backupId, "bs-a-one", "local");
			const one: Record<string, string> = {};
			for (const disk of (await local.get("bs-a-one"))?.disks ?? []) {
				if (!disk.volume || disk.readonly) continue;
				const read = await local.readVolume("neo-vms", disk.volume);
				const hash = createHash("sha256");
				for await (const chunk of read.stream) hash.update(chunk as Buffer);
				one[disk.target] = hash.digest("hex");
			}
			expect(one).toEqual(frozen);
			await driver.deleteMachine("bs-a-two", { deleteDisks: true });
		}, 900_000);

		test("the same machine off: read straight, without a unit and without a layer", async () => {
			await fresh("bs-a");
			await driver.power("bs-a", "forceOff");
			await until(
				"bs-a off",
				async () => (await domainState("bs-a")) === "shut off",
			);
			await rig.machines.refresh();
			const paths = await diskPaths("bs-a");
			const now = {
				vda: await sha256On(paths.vda),
				vdb: await sha256On(paths.vdb),
			};
			const started = await backUp("bs-a");
			expect(manifestOf(started.backupId).consistent).toBe("stopped");
			expect(shas(started.backupId)).toEqual(now);
			expect(await ok(["test", "-e", `${JOBS}/${started.jobId}`])).toBe(false);
			expect(await layerFiles()).toEqual([]);
		}, 600_000);

		test("a second machine is backed up, and a volume uploaded, while the first disk is still being sent; the lease holds past its length, and a cancel merges at once", async () => {
			await fresh("bs-a");
			await fresh("bs-b");
			const before = await diskPaths("bs-b");
			const gate = holdRead("bs-b");
			const first = await run("bs-b");
			await gate.reached();
			const since = Date.now();
			expect(await downloading("bs-b")).toBe(true);

			// an upload into box 2's pool, as a restore makes it: half is sent, the rest waits
			await driver.createVolume("neo-vms", "bks-upload.img", 8 * MIB, "raw");
			let rest: () => void = () => {};
			const sent = new Promise<void>((r) => {
				rest = r;
			});
			const upload = driver.writeVolume(
				"neo-vms",
				"bks-upload.img",
				8 * MIB,
				Readable.from(
					(async function* () {
						yield randomBytes(4 * MIB);
						await sent;
						yield randomBytes(4 * MIB);
					})(),
				),
			);
			upload.catch(() => undefined);
			const other = run("bs-a").then(async (started) => {
				const view = await ended(started.jobId);
				return { ...started, view };
			});
			other.catch(() => undefined);
			// box 2 gives up an upload that says nothing for a minute
			await Promise.race([other, sleep(40_000)]);
			rest();
			await within("the upload to end", upload);
			const { view, jobId } = await within("the second backup", other, 300_000);
			expect(view.state, view.message).toBe("succeeded");
			// the second machine's layer was made and merged while the first stream was open
			expect(await downloading("bs-b")).toBe(true);
			process.stderr.write(
				`[box-vm-backup-stream] beside an open stream and an upload, the second backup ${jobLog(jobId).includes("asked for again") ? "had to wait" : "did not wait"}\n`,
			);

			// renewals keep the layer for longer than the lease while the stream is open
			await until(
				"more than a lease to pass",
				() => Date.now() - since > LEASE_MS + 5000,
				LEASE_MS + 60_000,
				1000,
			);
			expect((await layerState(first.jobId)).phase).toBe("held");

			await rig.jobs.cancel(first.jobId);
			gate.release();
			expect((await ended(first.jobId)).state).toBe("cancelled");
			expect(await layerState(first.jobId)).toMatchObject({
				phase: "ended",
				cause: "asked",
				result: "merged",
			});
			expect(headsOf(first.backupId)).toEqual([]);
			expect(await diskPaths("bs-b")).toEqual(before);
			expect(await layerFiles()).toEqual([]);
			await driver.deleteVolume("neo-vms", "bks-upload.img");
		}, 600_000);

		test("the cable is pulled while a disk is read: box 2 merges by its lease without box 1, and no backup is kept", async () => {
			await fresh("bs-a");
			const before = await diskPaths("bs-a");
			const made = heads().length;
			const gate = holdRead("bs-a");
			const started = await run("bs-a");
			await gate.reached();
			const cutAt = Date.now();
			cable.cut();
			await until(
				"box 2 to merge by itself",
				async () => (await layerState(started.jobId)).phase === "ended",
				120_000,
				1000,
			);
			process.stderr.write(
				`[box-vm-backup-stream] box 2 merged ${Date.now() - cutAt} ms after the cable was pulled (lease ${LEASE_MS} ms)\n`,
			);
			expect(await layerState(started.jobId)).toMatchObject({
				cause: "lease",
				result: "merged",
			});
			expect(await layerFiles()).toEqual([]);
			expect(await diskPaths("bs-a")).toEqual(before);
			cable.restore();
			gate.release();
			const view = await ended(started.jobId);
			expect(view).toMatchObject({ state: "failed", message: GONE });
			expect(heads()).toHaveLength(made);
		}, 600_000);

		test("the cable is pulled during the merge: the merge ends on box 2, box 1 gives up its dead stream and call by itself, asks again, and the backup is good", async () => {
			await fresh("bs-b");
			const before = await diskPaths("bs-b");
			// more than the buffers on the way hold, and of no machine
			await driver.createVolume("neo-vms", "bks-stream.img", 64 * MIB, "raw");
			await shim("virsh");
			await arm("blockcommit");
			const started = await run("bs-b");
			await heldAt("blockcommit");
			// the merge has not started: the file that was read is still as it was read
			const frozen = await sha256On(before.vda);
			// a second stream of box 2 that nobody has taken anything of yet
			const stream = await driver.readVolume("neo-vms", "bks-stream.img");
			stream.stream.on("error", () => {});
			const cutAt = Date.now();
			cable.cut();
			await letGo("blockcommit");
			await until(
				"the merge to end on box 2",
				async () => (await layerState(started.jobId)).phase === "ended",
				90_000,
				1000,
			);
			cable.restore();
			let got = 0;
			const drained = within(
				"the dead stream to end",
				(async () => {
					for await (const chunk of stream.stream) got += chunk.length;
				})(),
				180_000,
			);
			// it has to fail by itself: a stream that hangs is not one that ended
			await expect(drained).rejects.toThrow(/^(?!gave up waiting)/);
			expect(got).toBeLessThan(stream.bytes);
			process.stderr.write(
				`[box-vm-backup-stream] the dead stream ended ${Date.now() - cutAt} ms after the cable was pulled\n`,
			);
			// the job's call for the merge is as dead as that stream: it ends, and the job asks again
			const view = await ended(started.jobId);
			expect(view.state, view.message).toBe("succeeded");
			expect(shas(started.backupId)).toEqual({ vda: frozen });
			expect(await diskPaths("bs-b")).toEqual(before);
			expect(await layerFiles()).toEqual([]);
			// box 2's sshd ends the dead session by itself; until then its download may still have the volume
			await until(
				"the volume to be let go",
				() =>
					driver.deleteVolume("neo-vms", "bks-stream.img").then(
						() => true,
						() => false,
					),
				120_000,
				2000,
			);
		}, 600_000);

		test("the unit holds the lock an operation of the agent needs, in the same lock folder, while it makes the layer", async () => {
			await fresh("bs-b");
			const before = await diskPaths("bs-b");
			const uuid = (await driver.get("bs-b"))?.id as string;
			const id = randomBytes(6).toString("hex");
			await shim("virsh");
			await arm("snapshot-create-as");
			const gaveUp = new AbortController();
			const keeper = driver.layers;
			if (!keeper) throw new Error("no keeper");
			const begun = keeper
				.begin(
					{ id, name: "bs-b", uuid, targets: ["vda"], floorBytes: 0 },
					{ signal: gaveUp.signal },
				)
				.then(
					() => "answered",
					() => "cut",
				);
			await heldAt("snapshot-create-as");
			// box 1 gives up the call: its session leaves and lets go of what it held itself; the unit goes on
			gaveUp.abort();
			expect(await within("the cut call", begun)).toBe("cut");
			const file = fileOf(volumeKey("neo-vms", "bs-b-disk0.qcow2"));
			await until("only the unit to hold the disk", async () => {
				const holders = (
					await sh(
						`for p in $(pgrep -f "[f]lock -x -n .*${file}"); do echo "$(tr '\\0' ' ' < /proc/$p/cmdline)| $(tail -1 /proc/$p/cgroup)"; done; true`,
					)
				)
					.split("\n")
					.filter(Boolean);
				return (
					holders.length === 1 &&
					holders[0]?.includes(`${LOCK_DIR}/${file}`) &&
					holders[0]?.includes(`neo-job-${id}.service`)
				);
			});
			await expect(
				driver.deleteVolume("neo-vms", "bs-b-disk0.qcow2"),
			).rejects.toThrow(BUSY_TEXT);
			await letGo("snapshot-create-as");
			await until(
				"the layer",
				async () => (await layerState(id)).phase === "held",
			);
			// asked for at once: nothing renews this run's lease
			expect(await keeper.end(id)).toMatchObject({
				result: "merged",
				cause: "asked",
			});
			expect(await diskPaths("bs-b")).toEqual(before);
			expect(await layerFiles()).toEqual([]);
		}, 600_000);

		test("the unit is killed while a disk is read, with libvirt down: said on Home, and merged by box 1 once libvirt is back", async () => {
			await fresh("bs-b");
			const before = await diskPaths("bs-b");
			const made = heads().length;
			const gate = holdRead("bs-b");
			const started = await run("bs-b");
			await gate.reached();
			await guestWrites("bs-b", "vda", "0x6a");
			// in one call: the job sees its unit die within half a second, and box 1 must not find libvirt up when it then looks
			await sh(
				`systemctl kill -s KILL neo-job-${started.jobId}.service && systemctl stop libvirtd.socket libvirtd-ro.socket libvirtd-admin.socket libvirtd.service`,
			);
			gate.release();
			const view = await ended(started.jobId);
			expect(view.state, view.message).toBe("failed");
			expect(view.message).toContain("neod merges them later");
			expect(heads()).toHaveLength(made);
			// box 2 is connected and cannot say what is left behind: Home says so
			await until("the Home item", () =>
				rig.backups
					.attention()
					.find((i) => i.id === `vm-backup-layers-unknown:${BOX_ID}`),
			);
			expect(await layerFiles()).toHaveLength(1);
			await sh("systemctl start libvirtd.socket libvirtd.service");
			// by itself: the look is tried again within a minute
			await until(
				"the recovery",
				async () => (await layerFiles()).length === 0,
				150_000,
				2000,
			);
			await until("the Home items to go", () =>
				rig.backups.attention().every((i) => !i.id.includes("backup-layer")),
			);
			expect(await diskPaths("bs-b")).toEqual(before);
			await fileHolds(before.vda, "0x6a");
		}, 600_000);

		test("libvirt is restarted on box 2 while a disk is read: the unit goes on and merges, and nothing but the frozen bytes is ever kept", async () => {
			await fresh("bs-b");
			const before = await diskPaths("bs-b");
			const gate = holdRead("bs-b");
			const started = await run("bs-b");
			await gate.reached();
			await guestWrites("bs-b", "vda", "0x6b");
			const frozen = await sha256On(before.vda);
			await second(["systemctl", "restart", "libvirtd.service"]);
			expect(await unitActive(started.jobId)).toBe(true);
			expect((await layerState(started.jobId)).phase).toBe("held");
			gate.release();
			const view = await ended(started.jobId);
			// whether the open stream lives through libvirt's restart is libvirt's matter
			if (view.state === "succeeded")
				expect(shas(started.backupId)).toEqual({ vda: frozen });
			else {
				expect(view.state, view.message).toBe("failed");
				expect(headsOf(started.backupId)).toEqual([]);
			}
			await until("the merge", async () => (await layerFiles()).length === 0);
			// by the unit itself, on box 1's word
			expect(await layerState(started.jobId)).toMatchObject({
				cause: "asked",
				result: "merged",
			});
			expect(await diskPaths("bs-b")).toEqual(before);
			await fileHolds(before.vda, "0x6b");
		}, 600_000);

		test("the guest shuts down while a disk is read: the backup is good and the machine stays off, with what it wrote", async () => {
			await fresh("bs-b");
			const before = await diskPaths("bs-b");
			const gate = holdRead("bs-b");
			const started = await run("bs-b");
			await gate.reached();
			await guestWrites("bs-b", "vda", "0x6e");
			const frozen = await sha256On(before.vda);
			await virsh("destroy", "--domain", "bs-b");
			gate.release();
			const view = await ended(started.jobId);
			expect(view.state, view.message).toBe("succeeded");
			expect(shas(started.backupId)).toEqual({ vda: frozen });
			expect(await layerState(started.jobId)).toMatchObject({
				cause: "asked",
				result: "merged",
			});
			await until(
				"bs-b off",
				async () => (await domainState("bs-b")) === "shut off",
			);
			expect(await diskPaths("bs-b", true)).toEqual(before);
			expect(await layerFiles()).toEqual([]);
			await fileHolds(before.vda, "0x6e");
			expect(await sha256On(before.vda)).not.toBe(frozen);
		}, 600_000);

		test("a clone in box 2's pool: the layer is waited for and asked for again, and a merge ends while it runs", async () => {
			await fresh("bs-b");
			await driver.createVolume("neo-vms", "bks-src.qcow2", 32 * MIB, "qcow2");
			await shim("qemu-img");
			const clone = async (to: string) => {
				await arm("convert");
				const done = driver.cloneVolume(
					"neo-vms",
					"bks-src.qcow2",
					to,
					"qcow2",
				);
				done.catch(() => undefined);
				await heldAt("convert");
				return { done };
			};

			// held at its start, so that the copy begins after the way was chosen and before the layer is asked for
			rig.gate.wait = new Promise<void>((r) => {
				letJobGo = r;
			});
			const started = await run("bs-b");
			const first = await clone("bks-copy1.qcow2");
			rig.gate.wait = null;
			letJobGo?.();
			// each refusal ended a unit, and the same run starts a unit of the same name again
			await until(
				"the layer to be asked for again and again",
				() =>
					(jobLog(started.jobId).match(/asked for again/g)?.length ?? 0) >= 2,
				120_000,
				1000,
			);
			expect(rig.jobs.get(started.jobId)?.message).toContain(
				"Waiting for box 2: The machine storage of this computer could not be refreshed",
			);
			expect(await layerFiles()).toEqual([]);
			await letGo("convert");
			await within("the first clone", first.done);
			const view = await ended(started.jobId);
			expect(view.state, view.message).toBe("succeeded");

			// and a clone that runs while the machine's disk is merged
			const gate = holdRead("bs-b");
			const next = await run("bs-b");
			await gate.reached();
			const during = await clone("bks-copy2.qcow2");
			gate.release();
			const after = await ended(next.jobId);
			expect(after.state, after.message).toBe("succeeded");
			// merged and its file gone, with the copy still running
			expect(await layerFiles()).toEqual([]);
			expect(await ok(["test", "-e", `${LOCK_DIR}/test-held-convert`])).toBe(
				true,
			);
			await letGo("convert");
			await within("the second clone", during.done);
			const names = (await driver.volumes("neo-vms")).map((v) => v.name);
			expect(names).toEqual(
				expect.arrayContaining(["bks-copy1.qcow2", "bks-copy2.qcow2"]),
			);
			for (const name of [
				"bks-copy1.qcow2",
				"bks-copy2.qcow2",
				"bks-src.qcow2",
			])
				await driver.deleteVolume("neo-vms", name);
		}, 900_000);

		// The two that take box 2 down come last: if it did not come back whole, every case after them would fail with it.

		test("box 2 is restarted while a disk is read: the unit merges on the way down, before libvirt and its guests stop", async () => {
			await fresh("bs-b");
			const before = await diskPaths("bs-b");
			const made = heads().length;
			const gate = holdRead("bs-b");
			const started = await run("bs-b");
			await gate.reached();
			await guestWrites("bs-b", "vda", "0x6c");
			await docker(["restart", "-t", "180", SECOND_NAME]);
			await booted();
			// what the unit wrote on its way down
			expect(
				await layerState(started.jobId),
				await sh(
					`systemctl is-enabled libvirt-guests.service; cat ${JOBS}/${started.jobId}/log; true`,
				),
			).toMatchObject({ cause: "stopped", result: "merged" });
			expect(await layerFiles()).toEqual([]);
			gate.release();
			const view = await ended(started.jobId);
			expect(view.state, view.message).toBe("failed");
			expect(heads()).toHaveLength(made);
			await online();
			expect(await diskPaths("bs-b", true)).toEqual(before);
			await fileHolds(before.vda, "0x6c");
		}, 900_000);

		test("box 2 loses power while a disk is read: nothing merges there, and box 1 merges by itself once box 2 is back", async () => {
			await fresh("bs-b");
			const before = await diskPaths("bs-b");
			const made = heads().length;
			const gate = holdRead("bs-b");
			const started = await run("bs-b");
			await gate.reached();
			await guestWrites("bs-b", "vda", "0x6d");
			await docker(["kill", SECOND_NAME]);
			gate.release();
			// the box stays off for longer than the job waits for it
			const view = await ended(started.jobId);
			expect(view.state, view.message).toBe("failed");
			expect(view.message).toContain(
				"If box 2 was restarted or lost power, neod does it when box 2 is connected again",
			);
			expect(heads()).toHaveLength(made);
			await docker(["start", SECOND_NAME]);
			await booted();
			// the unit did not live through it: its last word is from before
			expect((await layerState(started.jobId)).phase).toBe("held");
			await until(
				"the recovery",
				async () => (await layerFiles()).length === 0,
				180_000,
				2000,
			);
			await until(
				"the machine's disk",
				async () => (await diskPaths("bs-b", true)).vda === before.vda,
			);
			await fileHolds(before.vda, "0x6d");
		}, 900_000);
	},
);
