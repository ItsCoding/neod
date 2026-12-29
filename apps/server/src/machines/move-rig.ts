import { Readable } from "node:stream";
import {
	type CompositeVm,
	connectionLink,
	createCompositeVm,
	createMockVm,
	type HelperClient,
	type MockVm,
	qcow2Header,
} from "@neo/host";
import type { BoxId, MachineDetail, VmPoolName } from "@neo/shared";
import { minimalSpec } from "../../../../packages/host/src/contract/vm.contract.js";
import { startTestBox, type TestBox } from "../agent/test-rig.js";
import { boxHelper } from "../backups/box-test-helper.js";
import { makeRig, type Rig } from "../backups/test-rig.js";
import {
	createMachineMoveBackJob,
	createMachineMoveJob,
	type MoveJobDeps,
} from "../jobs/kinds/machine-move.js";
import { volumeSeen } from "../jobs/leftovers.js";
import type { JobImpl } from "../jobs/service.js";
import { MoveRecovery, type MoveRecoveryDeps } from "./move-recovery.js";
import { readMoveSpeed, writeMoveSpeed } from "./move-speed.js";
import {
	envFor,
	type MoveStartDeps,
	startMove,
	startMoveBack,
} from "./move-start.js";
import { OriginalStore } from "./originals.js";
import { rigDisks } from "./places-rig.js";

// Two boxes for the tests of a move: box 1 (a mock host, with its own firmware helper) and box 2 (the real agent in this process behind a
// pipe, with its own firmware helper), a composite driver over both, the backup rig with its machine service and jobs, and the move jobs.
// The machine `mv-1` is on box 1 unless `onBox2` says otherwise.

export const MV = "mv-1";
export const NEW_MAC = "02:00:00:00:00:";
const MIB = 2 ** 20;
export const NVRAM = Buffer.from("NVRAM-OF-THE-MACHINE").toString("base64");
export const TPM = [
	{
		name: "tpm2-00.permall",
		data: Buffer.from("SEALED-KEYS-OF-THE-MACHINE").toString("base64"),
	},
];

export interface MoveRigOptions {
	/** The machine is on box 2 and goes to box 1. */
	onBox2?: boolean;
	running?: boolean;
	/** What the two boxes are like (processor, UEFI, TPM, gateway, bridges). */
	hostOne?: Parameters<typeof createMockVm>[0] extends infer O
		? O extends { host?: infer H }
			? H
			: never
		: never;
	hostTwo?: MoveRigOptions["hostOne"];
	poolBytesTwo?: number;
	/** No firmware state for the machine (a BIOS machine). */
	noFirmware?: boolean;
	/** The pool of a data disk of box 1 the machine's disk lies in (default: the machine storage). */
	pool?: Exclude<VmPoolName, "neo-vms">;
	/** The machine has a TPM (default: its definition says none). */
	tpm?: boolean;
	/** The machine boots with Secure Boot (firmware `uefi-secure`). */
	secureBoot?: boolean;
	/** The machine's firmware state (default: NVRAM and TPM). */
	firmware?: {
		nvram: string | null;
		tpm: { name: string; data: string }[] | null;
	};
}

export interface MoveRig {
	local: MockVm;
	box: TestBox;
	composite: CompositeVm;
	rig: Rig;
	/** The firmware of box 1 and of box 2 (by machine UUID) and their call logs. */
	h1: ReturnType<typeof boxHelper>;
	h2: ReturnType<typeof boxHelper>;
	uuid: string;
	deps: MoveJobDeps;
	startDeps: MoveStartDeps;
	/** The box the machine is on, and the one it goes to. */
	src: MockVm;
	dst: MockVm;
	srcBox: BoxId;
	dstBox: BoxId;
	srcHelper: ReturnType<typeof boxHelper>;
	dstHelper: ReturnType<typeof boxHelper>;
	move(opts?: { backup?: boolean }): Promise<{ jobId: string }>;
	moveBack(): Promise<{ jobId: string }>;
	detail(box: "src" | "dst"): Promise<MachineDetail | null>;
	dispose(): Promise<void>;
}

async function empty(
	opts: Parameters<typeof createMockVm>[0],
): Promise<MockVm> {
	const vm = createMockVm(opts);
	for (const m of await vm.list()) {
		await vm.power(m.name, "forceOff").catch(() => undefined);
		await vm.deleteMachine(m.name, { deleteDisks: true });
	}
	return vm;
}

/** A stopped machine with one qcow2 disk in `neo-vms` on the LAN bridge (the machines of `addMachine` are on the NAT network). */
async function addBridged(
	vm: MockVm,
	name: string,
	tpm = false,
	secureBoot = false,
	pool: VmPoolName = "neo-vms",
): Promise<void> {
	const caps = await vm.capabilities();
	if (pool !== "neo-vms") await vm.setDiskPool(pool, true);
	await vm.createVolume(pool, `${name}-disk0.qcow2`, 64 * MIB, "qcow2");
	const spec = minimalSpec(name, caps, { tpm });
	await vm.define({
		...spec,
		firmware: { kind: "uefi", secureBoot },
		disks: spec.disks.map((d) => ({
			...d,
			pool,
			volume: `${name}-disk0.qcow2`,
		})),
		nics: spec.nics.map((n) => ({
			...n,
			source: { kind: "bridge", bridge: "br0" },
		})),
	});
}

export const clientOf = (h: ReturnType<typeof boxHelper>): HelperClient =>
	({
		available: async () => true,
		call: (op: string, args: unknown) =>
			h.helper.call(op, args, { signal: new AbortController().signal }),
	}) as unknown as HelperClient;

export const FAST = {
	maxMs: 150,
	pollMs: 10,
	sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
};

/**
 * The deps of the move job and of its start for a rig whose second box is `box`: the same wiring the app does (`move-wiring.ts`) with the
 * rig's own services and quick waits. The real-host test uses it with a box that is reached over ssh.
 */
export function moveDeps(o: {
	rig: Rig;
	composite: CompositeVm;
	/** Box 1's helper. */
	helper: HelperClient;
	box: BoxId;
	online: () => boolean;
	/** Quick waits (the default, for the mocks); `false` for a real box, where a shutdown and a start take the time they take. */
	fast?: boolean;
}): { deps: MoveJobDeps; startDeps: MoveStartDeps } {
	const { rig, composite, box } = o;
	const deps: MoveJobDeps = {
		originals: rig.machines.originals,
		relist: () => rig.machines.refresh(),
		backup: async (name) => {
			const started = await rig.backups.run(
				{ name, target: { mount: "nas", folder: "neo-backups/vms" } },
				"manual",
				{ held: true },
			);
			return { jobId: started.jobId };
		},
		waitJob: async (id) => {
			await rig.jobs.ended(id);
			const view = rig.jobs.get(id);
			return { state: view?.state ?? "unknown", message: view?.message ?? "" };
		},
		cancelJob: (id) => rig.jobs.cancel(id),
		roomOn: async (id) => (await rig.machines.capacity(id)).pool.availableBytes,
		boxLabel: (id) => (id === "local" ? "box 1" : "box 2"),
		rememberSpeed: (from, to, bps) =>
			writeMoveSpeed(rig.db, from, to, bps, rig.now.value),
		...(o.fast === false
			? {}
			: {
					awayWait: FAST,
					shutdownWaitMs: 200,
					shutdownPollMs: 10,
					addressWaitMs: 50,
					sleep: (ms: number) =>
						new Promise<void>((r) => setTimeout(r, Math.min(ms, 5))),
				}),
	};
	rig.jobs.register(createMachineMoveJob(() => deps) as JobImpl<unknown>);
	rig.jobs.register(createMachineMoveBackJob(() => deps) as JobImpl<unknown>);
	const startDeps: MoveStartDeps = {
		machines: rig.machines,
		jobs: rig.jobs,
		vm: composite,
		helper: o.helper,
		boxLabel: deps.boxLabel,
		...(o.fast === false ? {} : { awayWait: FAST }),
		log: () => {},
		box: (id) =>
			id === "local"
				? { name: "box 1", online: true, release: "1.0.0-test" }
				: id === box
					? {
							name: "box 2",
							online: o.online(),
							release: "1.0.0-test",
						}
					: null,
		jobOn: (name) =>
			rig.jobs.list({ active: true }).find((j) => j.target === name)?.kind ??
			null,
		speed: (a, b) => readMoveSpeed(rig.db, a, b),
		backupBlocked: async () => null,
		restoreOpen: (uuid) => rig.backups.hasOpenFirmware(uuid),
	};
	return { deps, startDeps };
}

export async function moveRig(o: MoveRigOptions = {}): Promise<MoveRig> {
	const h1 = boxHelper();
	const h2 = boxHelper();
	const local = await empty({ host: o.hostOne });
	const remote = await empty({ host: o.hostTwo, poolBytes: o.poolBytesTwo });
	// A real box takes the UEFI and TPM files with a machine it deletes (`undefine --nvram --tpm`), the ones its definition names;
	// a retire keeps them.
	for (const [vm, h] of [
		[local, h1],
		[remote, h2],
	] as const) {
		const real = vm.deleteMachine.bind(vm);
		vm.deleteMachine = async (name, opts) => {
			const id = (await vm.get(name))?.id;
			const xml = id ? await vm.dumpXml(name) : "";
			await real(name, opts);
			if (id) h.undefine(id, xml);
		};
	}
	const box = await startTestBox({ vm: remote, helper: h2.helper });
	const composite = createCompositeVm({ local });
	composite.attach(
		box.id,
		box.driver,
		connectionLink(box.connection, "box-2"),
		box.helper,
	);
	const src = o.onBox2 ? remote : local;
	const dst = o.onBox2 ? local : remote;
	await addBridged(src, MV, o.tpm, o.secureBoot, o.pool);
	const uuid = (await src.get(MV))?.id as string;
	if (!o.noFirmware) {
		const hs = o.onBox2 ? h2 : h1;
		hs.state.set(uuid, o.firmware ?? { nvram: NVRAM, tpm: TPM }, MV);
	}
	// the disk holds something that is not a bare header
	const disk = `${MV}-disk0.qcow2`;
	const content = Buffer.concat([
		qcow2Header({ sizeBytes: 64 * MIB }),
		Buffer.alloc(3 * MIB + 17, 7),
	]);
	await src.writeVolume(
		o.pool ?? "neo-vms",
		disk,
		content.length,
		Readable.from(content),
	);
	if (o.running) await src.power(MV, "start");

	const rig = await makeRig({
		vm: composite as never,
		boxName: () => "box 2",
		awayWait: FAST,
		hostHelper: clientOf(h1),
		...(o.pool ? { disks: rigDisks() } : {}),
	});
	await rig.machines.refresh();
	const srcBox: BoxId = o.onBox2 ? box.id : "local";
	const dstBox: BoxId = o.onBox2 ? "local" : box.id;
	const { deps, startDeps } = moveDeps({
		rig,
		composite,
		helper: clientOf(h1),
		box: box.id,
		online: () => box.connection.state.link === "online",
	});
	return {
		local,
		box,
		composite,
		rig,
		h1,
		h2,
		uuid,
		deps,
		startDeps,
		src,
		dst,
		srcBox,
		dstBox,
		srcHelper: o.onBox2 ? h2 : h1,
		dstHelper: o.onBox2 ? h1 : h2,
		move: (opts = {}) =>
			startMove(startDeps, {
				name: MV,
				to: dstBox,
				backup: opts.backup ?? false,
			}),
		moveBack: () => startMoveBack(startDeps, { name: MV }),
		detail: async (which) => (which === "src" ? src : dst).get(MV),
		async dispose() {
			rig.dispose();
			await box.stop();
		},
	};
}

/**
 * The recovery of a panel that was restarted: a new process has none of the claims the old one held (`OriginalStore.claim` lives in
 * memory), and none of its jobs. The tests of a panel that "dies" use this one; the tests of a recovery that runs next to a live job use
 * `liveRecovery`.
 */
export function restartedRecovery(
	m: MoveRig,
	extra: Partial<MoveRecoveryDeps> = {},
): MoveRecovery {
	return new MoveRecovery({
		originals: new OriginalStore(m.rig.db),
		activeJobs: () => [],
		env: (row) => envFor(m.startDeps, row),
		watch: () => () => {},
		log: () => {},
		...extra,
	});
}

/** The recovery of the panel that runs the job: the same store (the same claims), so it sees what the job holds. */
export function liveRecovery(
	m: MoveRig,
	log: (line: string) => void = () => {},
	extra: Partial<MoveRecoveryDeps> = {},
): MoveRecovery {
	return new MoveRecovery({
		originals: m.rig.machines.originals,
		// what the wiring gives it: the jobs whose row is active (a cancelled job is no longer in that list while it still undoes)
		activeJobs: () => m.rig.jobs.list({ active: true }).map((j) => j.id),
		// the wiring's hold: the one a restore, a backup and a job take for the machine
		hold: (name) => m.rig.machines.hold(name, "move"),
		env: (row) => envFor(m.startDeps, row),
		watch: () => () => {},
		log,
		...extra,
	});
}

/** Neod dies while the machine goes back: the copy is off, its disks are noted, and nothing of it is deleted yet. */
export async function cutGoingBack(m: MoveRig): Promise<void> {
	const { originals } = m.rig.machines;
	const seen = await m.dst.volumes("neo-vms", { refresh: true });
	const mine = originals.get(m.uuid)?.targetCreated ?? [];
	originals.setFacts(m.uuid, {
		copyOff: Object.fromEntries(
			seen
				.filter((v) => mine.some((t) => t.volume === v.name))
				.map((v) => [`neo-vms/${v.name}`, volumeSeen(v) ?? "?"]),
		),
	});
	originals.update(m.uuid, { state: "going-back" });
}
