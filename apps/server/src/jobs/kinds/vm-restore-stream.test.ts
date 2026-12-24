import { createHash, randomBytes } from "node:crypto";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { qcow2Header } from "@neo/host";
import type { RestoreInput } from "@neo/shared";
import { afterEach, describe, expect, test, vi } from "vitest";
import { startTestHost } from "../../agent/test-rig.js";
import { boxHelper } from "../../backups/box-test-helper.js";
import { startRestore } from "../../backups/restore.js";
import { finished, makeRig, type Rig } from "../../backups/test-rig.js";
import { permissiveGuard } from "../../machines/guard.js";

// Restoring a streamed backup on the mock host: the disks come out of the (fake) repository straight into new volumes, checked
// before anything is defined. The backups are made by the backup job itself.

const WIN = "win11-desktop";
const GIB = 2 ** 30;
const nvramState = Buffer.from("NVRAM-VARS").toString("base64");

let rig: Rig;
let uuid: string;
let content: Buffer[];
const asked: { bytes: number; purpose: string }[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	asked.length = 0;
	rig?.dispose();
	rig = undefined as never;
});

const volumes = async () =>
	(await rig.vm.volumes("neo-vms")).map((v) => v.name).sort();
const read = async (volume: string) => {
	const { stream } = await rig.vm.readVolume("neo-vms", volume);
	return Buffer.concat(await stream.toArray());
};
const disksOf = async (name: string) =>
	(await rig.vm.get(name))?.disks.filter((d) => !d.readonly) ?? [];
const sha = (data: Buffer) => createHash("sha256").update(data).digest("hex");

async function fill(volume: string, bytes: number): Promise<Buffer> {
	const data = Buffer.concat([
		qcow2Header({ sizeBytes: GIB }),
		randomBytes(bytes),
	]);
	await rig.vm.writeVolume(
		"neo-vms",
		volume,
		data.length,
		Readable.from([data]),
	);
	return data;
}

/** The win machine with two disks, one larger than what is looked at before the first byte is written (2 MiB), backed up. */
async function backedUp({ snapshotKept = false, folder = false } = {}) {
	rig = await makeRig({
		restic: !folder,
		guard: {
			...permissiveGuard,
			check: async (input) => {
				asked.push({ bytes: input.bytes, purpose: input.purpose });
				return () => {};
			},
		},
	});
	uuid = (await rig.vm.get(WIN))?.id ?? "";
	rig.helper.setFirmware(uuid, { nvram: nvramState, tpm: [] });
	// the seeded win11 has a snapshot of its own, which keeps a machine on the copy route
	if (!snapshotKept)
		for (const s of await rig.vm.snapshots(WIN))
			await rig.vm.deleteSnapshot(WIN, s.name);
	await rig.vm.power(WIN, "forceOff");
	await rig.vm.addDisk(WIN, GIB, "virtio");
	content = [];
	let size = 3 * 1024 * 1024;
	for (const d of await disksOf(WIN)) {
		content.push(await fill(d.volume as string, size));
		size = 200_000;
	}
	await rig.vm.power(WIN, "start");
	await rig.machines.refresh();
	const made = await rig.backups.run(
		folder
			? { name: WIN, target: { mount: "nas", folder: "neo-backups/vms" } }
			: { name: WIN },
	);
	const view = await finished(rig.jobs, made.jobId);
	expect(view.state, view.message ?? "").toBe("succeeded");
	asked.length = 0;
	return made.backupId;
}

async function restore(input: Record<string, unknown>) {
	const started = await startRestore(rig.backups, input as RestoreInput);
	return finished(rig.jobs, started.jobId);
}
const asNew = (backupId: string) => ({
	backupId,
	mode: "new",
	name: "restored",
	startAfter: false,
	opId: crypto.randomUUID(),
});
const over = (backupId: string) => ({
	backupId,
	mode: "overwrite",
	confirmName: WIN,
	safetySnapshot: false,
	opId: crypto.randomUUID(),
});

/** The `n`th part of the repository, to be changed. */
function part(n: number) {
	const found = (rig.restic?.repo?.snapshots ?? []).filter((s) =>
		s.tags.includes("part:disk"),
	)[n];
	if (!found?.files) throw new Error("no such part");
	const [path, data] = [...found.files.entries()][0] as [string, Buffer];
	return {
		data,
		change: (next: Buffer) => found.files?.set(path, next),
		snapshot: found,
	};
}

/** The largest file under the staging folder. */
function largestStaged(dir = rig.stagingDir): number {
	let largest = 0;
	for (const e of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, e.name);
		if (e.isDirectory()) largest = Math.max(largest, largestStaged(path));
		else if (e.isFile()) largest = Math.max(largest, statSync(path).size);
	}
	return largest;
}

describe("a streamed backup", () => {
	test("restores as a new machine straight into the pool, with no copy of a disk here", async () => {
		const id = await backedUp();
		expect(rig.backups.store.get(id)?.diskSnapshots).toHaveLength(2);
		const real = rig.vm.writeVolume.bind(rig.vm);
		const staged: number[] = [];
		vi.spyOn(rig.vm, "writeVolume").mockImplementation(async (...args) => {
			await real(...args);
			staged.push(largestStaged());
		});
		const upload = vi.spyOn(rig.vm, "uploadVolume");
		const view = await restore(asNew(id));
		expect(view.state, view.message ?? "").toBe("succeeded");
		const made = await disksOf("restored");
		expect(made.map((d) => d.volume)).toEqual([
			"restored-vda.qcow2",
			"restored-vdb.qcow2",
		]);
		for (const [i, d] of made.entries())
			expect(sha(await read(d.volume as string))).toBe(
				sha(content[i] as Buffer),
			);
		expect(upload).not.toHaveBeenCalled();
		expect(staged).toHaveLength(2);
		for (const bytes of staged) expect(bytes).toBeLessThan(1024 * 1024);
		// no room is asked for copies of the disks in the staging folder
		expect(asked.filter((a) => a.purpose === "export")).toEqual([
			{ bytes: 0, purpose: "export" },
		]);
	});

	test("restores over the machine and gives up the old disks", async () => {
		const id = await backedUp();
		await rig.vm.power(WIN, "forceOff");
		const old = (await disksOf(WIN)).map((d) => d.volume as string);
		await fill(old[0] as string, 100);
		const view = await restore(over(id));
		expect(view.state, view.message ?? "").toBe("succeeded");
		const now = await disksOf(WIN);
		expect(now.map((d) => d.volume)).not.toEqual(old);
		for (const [i, d] of now.entries())
			expect(sha(await read(d.volume as string))).toBe(
				sha(content[i] as Buffer),
			);
		for (const volume of old) expect(await volumes()).not.toContain(volume);
	});

	const flip = (data: Buffer) => {
		const next = Buffer.from(data);
		next[next.length - 1] = (next[next.length - 1] ?? 0) ^ 1;
		return next;
	};
	const backing = (data: Buffer) => {
		const next = Buffer.from(data);
		next.writeBigUInt64BE(1024n, 8);
		return next;
	};
	const manifestMismatch = /does not match its manifest; nothing was restored/;
	for (const [what, change, message] of [
		["a changed part", flip, manifestMismatch],
		["a shorter part", (d: Buffer) => d.subarray(0, -1), manifestMismatch],
		[
			"a longer part",
			(d: Buffer) => Buffer.concat([d, Buffer.alloc(1)]),
			manifestMismatch,
		],
	] as const)
		for (const n of [0, 1])
			test(`${what} (disk ${n + 1}) restores nothing and leaves the machine as it was`, async () => {
				const id = await backedUp();
				const one = part(n);
				one.change(change(one.data));
				await rig.vm.power(WIN, "forceOff");
				const before = await volumes();
				const definition = await rig.vm.dumpXml(WIN);
				const asOver = await restore(over(id));
				expect(asOver.state).toBe("failed");
				expect(asOver.message).toMatch(message);
				expect(await volumes()).toEqual(before);
				expect(await rig.vm.dumpXml(WIN)).toBe(definition);
				const fresh = await restore(asNew(id));
				expect(fresh.state).toBe("failed");
				expect(await volumes()).toEqual(before);
				expect(await rig.vm.get("restored")).toBeNull();
			});

	for (const n of [0, 1])
		test(`a part that names a backing file (disk ${n + 1}) is refused before its first byte reaches the pool`, async () => {
			const id = await backedUp();
			const one = part(n);
			one.change(backing(one.data));
			const before = await volumes();
			const write = vi.spyOn(rig.vm, "writeVolume");
			const view = await restore(asNew(id));
			expect(view.state).toBe("failed");
			expect(view.message).toMatch(/it needs a backing file/);
			// the disks before the forged one were written, the forged one never
			expect(write).toHaveBeenCalledTimes(n);
			expect(await volumes()).toEqual(before);
			expect(await rig.vm.get("restored")).toBeNull();
		});

	test("a part that is gone from the repository restores nothing", async () => {
		const id = await backedUp();
		const gone = part(1).snapshot.id;
		const repo = rig.restic?.repo;
		if (repo) repo.snapshots = repo.snapshots.filter((s) => s.id !== gone);
		const before = await volumes();
		const view = await restore(asNew(id));
		expect(view.state).toBe("failed");
		expect(await volumes()).toEqual(before);
		expect(await rig.vm.get("restored")).toBeNull();
	});

	test("a pool that fails while a disk is written ends the restore and removes what was made", async () => {
		const id = await backedUp();
		const before = await volumes();
		vi.spyOn(rig.vm, "writeVolume").mockImplementation(
			async (_pool, _name, _bytes, source) => {
				// takes a little and breaks, like a full pool
				for await (const _chunk of source) break;
				throw new Error("the pool is full");
			},
		);
		const view = await restore(asNew(id));
		expect(view.state).toBe("failed");
		expect(view.message).toMatch(/the pool is full/);
		expect(await volumes()).toEqual(before);
		expect(await rig.vm.get("restored")).toBeNull();
	});
});

describe("onto a second box", () => {
	test("the disks go from the repository straight into that box's pool", async () => {
		const bh = boxHelper();
		const th = await startTestHost(["box-vm-1"], undefined, bh.helper);
		try {
			rig = await makeRig({
				restic: true,
				vm: th.composite as never,
				boxName: () => "box 2",
			});
			const haos = (await rig.vm.get("haos"))?.id ?? "";
			rig.helper.setFirmware(haos, { nvram: nvramState, tpm: [] });
			const volume = (await rig.vm.get("haos"))?.disks[0]?.volume as string;
			const data = Buffer.concat([
				qcow2Header({ sizeBytes: GIB }),
				randomBytes(3 * 1024 * 1024),
			]);
			await th.local.writeVolume(
				"neo-vms",
				volume,
				data.length,
				Readable.from([data]),
			);
			await rig.machines.refresh();
			const made = await rig.backups.run({ name: "haos" });
			expect((await finished(rig.jobs, made.jobId)).state).toBe("succeeded");
			expect(rig.backups.store.get(made.backupId)?.diskSnapshots).toHaveLength(
				1,
			);
			const view = await restore({
				...asNew(made.backupId),
				box: th.box.id,
			});
			expect(view.state, view.message ?? "").toBe("succeeded");
			const there = await th.box.vm.readVolume("neo-vms", "restored-vda.qcow2");
			expect(sha(Buffer.concat(await there.stream.toArray()))).toBe(sha(data));
			expect(await th.local.get("restored")).toBeNull();
		} finally {
			await th.stop();
			bh.dispose();
		}
	});
});

describe("older backups", () => {
	test("a repository backup made the copy way still restores", async () => {
		const id = await backedUp({ snapshotKept: true });
		expect(rig.backups.store.get(id)?.diskSnapshots ?? []).toHaveLength(0);
		const upload = vi.spyOn(rig.vm, "uploadVolume");
		const view = await restore(asNew(id));
		expect(view.state, view.message ?? "").toBe("succeeded");
		// the copy way: each disk is a file of the backup's own snapshot, checked here and uploaded
		expect(upload).toHaveBeenCalledTimes(2);
		expect(await disksOf("restored")).toHaveLength(2);
	});

	test("a backup folder that names a repository snapshot is refused", async () => {
		const id = await backedUp({ folder: true });
		const dir = join(rig.base, "mnt", "nas", rig.backups.get(id).path);
		const manifest = JSON.parse(
			readFileSync(join(dir, "manifest.json"), "utf8"),
		);
		manifest.v = 2;
		manifest.disks[0].snapshot = "a".repeat(64);
		const text = JSON.stringify(manifest);
		writeFileSync(join(dir, "manifest.json"), text);
		const sums = readFileSync(join(dir, "SHA256SUMS"), "utf8")
			.split("\n")
			.map((line) =>
				line.endsWith("  manifest.json")
					? `${sha(Buffer.from(text))}  manifest.json`
					: line,
			)
			.join("\n");
		writeFileSync(join(dir, "SHA256SUMS"), sums);
		const before = await volumes();
		const view = await restore(asNew(id));
		expect(view.state).toBe("failed");
		expect(view.message).toMatch(/cannot refer to repository snapshots/);
		expect(await volumes()).toEqual(before);
	});
});
