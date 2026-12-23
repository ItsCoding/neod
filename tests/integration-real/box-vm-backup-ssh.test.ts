import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { Transform } from "node:stream";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { startRestore } from "../../apps/server/src/backups/restore.js";
import { makeRig } from "../../apps/server/src/backups/test-rig.js";
import {
	fingerprintAfter,
	fingerprintOf,
} from "../../apps/server/src/jobs/firmware-pending.js";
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
import type { JobView } from "../../packages/shared/src/index.js";
import {
	BackupManifest,
	type BoxId,
	FIRMWARE_CHANGED,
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

// Backup and restore of machines on box 2 over REAL ssh, between two containers: box 2 is the second dev-target container installed
// with the worker role of the installer (a real sshd, the forced agent of the release, the real neo-helper with its firmware
// operations, a real libvirt, swtpm and UEFI firmware). Box 1 is this test process: the backup engine, the jobs and the composite
// driver as they run in the panel, behind a real `sshTransport`. What the in-process tests fake (the helper, the connection) is
// real here. Not verified here: the `from=` restriction of the key (the container sees box 1 as Docker's gateway; the installer
// test covers the line), a second real machine, KVM speed (TCG).

const HOST = "127.0.0.1";
const PORT = Number(SECOND_SSH_PORT);
const BOX_ID = "box-00000b02" as BoxId;
const TARGET = { mount: "nas", folder: "neo-backups/vms" } as const;
const WORK_IN_BOX = "/var/tmp/neo-box-bk-test";
const NVRAM_DIR = "/var/lib/libvirt/qemu/nvram";
const TPM_DIR = "/var/lib/libvirt/swtpm";
const MIB = 2 ** 20;
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

function second(args: string[], input?: string): string {
	const r = runSecond(args, { input, timeoutMs: 600_000 });
	if (r.status !== 0)
		throw new Error(`${args.join(" ")} failed (${r.status}): ${r.out}${r.err}`);
	return r.out;
}

const virsh = (...args: string[]) =>
	second(["virsh", "-c", "qemu:///system", ...args]);

describe.skipIf(skipRealHost)(
	"machines on box 2 over ssh between two containers: backup and restore with the real helper",
	() => {
		let work = "";
		let connection: BoxConnection;
		let transport: ReturnType<typeof sshTransport>;
		let driver: ReturnType<typeof createRemoteVm>;
		let rig: Awaited<ReturnType<typeof makeRig>>;

		const until = (test: (s: BoxState) => boolean, ms = 60_000) =>
			new Promise<BoxState>((resolve, reject) => {
				if (test(connection.state)) return resolve(connection.state);
				const timer = setTimeout(() => {
					off();
					reject(new Error(`still ${connection.state.link}`));
				}, ms);
				const off = connection.onState((s) => {
					if (!test(s)) return;
					clearTimeout(timer);
					off();
					resolve(s);
				});
			});

		const waitState = async (name: string, state: "running" | "stopped") => {
			const deadline = Date.now() + 120_000;
			while ((await driver.get(name))?.state !== state) {
				if (Date.now() > deadline) throw new Error(`${name} is not ${state}`);
				await sleep(300);
			}
		};

		/** A machine on box 2: a disk of `format` in `neo-vms` (with `fill` MiB of random bytes at its start), UEFI, and a TPM when asked. */
		async function makeMachine(
			name: string,
			o: {
				format: "qcow2" | "raw";
				sizeMiB: number;
				fill?: number;
				tpm?: boolean;
			},
		): Promise<string> {
			const volume = `${name}-disk0.${o.format}`;
			await driver.createVolume("neo-vms", volume, o.sizeMiB * MIB, o.format);
			if (o.fill) {
				const path = virsh("vol-path", "--pool", "neo-vms", volume).trim();
				second([
					"dd",
					"if=/dev/urandom",
					`of=${path}`,
					"bs=1M",
					`count=${o.fill}`,
					"conv=notrunc",
				]);
			}
			const caps = await driver.capabilities();
			const base = minimalSpec(name, caps, { tpm: o.tpm });
			await driver.define({
				...base,
				disks: base.disks.map((d) => ({ ...d, volume, format: o.format })),
			});
			return (await driver.get(name))?.id as string;
		}

		/** Waits for a job to end (the rig's own `finished` waits seconds, a job over ssh takes longer). */
		const finished = async (_jobs: unknown, id: string, ms = 600_000) => {
			const deadline = Date.now() + ms;
			for (;;) {
				const view = rig.jobs.get(id) as JobView | undefined;
				if (
					view &&
					["succeeded", "failed", "cancelled", "interrupted"].includes(
						view.state,
					)
				) {
					await rig.jobs.ended(id);
					return rig.jobs.get(id) as JobView;
				}
				if (Date.now() > deadline) throw new Error(`job ${id} did not end`);
				await sleep(200);
			}
		};

		const restoreNew = async (backupId: string, name: string) => {
			const started = await startRestore(rig.backups, {
				backupId,
				mode: "new",
				name,
				box: BOX_ID,
				startAfter: false,
				opId: crypto.randomUUID(),
			} as RestoreInput);
			return finished(rig.jobs, started.jobId);
		};

		const scratchOnBox = () =>
			virsh("vol-list", "--pool", "neo-vms")
				.split("\n")
				.filter((l) => l.includes("neo-backup-"));

		beforeAll(async () => {
			work = mkdtempSync(join(tmpdir(), "neo-box-bk-"));
			stopSecond();
			startSecond();
			// the worker role of the installer, on the release this checkout built
			mkdirSync(join(work, "rel"));
			execFileSync("tar", ["-xzf", releaseTarball(), "-C", join(work, "rel")]);
			second(["mkdir", "-p", `${WORK_IN_BOX}/rel`]);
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
			second(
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
			// (the installer test checks the line as the installer writes it)
			second([
				"sed",
				"-i",
				's/from="[^"]*"/from="*"/',
				"/etc/neo/ssh/agent.keys",
			]);
			const hostKey = second(["cat", "/etc/ssh/ssh_host_ed25519_key.pub"])
				.trim()
				.split(" ")
				.slice(0, 2)
				.join(" ");
			const release = second(["cat", "/opt/neo/current/VERSION"]).trim();

			transport = sshTransport({
				address: HOST,
				port: PORT,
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
			await until((s) => s.link === "online", 120_000);
			// box 1's `qemu-img info` is the mock's (this process may run where there is none): a raw file is its own size
			const local = createMockVm();
			const described = local.describeImage.bind(local);
			local.describeImage = async (file, format) =>
				format === "raw"
					? JSON.stringify({ format, "virtual-size": statSync(file).size })
					: described(file, format);
			driver = createRemoteVm({ connection, box: BOX_ID, local });
			const composite = createCompositeVm({ local });
			composite.attach(
				BOX_ID,
				driver,
				connectionLink(connection, "box-2"),
				createBoxHelper(connection),
			);
			rig = await makeRig({ vm: composite as never, boxName: () => "box 2" });
			await rig.machines.refresh();
		}, 2_400_000);

		afterAll(async () => {
			rig?.dispose();
			await driver?.dispose();
			await connection?.stop();
			await transport?.dispose();
			stopSecond();
			if (work) rmSync(work, { recursive: true, force: true });
		}, 300_000);

		test("a running machine with UEFI and a TPM: backup through a scratch copy, the firmware state through the real helper; restore as a new machine and over the old one", async () => {
			const name = "bk-uefi";
			const uuid = await makeMachine(name, {
				format: "qcow2",
				sizeMiB: 64,
				tpm: true,
			});
			await driver.power(name, "start");
			await waitState(name, "running");
			await rig.machines.refresh();

			const started = await rig.backups.run({ name, target: TARGET });
			const view = await finished(rig.jobs, started.jobId);
			expect(view.state, view.message).toBe("succeeded");
			const row = rig.backups.get(started.backupId);
			const dir = join(rig.base, "mnt", "nas", row.path);
			const manifest = BackupManifest.parse(
				JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")),
			);
			expect(manifest.consistent).toBe("crash-consistent");
			// the UEFI variables and the TPM state of the machine came from the real helper
			const files = readdirSync(dir);
			expect(files.some((f) => f.startsWith("nvram"))).toBe(true);
			expect(existsSync(join(dir, "tpm"))).toBe(true);
			expect(readdirSync(join(dir, "tpm")).length).toBeGreaterThan(0);
			// nothing of the backup is left in box 2's pool, and the machine kept running
			expect(scratchOnBox()).toEqual([]);
			expect((await driver.get(name))?.state).toBe("running");

			// restored as a new machine on box 2 (the box's own helper stages and commits the firmware; a new machine has no old state to keep)
			const restored = `${name}-r`;
			const made = await restoreNew(started.backupId, restored);
			expect(made.state, made.message).toBe("succeeded");
			const info = await driver.get(restored);
			expect(info).not.toBeNull();
			const newUuid = info?.id as string;
			expect(newUuid).not.toBe(uuid);
			second(["test", "-s", `${NVRAM_DIR}/${restored}_VARS.qcow2`]);
			expect(
				second(["ls", `${TPM_DIR}/${newUuid}/tpm2`]).trim().length,
			).toBeGreaterThan(0);
			// nothing of the helper's work is left beside the files
			expect(
				second([
					"sh",
					"-c",
					`ls ${NVRAM_DIR} | grep -E 'neo-(new|prev|none)' || true`,
				]).trim(),
			).toBe("");
			await driver.power(restored, "start");
			await waitState(restored, "running");
			await driver.power(restored, "forceOff");
			await waitState(restored, "stopped");

			// over the machine that is there: the old firmware state is kept until the restore is settled, then gone
			await driver.power(name, "forceOff");
			await waitState(name, "stopped");
			const over = await startRestore(rig.backups, {
				backupId: started.backupId,
				mode: "overwrite",
				confirmName: name,
				box: BOX_ID,
				safetySnapshot: false,
				opId: crypto.randomUUID(),
			} as RestoreInput);
			const overView = await finished(rig.jobs, over.jobId);
			expect(overView.state, overView.message).toBe("succeeded");
			expect(
				second([
					"sh",
					"-c",
					`ls ${NVRAM_DIR} ${TPM_DIR}/${uuid}/tpm2 | grep -E 'neo-(new|prev|none)' || true`,
				]).trim(),
			).toBe("");
			// the machine has the nvram of the backup again
			const backed = readdirSync(dir).find((f) => f.startsWith("nvram")) ?? "";
			const want = execFileSync("shasum", ["-a", "256", join(dir, backed)], {
				encoding: "utf8",
			}).split(" ")[0];
			if (!manifest.firmwareEncrypted)
				expect(
					second(["sha256sum", `${NVRAM_DIR}/${name}_VARS.qcow2`]).split(
						" ",
					)[0],
				).toBe(want);
			await driver.power(name, "start");
			await waitState(name, "running");
			await driver.power(name, "forceOff");
			await waitState(name, "stopped");

			// Fix round 3, on real OVMF and swtpm files through box 2's own helper: the revert of a kept commit puts the earlier files back
			// byte for byte and leaves nothing beside them; and after a real boot the helper replaces the live files only if they still
			// hold what was committed (a boot that wrote to them is a run whose state is kept).
			const helper = createBoxHelper(connection);
			const read = (n: string, u: string) =>
				helper.call("vm.firmware.read", { name: n, uuid: u });
			const write = (step: string, extra: Record<string, unknown> = {}) =>
				helper.call("vm.firmware.write", {
					name,
					uuid,
					step,
					...extra,
				} as never);
			const helperFiles = () =>
				second([
					"sh",
					"-c",
					`ls ${NVRAM_DIR} ${TPM_DIR}/${uuid}/tpm2 | grep -E 'neo-(new|prev|none)' || true`,
				]).trim();
			const live = await read(name, uuid);
			const before = fingerprintOf(live);
			const other = await read(restored, newUuid);
			const stageOther = () =>
				write("stage", {
					...(other.nvram !== null ? { nvram: other.nvram } : {}),
					...(other.tpm ? { tpm: other.tpm } : {}),
				});
			const after = fingerprintAfter(before, {
				nvram: other.nvram,
				tpm: other.tpm ?? [],
			});
			await stageOther();
			await write("commit", { keep: true, expect: before });
			expect(fingerprintOf(await read(name, uuid))).toEqual(after);
			await write("revert", { expect: after, was: before });
			expect(fingerprintOf(await read(name, uuid))).toEqual(before);
			expect(helperFiles()).toBe("");

			await stageOther();
			await write("commit", { keep: true, expect: before });
			await driver.power(name, "start");
			await waitState(name, "running");
			await sleep(5000);
			await driver.power(name, "forceOff");
			await waitState(name, "stopped");
			const booted = fingerprintOf(await read(name, uuid));
			const wrote = JSON.stringify(booted) !== JSON.stringify(after);
			process.stderr.write(
				`[box-vm-backup-ssh] a boot of ${name} ${wrote ? "changed" : "did not change"} its UEFI and TPM files\n`,
			);
			if (wrote) {
				// (a boot on CI's dev target writes them: run 51205532351 logged "changed")
				await expect(
					write("revert", { expect: after, was: before }),
				).rejects.toThrow(FIRMWARE_CHANGED);
				expect(fingerprintOf(await read(name, uuid))).toEqual(booted);
				await write("settle");
			} else {
				await write("revert", { expect: after, was: before });
				expect(fingerprintOf(await read(name, uuid))).toEqual(before);
			}
			expect(helperFiles()).toBe("");
		}, 900_000);

		test("a raw disk with data in its first part: it arrives on box 1 sparse; on the way back libvirt writes it whole, which is what the room check counts", async () => {
			const name = "bk-raw";
			await makeMachine(name, { format: "raw", sizeMiB: 256, fill: 32 });
			await rig.machines.refresh();
			const started = await rig.backups.run({ name, target: TARGET });
			const view = await finished(rig.jobs, started.jobId);
			expect(view.state, view.message).toBe("succeeded");
			const row = rig.backups.get(started.backupId);
			const dir = join(rig.base, "mnt", "nas", row.path);
			const file = readdirSync(dir).find((f) => f.startsWith("vda")) ?? "";
			const info = statSync(join(dir, file));
			expect(info.size).toBe(256 * MIB);
			const restored = `${name}-r`;
			const made = await restoreNew(started.backupId, restored);
			expect(made.state, made.message).toBe("succeeded");
			const volume = (await driver.get(restored))?.disks[0]?.volume ?? "";
			const path = virsh("vol-path", "--pool", "neo-vms", volume).trim();
			const [blocks, unit] = second(["stat", "-c", "%b %B", path])
				.trim()
				.split(" ");
			const used = Number(blocks) * Number(unit);
			process.stderr.write(
				`[box-vm-backup-ssh] raw 256 MiB with 32 MiB of data: on box 1 ${info.blocks * 512} bytes used, restored on box 2 ${used} bytes used\n`,
			);
			// way there: the tail of zeros is a hole on box 1 (the data of 32 MiB plus slack)
			expect(info.blocks * 512).toBeLessThan(128 * MIB);
			// way back (found with this test, on libvirt's `vol-upload` from a pipe): the file on box 2 is written whole. The room
			// check of the restore counts the whole size, so it is exact: never more than the disk's size is written.
			expect(used).toBeLessThanOrEqual(256 * MIB + 16 * MIB);
		}, 900_000);

		test("the agent is killed while a running machine is copied: the job ends, the scratch copy goes with the sweep, the box is usable again", async () => {
			const name = "bk-kill";
			await makeMachine(name, { format: "raw", sizeMiB: 512, fill: 400 });
			await driver.power(name, "start");
			await waitState(name, "running");
			await rig.machines.refresh();
			// the agent dies when the first bytes of the scratch copy arrive on box 1 (the stream is held back until the kill is done,
			// so the kill is always inside the stream, however fast the link is)
			const streamOf = connection.streamWithResult.bind(connection);
			let killed = 0;
			(connection as { streamWithResult: unknown }).streamWithResult = async (
				op: "vm.volume.read",
				args: { pool: string; name: string },
				opts?: { signal?: AbortSignal },
			) => {
				const read = await streamOf(op, args as never, opts);
				if (!args.name.startsWith("neo-backup-")) return read;
				const held = new Transform({
					transform(chunk, _encoding, done) {
						if (killed++ === 0)
							runSecond(["pkill", "-f", "dist/agent/main.js"]);
						done(null, chunk);
					},
				});
				read.stream.on("error", (error) => held.destroy(error));
				read.stream.pipe(held);
				return { ...read, stream: held as unknown as Duplex };
			};
			const started = await rig.backups.run({ name, target: TARGET });
			const view = await finished(rig.jobs, started.jobId);
			// 400 MiB through ssh: the kill is far inside the stream
			expect(view.state, view.message).toBe("failed");
			process.stderr.write(
				`[box-vm-backup-ssh] agent killed mid-copy: the job says "${view.message}"\n`,
			);
			await until((s) => s.link === "online", 120_000);
			await rig.backups.sweepScratch();
			expect(scratchOnBox()).toEqual([]);
			// a backup that failed leaves nothing that restores
			expect(
				readdirSync(join(rig.base, "mnt", "nas", "neo-backups", "vms")).flatMap(
					(m) =>
						readdirSync(
							join(rig.base, "mnt", "nas", "neo-backups", "vms", m),
						).filter((n) => n.startsWith(".partial")),
				),
			).toEqual([]);
			expect((await driver.get(name))?.state).toBe("running");
			// the box is usable again: the same machine is backed up whole
			const again = await rig.backups.run({ name, target: TARGET });
			const againView = await finished(rig.jobs, again.jobId);
			expect(againView.state, againView.message).toBe("succeeded");
			expect(scratchOnBox()).toEqual([]);
			await driver.power(name, "forceOff");
			await waitState(name, "stopped");
		}, 1_200_000);
	},
);
