import { createHash, randomBytes } from "node:crypto";
import { Readable } from "node:stream";
import { type MockVm, qcow2Header } from "@neo/host";
import { BackupManifest } from "@neo/shared";
import { type TestLayers, testLayers } from "../agent/layers-rig.js";
import {
	type startTestBox,
	startTestHost,
	type TestHost,
} from "../agent/test-rig.js";
import { boxHelper, FAST_WAIT } from "./box-test-helper.js";
import { finished, makeRig, type Rig } from "./test-rig.js";

// For the tests of direct backups of a machine on box 2: the real agent behind a pipe with its real layer units (run in this
// process) over a mock host, and box 1's engine, job and recovery in front with a fake restic repository.

export const NAME = "box-vm-1";
export const OTHER = "box-vm-2";
export const GIB = 2 ** 30;
const DISK = 64 * 2 ** 20;

export interface StreamRig {
	th: TestHost;
	rig: Rig;
	layers: TestLayers;
	bh: ReturnType<typeof boxHelper>;
	/** What each disk of `NAME` holds, in the order of its targets. */
	content: Buffer[];
	/** A backup of `name` from the start to the end of its job. */
	backup(name?: string): Promise<{
		id: string;
		jobId: string;
		state: string;
		message: string;
		note: string | null;
	}>;
	heads(): number;
	/** The layers that are on box 2 now. */
	left(): Promise<number>;
	/** Whether the machine runs on a layer. */
	layered(name?: string): Promise<boolean>;
	/** The job hears "held" whatever the unit does, and no renewal reaches the unit. Answers how to give the job its ears back. */
	blind(): () => void;
	/** The lease of the unit runs out: nobody renews it from now on, and 5 minutes pass. Waits until it has ended by itself. */
	lease(id: string): Promise<void>;
	/** The box is away for a short while: its sessions die now and it answers again after `ms`. */
	awayFor(ms: number): void;
	manifest(): BackupManifest;
	dispose(): Promise<void>;
}

export async function fill(vm: MockVm, volume: string): Promise<Buffer> {
	const data = Buffer.concat([
		qcow2Header({ sizeBytes: DISK }),
		randomBytes(200_000),
	]);
	await vm.writeVolume("neo-vms", volume, data.length, Readable.from([data]));
	return data;
}

export const sha = (data: Buffer) =>
	createHash("sha256").update(data).digest("hex");

export async function streamRig(
	o: {
		names?: string[];
		/** The machines are started (the default). */
		running?: boolean;
		/** Disks of `NAME`. */
		disks?: 1 | 2;
		rig?: Parameters<typeof makeRig>[0];
		/** More of the box, or less: `units: false` is an agent without layer units. */
		units?: boolean;
		agentOps?: NonNullable<Parameters<typeof startTestBox>[0]>["agentOps"];
	} = {},
): Promise<StreamRig> {
	const names = o.names ?? [NAME];
	const bh = boxHelper();
	let layers!: TestLayers;
	const th = await startTestHost(names, undefined, bh.helper, (vm) => {
		layers = testLayers(vm);
		return {
			...(o.units === false
				? {}
				: { layers: layers.deps, volumeLocks: layers.locks }),
			...(o.agentOps ? { agentOps: o.agentOps } : {}),
		};
	});
	const content: Buffer[] = [];
	for (const name of names) {
		if (name === NAME && o.disks === 2)
			await th.box.vm.addDisk(name, GIB, "virtio");
		for (const disk of (await th.box.vm.get(name))?.disks ?? []) {
			if (disk.readonly || !disk.volume) continue;
			const data = await fill(th.box.vm, disk.volume);
			if (name === NAME) content.push(data);
		}
		if (o.running !== false) await th.box.vm.power(name, "start");
	}
	const rig = await makeRig({
		restic: true,
		vm: th.composite as never,
		boxName: () => "box 2",
		awayWait: FAST_WAIT,
		watch: { everyMs: 10 },
		busyWait: { maxMs: 400, pollMs: 10 },
		lostMs: 150,
		...o.rig,
	});
	await rig.machines.refresh();
	const heads = () =>
		(rig.restic?.repo?.snapshots ?? []).filter((s) =>
			s.tags.includes("part:head"),
		);
	const blind = () => {
		const keeper = th.box.driver.layers;
		const real = keeper?.keep;
		if (!keeper || !real) throw new Error("the box keeps no layers");
		keeper.keep = async () => ({
			phase: "held",
			cause: null,
			overlayBytes: 0,
			freeBytes: 0,
		});
		return () => {
			keeper.keep = real;
		};
	};
	return {
		th,
		rig,
		layers,
		bh,
		content,
		blind,
		async backup(name = NAME) {
			const started = await rig.backups.run({ name });
			const view = await finished(rig.jobs, started.jobId);
			return {
				id: started.backupId,
				jobId: started.jobId,
				state: view.state,
				message: view.message ?? "",
				note: rig.backups.store.get(started.backupId)?.message ?? null,
			};
		},
		heads: () => heads().length,
		left: async () => (await th.box.vm.backupLayers()).layers.length,
		layered: async (name = NAME) =>
			((await th.box.vm.get(name))?.disks ?? []).some((d) =>
				d.volume?.includes(".neo-bk-"),
			),
		async lease(id) {
			const see = blind();
			// a renewal that is on its way is seen by the unit first
			await new Promise((r) => setTimeout(r, 30));
			layers.skip(5 * 60_000);
			await layers.ended(id);
			see();
		},
		awayFor(ms) {
			th.box.setAway(true);
			setTimeout(() => th.box.setAway(false), ms);
		},
		manifest: () =>
			BackupManifest.parse(
				JSON.parse(
					heads().at(-1)?.files?.get("/vm/manifest.json")?.toString() ?? "{}",
				),
			),
		async dispose() {
			rig.dispose();
			layers.stop();
			await th.stop();
			bh.dispose();
		},
	};
}
