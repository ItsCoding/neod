import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createMockHelper,
	type HelperClient,
	type HostDrivers,
} from "@neo/host";
import {
	type DataDiskAttachInput,
	type DataDiskStatus,
	DRIVE_CHANGED_MESSAGE,
	driveLayoutDigest,
	NeoError,
} from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { runMigrations } from "../../db/migrate.js";
import { type Db, openDb } from "../../db/open.js";
import { JobService } from "../../jobs/service.js";
import { listDrives } from "../drives.js";
import { createDataDisks } from "./wiring.js";

// The data disks of the server: what `disk.data.*` asks of them, on the mock host's drives.

const SPARE = "ST4000VN006-3CW104-ZW60A1B2-4000787030016";
const STICK = "SanDisk_Ultra_Fit-4C530001231221108292-31914983424";

let db: Db;
let root: string;
let now = 1_000;
let lines: string[] = [];
beforeEach(() => {
	db = openDb(":memory:");
	runMigrations(db);
	root = mkdtempSync(join(tmpdir(), "neo-data-disks-"));
	lines = [];
});
afterEach(() => {
	db.$client.close();
	rmSync(root, { recursive: true, force: true });
});

interface Change {
	/** Answers instead of the mock. */
	call?: (op: string, args: unknown) => Promise<unknown> | undefined;
	status?: (answer: DataDiskStatus) => DataDiskStatus;
}

const setup = (
	change: Change = {},
	blocked: () => string | null = () => null,
) => {
	const mock = createMockHelper({ usbStick: true, dataStepMs: 0 });
	const calls: string[] = [];
	const helper = {
		...mock,
		async call(op: string, args: unknown, opts?: unknown) {
			calls.push(op);
			const instead = change.call?.(op, args);
			if (instead !== undefined) return instead;
			const answer = await mock.call(op as never, args as never, opts as never);
			return op === "datadisk.status" && change.status
				? change.status(answer as DataDiskStatus)
				: answer;
		},
	} as HelperClient;
	const jobs = new JobService({
		db,
		root,
		clock: () => now++,
		mode: "in-process",
		host: { helper } as HostDrivers,
		pollMs: 10_000,
	});
	const disks = createDataDisks({
		db,
		helper,
		jobs,
		clock: () => now++,
		log: (line) => lines.push(line),
		onError: (what, error) => lines.push(`${what}: ${String(error)}`),
		blocked,
	});
	return { disks, jobs, helper, mock, calls };
};

type Setup = ReturnType<typeof setup>;

const driveOf = async (s: Setup, id: string) => {
	const drive = (await listDrives(s.helper)).drives.find((d) => d.id === id);
	if (!drive) throw new Error("no such drive in the mock");
	return drive;
};

const erase = async (
	s: Setup,
	id: string,
	name: string,
): Promise<DataDiskAttachInput> => {
	const drive = await driveOf(s, id);
	return {
		mode: "erase",
		driveId: id,
		expect: driveLayoutDigest(drive),
		name,
		confirm: `erase ${drive.path.slice(5)}`,
	};
};

const keep = async (
	s: Setup,
	id: string,
	name: string,
): Promise<DataDiskAttachInput> => {
	const drive = await driveOf(s, id);
	return {
		mode: "keep",
		driveId: id,
		expect: driveLayoutDigest(drive),
		name,
		partition: drive.partitions[0]?.path ?? "",
		takeOver: false,
	};
};

const done = async (s: Setup, input: DataDiskAttachInput) => {
	const { jobId, slot } = await s.disks.attach(input);
	await s.jobs.ended(jobId);
	const job = s.jobs.get(jobId);
	return { job, slot };
};

const stateOf = async (s: Setup, slot = "disk1") =>
	(await s.disks.list()).disks.find((d) => d.slot === slot)?.state;

describe("setting up a disk", () => {
	test("erase: the job says each step, then the disk is remembered and listed", async () => {
		const s = setup();
		const { job, slot } = await done(s, await erase(s, SPARE, "Archive"));
		expect(job?.state).toBe("succeeded");
		expect(job?.target).toBe("Archive");
		expect(job?.steps.map((x) => [x.label, x.state])).toEqual([
			["Checking the disk again", "done"],
			["Erasing the disk", "done"],
			["Making it ready for files", "done"],
			["Protecting its place", "done"],
			["Connecting the disk", "done"],
			["Adding neod's folder", "done"],
		]);
		expect(slot).toBe("disk1");
		const list = await s.disks.list();
		expect(list.leftovers).toEqual([]);
		expect(list.disks).toEqual([
			expect.objectContaining({
				slot: "disk1",
				name: "Archive",
				path: "/srv/disks/disk1",
				state: "ready",
				fsType: "ext4",
				removable: false,
				driveId: SPARE,
			}),
		]);
		expect(list.disks[0]?.lastMountedAt).not.toBeNull();
		expect(s.disks.pathOf("disk1")).toBe("/srv/disks/disk1");
		expect(s.disks.pathOf("disk2")).toBeNull();
	});

	test("keep: nothing is erased, and the next disk takes the next place", async () => {
		const s = setup();
		const first = await done(s, await keep(s, SPARE, "Old files"));
		expect(first.job?.state).toBe("succeeded");
		expect(first.job?.steps.map((x) => x.label)).toEqual([
			"Checking the disk again",
			"Checking your files, nothing is changed",
			"Protecting its place",
			"Connecting the disk",
			"Adding neod's folder",
		]);
		expect(first.job?.steps.every((x) => x.state === "done")).toBe(true);
		expect(s.calls).not.toContain("datadisk.erase");
		const second = await done(s, await erase(s, STICK, "Stick"));
		expect(second.slot).toBe("disk2");
		expect((await s.disks.list()).disks.map((d) => d.removable)).toEqual([
			false,
			true,
		]);
	});

	test("a name another disk has is refused", async () => {
		const s = setup();
		await done(s, await keep(s, SPARE, "Archive"));
		await expect(
			s.disks.attach(await erase(s, STICK, "archive")),
		).rejects.toThrow("Another disk has that name");
	});

	test("a drive that changed since the page looked, and a partition of another drive, are refused", async () => {
		const s = setup();
		const input = await keep(s, SPARE, "Archive");
		await expect(
			s.disks.attach({ ...input, expect: "0".repeat(32) }),
		).rejects.toThrow(DRIVE_CHANGED_MESSAGE);
		await expect(
			s.disks.attach({
				...input,
				partition: "/dev/sdz1",
			} as DataDiskAttachInput),
		).rejects.toThrow("That partition is not on that drive");
		expect(s.jobs.list()).toEqual([]);
	});

	test("only a file system neod keeps can be kept", async () => {
		const s = setup();
		await expect(s.disks.attach(await keep(s, STICK, "Stick"))).rejects.toThrow(
			"neod can keep disks that were made for Linux",
		);
	});

	test("nothing is set up while neod is being updated", async () => {
		const s = setup(
			{},
			() => "neod is being updated. Wait until that is done.",
		);
		await expect(
			s.disks.attach(await keep(s, SPARE, "A")),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: "neod is being updated. Wait until that is done.",
		});
		expect(s.jobs.list()).toEqual([]);
	});

	test("one at a time, and the one under way is listed", async () => {
		let release = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		const s = setup({
			call: (op) =>
				op === "datadisk.attach"
					? held.then(() => {
							throw new NeoError("CONFLICT", "stopped by the test");
						})
					: undefined,
		});
		const { jobId } = await s.disks.attach(await keep(s, SPARE, "Archive"));
		expect(s.disks.busy()).toBe(
			"A disk is being set up or formatted. Wait until that is done.",
		);
		await expect(
			s.disks.attach(await erase(s, STICK, "Stick")),
		).rejects.toThrow("Another disk is being set up");
		expect((await s.disks.list()).disks).toEqual([
			expect.objectContaining({
				slot: "disk1",
				name: "Archive",
				state: "preparing",
			}),
		]);
		release();
		await s.jobs.ended(jobId);
		expect(s.disks.busy()).toBeNull();
		expect(s.jobs.get(jobId)).toMatchObject({
			state: "failed",
			message: "stopped by the test",
		});
		expect((await s.disks.list()).disks).toEqual([]);
	});

	test("an erased disk that could not be connected says so in its log", async () => {
		const s = setup({
			call: (op) =>
				op === "datadisk.attach"
					? Promise.reject(
							new NeoError(
								"UNAVAILABLE",
								"The disk did not mount. It may be damaged.",
							),
						)
					: undefined,
		});
		const { job } = await done(s, await erase(s, SPARE, "Archive"));
		expect(job?.state).toBe("failed");
		expect(job?.steps.map((x) => x.state)).toEqual([
			"done",
			"done",
			"failed",
			"pending",
			"pending",
			"pending",
		]);
		expect(s.jobs.logLines(job?.id ?? "", 0, 50, true).lines).toContain(
			"The disk is erased. It is not set up yet: try again.",
		);
	});

	test("every place taken is refused", async () => {
		const s = setup({
			status: () => ({
				slots: (
					[
						"disk1",
						"disk2",
						"disk3",
						"disk4",
						"disk5",
						"disk6",
						"disk7",
						"disk8",
					] as const
				).map((slot, i) => ({
					slot,
					uuid: `00000000-0000-4000-8000-00000000000${i}`,
					fsType: "ext4" as const,
					removable: false,
					unit: "inactive",
					result: "success",
					present: false,
					driveId: null,
					mounted: false,
					ours: false,
					readOnly: false,
					markerDiskId: null,
					totalBytes: null,
					freeBytes: null,
				})),
			}),
		});
		await expect(s.disks.attach(await keep(s, SPARE, "A"))).rejects.toThrow(
			"All places for disks are taken",
		);
	});
});

describe("what a disk is now", () => {
	const withSlot = (over: Partial<DataDiskStatus["slots"][number]>) => ({
		on: false,
		status(answer: DataDiskStatus): DataDiskStatus {
			return this.on
				? { slots: answer.slots.map((x) => ({ ...x, ...over })) }
				: answer;
		},
	});

	test.each([
		[{ present: false, mounted: false, ours: false, driveId: null }, "missing"],
		[{ mounted: false, ours: false }, "failed"],
		[{ ours: false }, "wrong"],
		[{ markerDiskId: "f".repeat(32) }, "wrong"],
		[{ markerDiskId: null }, "wrong"],
		[{ readOnly: true }, "read-only"],
	])("%o is told as %s", async (over, state) => {
		const change = withSlot(over);
		const s = setup({ status: (a) => change.status(a) });
		await done(s, await keep(s, SPARE, "Archive"));
		change.on = true;
		expect(await stateOf(s)).toBe(state);
		await expect(s.disks.ensureMounted("disk1")).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
	});

	test("a disk neod remembers with no unit for it is not set up", async () => {
		const s = setup();
		await done(s, await keep(s, SPARE, "Archive"));
		await s.helper.call("datadisk.detach", { slot: "disk1" });
		expect(await stateOf(s)).toBe("not-set-up");
	});

	test("a unit neod does not remember is shown, taken away only when asked, and its place is not reused", async () => {
		const s = setup();
		await done(s, await keep(s, SPARE, "Archive"));
		db.$client.exec("DELETE FROM data_disk");
		expect(await s.disks.list()).toEqual({ disks: [], leftovers: ["disk1"] });
		await s.disks.check();
		expect(lines).toEqual([
			"data disks: a set up that was cut off is still there (disk1)",
		]);
		expect(s.calls).not.toContain("datadisk.detach");
		const next = await done(s, await erase(s, STICK, "Stick"));
		expect(next.slot).toBe("disk2");
		await s.disks.clear("disk1");
		expect((await s.disks.list()).leftovers).toEqual([]);
		await expect(s.disks.clear("disk2")).rejects.toThrow(
			"neod remembers a disk there",
		);
	});
});

describe("taking a disk out of use", () => {
	test("stop and use again; a stopped disk is not connected by itself", async () => {
		const s = setup();
		await done(s, await keep(s, SPARE, "Archive"));
		await expect(s.disks.ensureMounted("disk1")).resolves.toBe(
			"/srv/disks/disk1",
		);
		await s.disks.stop("disk1");
		expect(await stateOf(s)).toBe("stopped");
		await expect(s.disks.ensureMounted("disk1")).rejects.toThrow(
			"Archive is not connected",
		);
		expect(s.calls).not.toContain("datadisk.start");
		await s.disks.retry("disk1");
		expect(await stateOf(s)).toBe("ready");
	});

	test("while a disk is being stopped nothing connects it again, and an older look does not undo the stop", async () => {
		let hold: Promise<void> | null = null;
		let release = () => {};
		const gate = () => {
			hold = new Promise<void>((resolve) => {
				release = resolve;
			});
		};
		let held = "";
		/** True: the helper only gets to it when released. False: it did it at once and only its answer is late. */
		let notYet = false;
		const s = setup({
			call: (op, args) => {
				if (op !== held || !hold) return undefined;
				const wait = hold;
				hold = null;
				const run = () => s.mock.call(op as never, args as never);
				if (notYet) return wait.then(run);
				const answer = run();
				return wait.then(() => answer);
			},
		});
		await done(s, await keep(s, SPARE, "Archive"));

		// a look that was asked before the stop answers after it
		held = "datadisk.status";
		gate();
		const look = s.disks.refresh();
		await s.disks.stop("disk1");
		release();
		await look;
		expect(await stateOf(s)).toBe("stopped");

		await s.disks.retry("disk1");
		s.calls.length = 0;
		held = "datadisk.stop";
		gate();
		const stopping = s.disks.stop("disk1");
		await vi.waitFor(() => expect(s.calls.at(-1)).toBe("datadisk.stop"));
		await expect(s.disks.ensureMounted("disk1")).rejects.toThrow(
			"Archive is not connected",
		);
		await s.disks.refresh();
		release();
		await stopping;
		expect(s.calls).not.toContain("datadisk.start");
		expect(await stateOf(s)).toBe("stopped");

		// still mounted while the stop runs: it takes nothing new either
		await s.disks.retry("disk1");
		notYet = true;
		gate();
		const again = s.disks.stop("disk1");
		await expect(s.disks.ensureMounted("disk1")).rejects.toThrow(
			"Archive is not connected",
		);
		release();
		await again;
	});

	test("a stop that did not work leaves the disk as it was", async () => {
		const s = setup({
			call: (op) =>
				op === "datadisk.stop"
					? Promise.reject(new NeoError("CONFLICT", "The disk is busy"))
					: undefined,
		});
		await done(s, await keep(s, SPARE, "Archive"));
		await expect(s.disks.stop("disk1")).rejects.toThrow("The disk is busy");
		expect(db.$client.prepare("select ejected from data_disk").get()).toEqual({
			ejected: 0,
		});
	});

	test("eject only a removable one", async () => {
		const s = setup();
		await done(s, await keep(s, SPARE, "Archive"));
		await done(s, await erase(s, STICK, "Stick"));
		const eject = async (slot: "disk1" | "disk2", id: string) =>
			s.disks.eject({
				slot,
				driveId: id,
				expect: driveLayoutDigest(await driveOf(s, id)),
			});
		await expect(eject("disk1", SPARE)).rejects.toThrow(
			"Only a removable drive can be ejected",
		);
		expect(await stateOf(s)).toBe("ready");
		await eject("disk2", STICK);
		expect(await stateOf(s, "disk2")).toBe("stopped");
	});

	test("something that uses the disk keeps it in use", async () => {
		const s = setup();
		await done(s, await keep(s, SPARE, "Archive"));
		const off = s.disks.registerUser({
			usedBy: async (slot) => (slot === "disk1" ? ["Drop"] : []),
		});
		await expect(s.disks.stop("disk1")).rejects.toThrow(
			"Archive is in use by Drop. Stop that first.",
		);
		expect(s.calls).not.toContain("datadisk.stop");
		off();
		await s.disks.stop("disk1");
	});

	test("a new name, and no name another disk has", async () => {
		const s = setup();
		await done(s, await keep(s, SPARE, "Archive"));
		await done(s, await erase(s, STICK, "Stick"));
		s.disks.rename({ slot: "disk2", name: "Camera" });
		expect((await s.disks.list()).disks.map((d) => d.name)).toEqual([
			"Archive",
			"Camera",
		]);
		expect(() => s.disks.rename({ slot: "disk2", name: "ARCHIVE" })).toThrow(
			"Another disk has that name",
		);
		expect(() => s.disks.rename({ slot: "disk5", name: "x" })).toThrow(
			"There is no disk there",
		);
	});

	test("forget takes the unit away and drops the row; the disk itself is not asked to do anything", async () => {
		const s = setup();
		await done(s, await keep(s, SPARE, "Archive"));
		s.calls.length = 0;
		await s.disks.forget("disk1");
		expect(s.calls).toEqual(["datadisk.status", "datadisk.detach"]);
		expect(await s.disks.list()).toEqual({ disks: [], leftovers: [] });
	});

	test("repair writes the unit of a disk neod remembers again", async () => {
		const s = setup();
		await done(s, await keep(s, SPARE, "Archive"));
		await s.helper.call("datadisk.detach", { slot: "disk1" });
		expect(await s.disks.repair()).toEqual([
			{ slot: "disk1", name: "Archive", done: true },
		]);
		expect(await stateOf(s)).toBe("ready");
	});
});
