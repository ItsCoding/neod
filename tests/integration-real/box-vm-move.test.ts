import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { boxHelper } from "../../apps/server/src/backups/box-test-helper.js";
import { makeRig } from "../../apps/server/src/backups/test-rig.js";
import {
	createMachineCreateJob,
	MachineCreateParams,
} from "../../apps/server/src/jobs/kinds/machine-create.js";
import { volumePicture } from "../../apps/server/src/jobs/leftovers.js";
import { moveChecks } from "../../apps/server/src/machines/move.js";
import { deleteOriginal } from "../../apps/server/src/machines/move-ops.js";
import { MoveRecovery } from "../../apps/server/src/machines/move-recovery.js";
import { clientOf, moveDeps } from "../../apps/server/src/machines/move-rig.js";
import { envFor } from "../../apps/server/src/machines/move-start.js";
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
import { readQcow2Head } from "../../packages/host/src/libvirt/image-guard.js";
import { qcow2Header } from "../../packages/host/src/libvirt/qcow2-fixture.js";
import { createMockVm } from "../../packages/host/src/mock/vm.js";
import type { HostDrivers } from "../../packages/host/src/ports.js";
import {
	type BoxId,
	FIRMWARE_MAX_BYTES,
	type JobView,
} from "../../packages/shared/src/index.js";
import { releaseTarball, skipRealHost } from "./helpers.js";
import {
	runSecond,
	SECOND_NAME,
	SECOND_SSH_PORT,
	startSecond,
	stopSecond,
} from "./second-target.js";

// Moving a machine between the two boxes over REAL ssh, and copying a library image from one to the other for a new machine,
// between a mock box 1 (this process: the panel, the jobs, the composite driver and
// the originals) and a real box 2 (the second dev-target container installed with the worker role: a real sshd, the forced agent of the
// release, the real neo-helper with its firmware operations, a real libvirt, swtpm and UEFI firmware). What the mocks cannot say is real
// here: libvirt's retire (undefine with the NVRAM and the TPM state kept), its define from a definition of the other box, the helper's
// stage / commit / settle of UEFI and TPM files, and a write at an offset through vol-upload. Not verified here: a machine that really
// runs a guest (no guest runs in a container without KVM: a machine here is started and stopped, never shut down by ACPI), the move
// checks that need a bridge and a gateway (the container has the NAT network only; they are unit-tested), the speed of a real link.

const HOST = "127.0.0.1";
const PORT = Number(SECOND_SSH_PORT);
const BOX_ID = "box-00000b02" as BoxId;
const WORK_IN_BOX = "/var/tmp/neo-box-mv-test";
const NVRAM_DIR = "/var/lib/libvirt/qemu/nvram";
const TPM_DIR = "/var/lib/libvirt/swtpm";
const MIB = 2 ** 20;
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const sha = (data: Buffer | Uint8Array) =>
	createHash("sha256").update(data).digest("hex");

function second(args: string[], input?: string): string {
	const r = runSecond(args, { input, timeoutMs: 600_000 });
	if (r.status !== 0)
		throw new Error(`${args.join(" ")} failed (${r.status}): ${r.out}${r.err}`);
	return r.out;
}
const virsh = (...args: string[]) =>
	second(["virsh", "-c", "qemu:///system", ...args]);

describe.skipIf(skipRealHost)(
	"moving a machine between a mock box 1 and a real box 2 over ssh",
	() => {
		let work = "";
		let connection: BoxConnection;
		let transport: ReturnType<typeof sshTransport>;
		let driver: ReturnType<typeof createRemoteVm>;
		let rig: Awaited<ReturnType<typeof makeRig>>;
		let local: ReturnType<typeof createMockVm>;
		let h1: ReturnType<typeof boxHelper>;
		let deps: ReturnType<typeof moveDeps>;
		let box2Helper: ReturnType<typeof createBoxHelper>;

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

		const finished = async (id: string, ms = 600_000): Promise<JobView> => {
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

		/** Starts a job of the move the way `startMove` does after its checks (the checks of a container are not the ones of a LAN). */
		const startJob = async (
			kind: "machine.move" | "machine.moveback",
			params: Record<string, unknown>,
		): Promise<JobView> => {
			const started = await rig.jobs.start(kind, params as never);
			return finished(started.id);
		};

		beforeAll(async () => {
			work = mkdtempSync(join(tmpdir(), "neo-box-mv-"));
			stopSecond();
			startSecond();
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
			local = createMockVm();
			for (const m of await local.list()) {
				await local.power(m.name, "forceOff").catch(() => undefined);
				await local.deleteMachine(m.name, { deleteDisks: true });
			}
			const described = local.describeImage.bind(local);
			local.describeImage = async (file, format) =>
				format === "raw"
					? JSON.stringify({ format, "virtual-size": statSync(file).size })
					: described(file, format);
			driver = createRemoteVm({ connection, box: BOX_ID, local });
			box2Helper = createBoxHelper(connection);
			const composite = createCompositeVm({ local });
			composite.attach(
				BOX_ID,
				driver,
				connectionLink(connection, "box-2"),
				box2Helper,
			);
			// real UEFI variables are larger than what the unit tests allow: the limit of the real helper
			h1 = boxHelper({ maxBytes: FIRMWARE_MAX_BYTES });
			rig = await makeRig({
				vm: composite as never,
				boxName: () => "box 2",
				hostHelper: clientOf(h1),
			});
			deps = moveDeps({
				rig,
				composite,
				helper: clientOf(h1),
				box: BOX_ID,
				online: () => connection.state.link === "online",
				fast: false,
			});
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

		test("what box 2 says about itself is what the move checks need: processor, UEFI, TPM", async () => {
			const caps = await driver.capabilities();
			// a processor of the ARM kind names no vendor: null is an answer, and the check then compares nothing
			expect(caps.host).toBeDefined();
			expect([null, "string"]).toContain(
				caps.host?.cpu.vendor === null ? null : typeof caps.host?.cpu.vendor,
			);
			expect(caps.host?.uefi).toBe(true);
			expect(caps.host?.tpm).toBe(true);
			// (a named model list is empty on an ARM box: the check then says it could not look at a fixed model)
			expect(Array.isArray(caps.host?.cpu.models)).toBe(true);
		});

		test("a new raw volume takes no room, and a piece written at an offset leaves the rest of the file a hole", async () => {
			const volume = "mv-sparse.img";
			await driver.createVolume("neo-vms", volume, 64 * MIB, "raw", {
				sparse: true,
			});
			const path = virsh("vol-path", "--pool", "neo-vms", volume).trim();
			const used = () => {
				const [blocks, unit] = second(["stat", "-c", "%b %B", path])
					.trim()
					.split(" ");
				return Number(blocks) * Number(unit);
			};
			const empty = used();
			await driver.writeVolume(
				"neo-vms",
				volume,
				MIB,
				Readable.from([randomBytes(MIB)]),
				{ offset: 60 * MIB },
			);
			const written = used();
			process.stderr.write(
				`[box-vm-move] raw 64 MiB: ${empty} bytes used when new, ${written} after 1 MiB at 60 MiB\n`,
			);
			expect(empty).toBeLessThan(4 * MIB);
			expect(written).toBeLessThan(8 * MIB);
			await driver.deleteVolume("neo-vms", volume);
		}, 300_000);

		test("a stopped machine with UEFI and a TPM goes from box 2 to box 1 and back: the original keeps its firmware state untouched", async () => {
			const name = "mv-real";
			const volume = `${name}-disk0.qcow2`;
			await driver.createVolume("neo-vms", volume, 64 * MIB, "qcow2");
			const caps = await driver.capabilities();
			const base = minimalSpec(name, caps, { tpm: true });
			await driver.define({
				...base,
				disks: base.disks.map((d) => ({ ...d, volume })),
			});
			const uuid = (await driver.get(name))?.id as string;
			// the machine has run once: UEFI variables and a TPM state exist, and it is stopped
			await driver.power(name, "start");
			await waitState(name, "running");
			await driver.power(name, "forceOff");
			await waitState(name, "stopped");
			const before = await box2Helper.call("vm.firmware.read", { name, uuid });
			expect(before.nvram).not.toBeNull();
			expect((before.tpm ?? []).length).toBeGreaterThan(0);
			const nvramFile = `${NVRAM_DIR}/${name}_VARS.qcow2`;
			const nvramBefore = second(["sha256sum", nvramFile]).split(" ")[0];
			await rig.machines.refresh();

			// the checks of this container: the NAT network is refused with a reason, nothing else is wrong with the machine
			const checks = await moveChecks(deps.startDeps, {
				name,
				to: "local",
			});
			// (box 1 here is a mock with an x86_64 processor and box 2 an arm64 container: that is refused too)
			for (const id of ["snapshots", "disks", "space", "names"])
				expect(checks.checks.find((c) => c.id === id)?.ok, id).toBe(true);
			expect(checks.checks.find((c) => c.id === "network")?.ok).toBe(false);
			expect(checks.checks.find((c) => c.id === "firmware")?.ok).toBe(false);

			// box 2 -> box 1
			const there = await startJob("machine.move", {
				name,
				uuid,
				from: BOX_ID,
				to: "local",
				backup: false,
			});
			expect(there.state, there.message).toBe("succeeded");
			// box 1 has the machine with the same UUID and the firmware state of box 2, box 2 has no definition any more
			expect((await local.get(name))?.id).toBe(uuid);
			expect(await driver.get(name)).toBeNull();
			const moved = h1.state.get(uuid);
			expect(moved?.nvram).toBe(before.nvram);
			expect(moved?.tpm?.map((f) => f.name)).toEqual(
				before.tpm?.map((f) => f.name),
			);
			// the original is kept: its disk, its UEFI variables and its TPM state are where they were
			expect(virsh("vol-list", "--pool", "neo-vms").includes(volume)).toBe(
				true,
			);
			expect(second(["sha256sum", nvramFile]).split(" ")[0]).toBe(nvramBefore);
			second(["ls", `${TPM_DIR}/${uuid}`]);
			expect(
				virsh("list", "--all", "--name")
					.split("\n")
					.map((l) => l.trim()),
			).not.toContain(name);

			// and back: the original is defined again from what the row kept, with its own firmware state
			const row = rig.machines.originals.get(uuid);
			expect(row?.state).toBe("kept");
			const back = await startJob("machine.moveback", { name, uuid });
			expect(back.state, back.message).toBe("succeeded");
			expect((await driver.get(name))?.id).toBe(uuid);
			expect(await local.get(name)).toBeNull();
			expect(second(["sha256sum", nvramFile]).split(" ")[0]).toBe(nvramBefore);
			expect(rig.machines.originals.get(uuid)).toBeNull();
			await driver.power(name, "start");
			await waitState(name, "running");
			await driver.power(name, "forceOff");
			await waitState(name, "stopped");
		}, 900_000);

		test("a machine with UEFI and a TPM moves back to box 2 after its original there was deleted: the files the original left are replaced", async () => {
			const name = "mv-again";
			const volume = `${name}-disk0.qcow2`;
			await driver.createVolume("neo-vms", volume, 64 * MIB, "qcow2");
			const base = minimalSpec(name, await driver.capabilities(), {
				tpm: true,
			});
			await driver.define({
				...base,
				disks: base.disks.map((d) => ({ ...d, volume })),
			});
			const uuid = (await driver.get(name))?.id as string;
			// it has run once: libvirt and swtpm made its UEFI variables and its TPM state
			await driver.power(name, "start");
			await waitState(name, "running");
			await driver.power(name, "forceOff");
			await waitState(name, "stopped");
			await rig.machines.refresh();
			const move = (from: BoxId, to: BoxId) =>
				startJob("machine.move", { name, uuid, from, to, backup: false });
			const there = await move(BOX_ID, "local");
			expect(there.state, there.message).toBe("succeeded");

			// the original is deleted: its disk goes, its firmware files stay in libvirt's folders with no machine that owns them
			const row = rig.machines.originals.get(uuid);
			if (!row) throw new Error("the move kept no original");
			await deleteOriginal(envFor(deps.startDeps, row), row);
			expect(virsh("vol-list", "--pool", "neo-vms").includes(volume)).toBe(
				false,
			);
			const left = await box2Helper.call("vm.firmware.read", { name, uuid });
			expect(left.nvram).not.toBeNull();
			expect((left.tpm ?? []).length).toBeGreaterThan(0);
			const nvramLeft = second([
				"sha256sum",
				`${NVRAM_DIR}/${name}_VARS.qcow2`,
			]).split(" ")[0] as string;

			// the machine writes its own state on box 1, and goes back to box 2
			const nvram = randomBytes(64 * 1024).toString("base64");
			const tpm = [
				{
					name: "tpm2-00.permall",
					data: randomBytes(2048).toString("base64"),
				},
			];
			h1.state.set(uuid, { nvram, tpm }, name);
			await rig.machines.refresh();
			const back = await move("local", BOX_ID);
			expect(back.state, back.message).toBe("succeeded");
			expect((await driver.get(name))?.id).toBe(uuid);
			expect(await local.get(name)).toBeNull();
			const got = await box2Helper.call("vm.firmware.read", { name, uuid });
			expect(got.nvram).toBe(nvram);
			expect(got.tpm).toEqual(tpm);
			expect(
				second([
					"sh",
					"-c",
					`ls ${NVRAM_DIR} ${TPM_DIR}/${uuid}/tpm2 | grep -E 'neo-(new|prev|none)' || true`,
				]).trim(),
			).toBe("");
			// what the move replaced is kept on the real file system, by the helper in its sandbox: root's alone
			const aside = `/var/lib/libvirt/neo-firmware/${uuid}`;
			expect(
				second(["sh", "-c", `sha256sum ${aside}/*-nvram/${name}_VARS.qcow2`]),
			).toContain(nvramLeft);
			second(["sh", "-c", `ls ${aside}/*-tpm/tpm2-00.permall`]);
			expect(
				second([
					"sh",
					"-c",
					`find ${aside} -type f ! -perm 600; find ${aside} -type d ! -perm 700; find ${aside} ! -user root`,
				]).trim(),
			).toBe("");
		}, 900_000);

		test("a real qcow2 image with data goes from box 2 to box 1 byte for byte, and box 1 looks at its header before the original is given up", async () => {
			const name = "mv-q2";
			const volume = `${name}-disk0.qcow2`;
			await driver.createVolume("neo-vms", volume, 64 * MIB, "qcow2");
			const path = virsh("vol-path", "--pool", "neo-vms", volume).trim();
			// real data in a real qcow2 image (not a fixture): random bytes converted into the file of the volume
			const raw = `${WORK_IN_BOX}/${name}.raw`;
			second(["sh", "-c", `head -c ${3 * MIB} /dev/urandom > ${raw}`]);
			second(["qemu-img", "convert", "-f", "raw", "-O", "qcow2", raw, path]);
			second(["rm", "-f", raw]);
			virsh("pool-refresh", "neo-vms");
			const base = minimalSpec(name, await driver.capabilities(), {});
			await driver.define({
				...base,
				disks: base.disks.map((d) => ({ ...d, volume })),
			});
			const uuid = (await driver.get(name))?.id as string;
			await rig.machines.refresh();
			const onBox2 = second(["sha256sum", path]).split(" ")[0];

			const done = await startJob("machine.move", {
				name,
				uuid,
				from: BOX_ID,
				to: "local",
				backup: false,
			});
			expect(done.state, done.message).toBe("succeeded");
			expect((await local.get(name))?.id).toBe(uuid);
			expect(await driver.get(name)).toBeNull();
			const read = await local.readVolume("neo-vms", volume);
			const parts: Buffer[] = [];
			for await (const c of read.stream) parts.push(c as Buffer);
			const copy = Buffer.concat(parts);
			expect(sha(copy)).toBe(onBox2);
			// a qcow2 image that names nothing else: the header box 1 looked at
			expect(readQcow2Head(copy.subarray(0, 2 * MIB))).toMatchObject({
				qcow2: true,
				backing: null,
			});
			// the original on box 2 is kept
			expect(virsh("vol-list", "--pool", "neo-vms").includes(volume)).toBe(
				true,
			);
		}, 900_000);

		test("a disk that is mostly empty goes from box 1 to box 2 in pieces at their offsets, and the machine is defined there with its firmware state", async () => {
			const name = "mv-in";
			const volume = `${name}-disk0.qcow2`;
			const data = Buffer.concat([
				qcow2Header({ sizeBytes: 64 * MIB }),
				randomBytes(3 * MIB),
				Buffer.alloc(40 * MIB),
				randomBytes(2 * MIB),
			]);
			await local.createVolume("neo-vms", volume, 64 * MIB, "qcow2");
			await local.writeVolume(
				"neo-vms",
				volume,
				data.length,
				Readable.from(data),
			);
			// a machine of the architecture of box 2 (the mock of box 1 defines any)
			const base = minimalSpec(name, await driver.capabilities(), {
				tpm: true,
			});
			await local.define({
				...base,
				disks: base.disks.map((d) => ({ ...d, volume })),
			});
			const uuid = (await local.get(name))?.id as string;
			const nvram = randomBytes(64 * 1024).toString("base64");
			const tpm = [
				{
					name: "tpm2-00.permall",
					data: randomBytes(2048).toString("base64"),
				},
			];
			h1.state.set(uuid, { nvram, tpm }, name);
			await rig.machines.refresh();

			const done = await startJob("machine.move", {
				name,
				uuid,
				from: "local",
				to: BOX_ID,
				backup: false,
			});
			expect(done.state, done.message).toBe("succeeded");
			const info = await driver.get(name);
			expect(info?.id).toBe(uuid);
			expect(info?.state).toBe("stopped");
			// The disk's picture that the move wrote down is still the one the box gives after the define and the commit: the undo of a
			// move takes another one for a copy that has run or was written to.
			const noted =
				rig.machines.originals.facts(uuid)?.disks[`neo-vms/${volume}`];
			expect(noted).toBeTruthy();
			expect(await volumePicture(driver, "neo-vms", volume)).toBe(noted);
			// the file on box 2 is the file of box 1, byte for byte
			const read = await driver.readVolume("neo-vms", volume);
			const parts: Buffer[] = [];
			for await (const c of read.stream) parts.push(c as Buffer);
			expect(sha(Buffer.concat(parts))).toBe(sha(data));
			// the firmware state arrived through the real helper
			const got = await box2Helper.call("vm.firmware.read", { name, uuid });
			expect(got.nvram).toBe(nvram);
			expect(got.tpm?.map((f) => f.data)).toEqual(tpm.map((f) => f.data));
			// nothing of the helper's work is left beside the files
			expect(
				second([
					"sh",
					"-c",
					`ls ${NVRAM_DIR} ${TPM_DIR}/${uuid}/tpm2 | grep -E 'neo-(new|prev|none)' || true`,
				]).trim(),
			).toBe("");
			// the empty part was not written: the file on box 2 takes less than the data
			const path = virsh("vol-path", "--pool", "neo-vms", volume).trim();
			const [blocks, unit] = second(["stat", "-c", "%b %B", path])
				.trim()
				.split(" ");
			const used = Number(blocks) * Number(unit);
			process.stderr.write(
				`[box-vm-move] ${data.length / MIB} MiB with 40 MiB empty: ${used} bytes used on box 2\n`,
			);
			expect(used).toBeLessThan(data.length - 20 * MIB);
			// the original on box 1 is kept: the machine is not defined there, the disk is
			expect(await local.get(name)).toBeNull();
			expect((await local.volumes("neo-vms")).map((v) => v.name)).toContain(
				volume,
			);
		}, 900_000);

		test("a machine renamed on box 2 with virsh keeps its UEFI file: a new machine and a move under the old name are refused", async () => {
			const old = "mv-old";
			const renamed = "mv-renamed";
			// a disk name of its own, so that the refusal is not about the disk
			const volume = `${renamed}-disk0.qcow2`;
			await driver.createVolume("neo-vms", volume, 64 * MIB, "qcow2");
			const base = minimalSpec(old, await driver.capabilities(), {});
			await driver.define({
				...base,
				disks: base.disks.map((d) => ({ ...d, volume })),
			});
			// it has run once, so libvirt made the UEFI file from the template
			await driver.power(old, "start");
			await waitState(old, "running");
			await driver.power(old, "forceOff");
			await waitState(old, "stopped");
			virsh("domrename", old, renamed);
			const file = `${NVRAM_DIR}/${old}_VARS.qcow2`;
			// libvirt keeps the file of the old name: this is what every refusal below is about
			expect(virsh("dumpxml", renamed)).toContain(file);
			const sum = () => second(["sha256sum", file]).split(" ")[0];
			const before = sum();
			await rig.machines.refresh();

			const create = createMachineCreateJob({
				stagingDir: work,
				stepDelayMs: () => 0,
			});
			await expect(
				create.run({
					signal: new AbortController().signal,
					step: () => {},
					progress: () => {},
					log: () => {},
					id: "abcdef012345",
					params: MachineCreateParams.parse({
						name: old,
						preset: "linux",
						source: { kind: "blank" },
						vcpus: 1,
						memoryMiB: 1024,
						diskGiB: 1,
						diskBus: "virtio",
						network: { kind: "nat" },
						startAfter: false,
						uuid: randomUUID(),
						box: BOX_ID,
					}),
					host: { vm: deps.startDeps.vm } as unknown as HostDrivers,
				} as never),
			).rejects.toThrow(/belongs to a machine that is there \(mv-renamed\)/);
			expect(await driver.get(old)).toBeNull();

			// a machine of the old name on box 1, with variables of its own, is not moved onto that file
			const mine = `${old}-disk0.qcow2`;
			await local.createVolume("neo-vms", mine, 64 * MIB, "qcow2");
			await local.define({
				...base,
				disks: base.disks.map((d) => ({ ...d, volume: mine })),
			});
			const uuid = (await local.get(old))?.id as string;
			h1.state.set(
				uuid,
				{ nvram: randomBytes(64 * 1024).toString("base64"), tpm: null },
				old,
			);
			await rig.machines.refresh();
			const moved = await startJob("machine.move", {
				name: old,
				uuid,
				from: "local",
				to: BOX_ID,
				backup: false,
			});
			expect(moved.state).toBe("failed");
			expect(moved.message).toMatch(
				/belong to a machine defined there \(mv-renamed\)/,
			);
			expect((await local.get(old))?.id).toBe(uuid);
			expect(await driver.get(old)).toBeNull();

			// the renamed machine's file is what it was, and it still starts from it
			expect(sum()).toBe(before);
			await driver.power(renamed, "start");
			await waitState(renamed, "running");
			await driver.power(renamed, "forceOff");
			await waitState(renamed, "stopped");
		}, 900_000);

		test("the connection is cut while the disk is copied: the job fails, nothing of the move is left on box 2, the machine is defined on box 1 only", async () => {
			const name = "mv-cut";
			const volume = `${name}-disk0.qcow2`;
			const data = Buffer.concat([
				qcow2Header({ sizeBytes: 64 * MIB }),
				randomBytes(48 * MIB),
			]);
			await local.createVolume("neo-vms", volume, 64 * MIB, "qcow2");
			await local.writeVolume(
				"neo-vms",
				volume,
				data.length,
				Readable.from(data),
			);
			const base = minimalSpec(name, await driver.capabilities(), {});
			await local.define({
				...base,
				disks: base.disks.map((d) => ({ ...d, volume })),
			});
			const uuid = (await local.get(name))?.id as string;
			await rig.machines.refresh();
			// the agent dies when the first bytes of the disk are sent (inside the stream: a call that only has to wait for the
			// connection to come back would not be a cut)
			const streamOf = connection.streamWithResult.bind(connection);
			let killed = false;
			(connection as { streamWithResult: unknown }).streamWithResult = async (
				...args: Parameters<typeof streamOf>
			) => {
				const out = await streamOf(...args);
				if (args[0] === "vm.volume.write" && !killed) {
					const stream = out.stream as unknown as {
						write: (...a: unknown[]) => boolean;
					};
					const write = stream.write.bind(stream);
					stream.write = (...a: unknown[]) => {
						if (!killed) {
							killed = true;
							runSecond(["pkill", "-f", "dist/agent/main.js"]);
						}
						return write(...a);
					};
				}
				return out;
			};
			const view = await startJob("machine.move", {
				name,
				uuid,
				from: "local",
				to: BOX_ID,
				backup: false,
			});
			(connection as { streamWithResult: unknown }).streamWithResult = streamOf;
			expect(view.state).toBe("failed");
			await until((s) => s.link === "online", 120_000);
			// the panel looks at both boxes and settles it: the machine is on box 1, nothing is on box 2
			await new MoveRecovery({
				originals: rig.machines.originals,
				activeJobs: () => [],
				env: (row) => envFor(deps.startDeps, row),
				watch: () => () => {},
				log: () => {},
			}).sweep();
			expect((await local.get(name))?.id).toBe(uuid);
			expect(await driver.get(name)).toBeNull();
			expect(virsh("vol-list", "--pool", "neo-vms").includes(volume)).toBe(
				false,
			);
			expect(rig.machines.originals.get(uuid)).toBeNull();
		}, 900_000);

		/** Makes a machine on one box whose installer lies on the other: the create job copies it and reads it back first. */
		const createWithImage = async (o: {
			name: string;
			on: BoxId | "local";
			from: BoxId | "local";
			image: { pool: "neo-iso" | "neo-nas"; volume: string };
			bytes: number;
			there?: boolean;
		}) => {
			const steps: string[] = [];
			await createMachineCreateJob({
				stagingDir: work,
				stepDelayMs: () => 0,
			}).run({
				signal: new AbortController().signal,
				step: (i: number, state: string) => {
					steps[i] = state;
				},
				progress: () => {},
				log: () => {},
				id: randomBytes(6).toString("hex"),
				dir: work,
				params: MachineCreateParams.parse({
					name: o.name,
					preset: "linux",
					source: { kind: "iso", image: o.image, from: o.from },
					vcpus: 1,
					memoryMiB: 1024,
					diskGiB: 1,
					diskBus: "virtio",
					network: { kind: "nat" },
					startAfter: false,
					uuid: randomUUID(),
					box: o.on,
					copies: [
						{
							image: o.image,
							from: o.from,
							bytes: o.bytes,
							there: o.there ?? false,
						},
					],
				}),
				host: { vm: deps.startDeps.vm } as unknown as HostDrivers,
			} as never);
			return steps;
		};
		/** Random data around a long run of zeros: what a copy that skips the zeros has to get right. */
		const installer = () =>
			Buffer.concat([
				randomBytes(MIB + 17),
				Buffer.alloc(6 * MIB),
				randomBytes(MIB),
			]);
		/** The SHA-256 of a library file of box 2, taken by the box's own tools. */
		const onTwo = (volume: string) =>
			second([
				"sha256sum",
				virsh("vol-path", "--pool", "neo-iso", volume).trim(),
			]).split(" ")[0];
		const contentOf = async (volume: string) => {
			const parts: Buffer[] = [];
			const read = await local.readVolume("neo-iso", volume);
			for await (const part of read.stream) parts.push(part as Buffer);
			return Buffer.concat(parts);
		};

		test("a library image of box 1 is copied into box 2's library for a new machine there, and reads back with the same SHA-256", async () => {
			const volume = "copy-library.iso";
			const data = installer();
			await local.createVolume("neo-iso", volume, data.length, "raw");
			await local.writeVolume(
				"neo-iso",
				volume,
				data.length,
				Readable.from([data]),
			);
			const image = { pool: "neo-iso" as const, volume };

			const steps = await createWithImage({
				name: "copy-one",
				on: BOX_ID,
				from: "local",
				image,
				bytes: data.length,
			});

			expect(steps).toEqual(["done", "done", "done"]);
			expect(onTwo(volume)).toBe(sha(data));
			expect(virsh("dumpxml", "copy-one")).toContain(volume);
			// there already: a second machine compares it, reading box 2's file through the connection
			await createWithImage({
				name: "copy-again",
				on: BOX_ID,
				from: "local",
				image,
				bytes: data.length,
				there: true,
			});
			expect(onTwo(volume)).toBe(sha(data));
		}, 900_000);

		// Box 1 is the mock here, so its NAS share is a folder: how a box reads a real network share is not covered.
		test("an image in box 1's NAS folder is copied into box 2's library, and reads back with the same SHA-256", async () => {
			const volume = "copy-nas.iso";
			const data = installer();
			const share = join(work, "nas-share");
			mkdirSync(share);
			writeFileSync(join(share, volume), data);
			await local.setNasPools([{ pool: "neo-nas", path: share }]);

			await createWithImage({
				name: "copy-nas",
				on: BOX_ID,
				from: "local",
				image: { pool: "neo-nas", volume },
				bytes: data.length,
			});

			expect(onTwo(volume)).toBe(sha(data));
			expect(virsh("dumpxml", "copy-nas")).toContain(volume);
		}, 900_000);

		test("an image of box 2 is read from its libvirt into box 1's library with the same SHA-256", async () => {
			const volume = "copy-back.iso";
			const data = installer();
			await driver.createVolume("neo-iso", volume, data.length, "raw");
			await driver.writeVolume(
				"neo-iso",
				volume,
				data.length,
				Readable.from([data]),
			);
			expect(onTwo(volume)).toBe(sha(data));

			await createWithImage({
				name: "copy-back",
				on: "local",
				from: BOX_ID,
				image: { pool: "neo-iso", volume },
				bytes: data.length,
			});

			expect(sha(await contentOf(volume))).toBe(sha(data));
		}, 900_000);
	},
);
