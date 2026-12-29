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
	type DriveList,
	driveLayoutDigest,
	NeoError,
} from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
	readDockerBackup,
	writeDockerBackup,
} from "../../backups/docker/settings.js";
import { runMigrations } from "../../db/migrate.js";
import { type Db, openDb } from "../../db/open.js";
import {
	dataDisk,
	dataDiskKey,
	stackData,
	stackDataOld,
	stackDataPlace,
} from "../../db/schema.js";
import { JobService } from "../../jobs/service.js";
import { readDropSettings, writeDropSettings } from "../../settings/drop.js";
import { listDrives } from "../drives.js";
import { dataDiskAttention } from "./attention.js";
import { dropDisk, dropOnDisks } from "./drop.js";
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
	/** The host of an earlier neod over the same database: what a restart finds. */
	mock = createMockHelper({ usbStick: true, dataStepMs: 0 }),
	closeMs?: number,
) => {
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
		closeMs,
	});
	return { disks, jobs, helper, mock, calls };
};

type Setup = ReturnType<typeof setup>;

const one = async (s: Setup) => (await s.disks.list()).disks[0];

/** The owner's word about the recovery key of the disk that is at the first place now. */
const word = async (s: Setup, written: boolean) => {
	const { diskId = "" } = (await one(s)) ?? {};
	s.disks.recoveryKey({ slot: "disk1", diskId, written }, "owner-1");
};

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
		expect((await s.disks.list()).disks).toMatchObject([
			{ slot: "disk1", name: "Archive", state: "not-finished" },
		]);
	});

	test("an erase the helper refused before it began leaves nothing behind", async () => {
		const s = setup({
			call: (op) =>
				op === "datadisk.erase"
					? Promise.reject(new NeoError("CONFLICT", "This drive is in use"))
					: undefined,
		});
		const { job } = await done(s, await erase(s, SPARE, "Archive"));
		expect(job?.state).toBe("failed");
		expect(await s.disks.list()).toEqual({
			disks: [],
			leftovers: [],
			unreadable: [],
		});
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
					comesBack: true,
					present: false,
					encrypted: false,
					locked: false,
					driveId: null,
					mounted: false,
					ours: false,
					readOnly: false,
					markerDiskId: null,
					markerFits: false,
					totalBytes: null,
					freeBytes: null,
				})),
				unreadable: [],
			}),
		});
		await expect(s.disks.attach(await keep(s, SPARE, "A"))).rejects.toThrow(
			"All places for disks are taken",
		);
	});
});

describe("an encrypted disk", () => {
	const encrypted = () =>
		setup(
			{},
			undefined,
			createMockHelper({
				usbStick: true,
				dataStepMs: 0,
				encryptedSystem: true,
			}),
		);
	test("is remembered and listed as encrypted; a kept one is not", async () => {
		const s = encrypted();
		await done(s, await erase(s, SPARE, "Archive"));
		expect(await one(s)).toMatchObject({
			state: "ready",
			encrypted: true,
			locked: false,
		});
		const plain = setup();
		await plain.disks.forget("disk1");
		await done(plain, await keep(plain, SPARE, "Old files"));
		expect(await one(plain)).toMatchObject({
			encrypted: false,
			headerCopies: null,
		});
	});

	test("the recovery key counts as not written down until the owner says so, and again after the next erase", async () => {
		const s = encrypted();
		await done(s, await erase(s, SPARE, "Archive"));
		const key = async () => (await one(s))?.recoveryKey;
		const reminded = async () => {
			await s.disks.refresh();
			return s.disks.seenNow().map((d) => d.keyOpen);
		};
		expect(await key()).toEqual({ confirmedAt: null });
		expect(await reminded()).toEqual([true]);
		await word(s, true);
		expect(await key()).toEqual({ confirmedAt: expect.any(Number) });
		expect(await reminded()).toEqual([false]);
		// taken back
		await word(s, false);
		expect(await key()).toEqual({ confirmedAt: null });
		// a disk that is erased again has another key, also where its row is carried on
		await word(s, true);
		db.update(dataDisk).set({ finished: false }).run();
		await done(s, await erase(s, SPARE, "Archive"));
		expect((await one(s))?.slot).toBe("disk1");
		expect(await key()).toEqual({ confirmedAt: null });
		// and one that was forgotten leaves nothing for the next disk of its place
		await word(s, true);
		await s.disks.forget("disk1");
		expect(
			db.$client.prepare("SELECT count(*) FROM data_disk_key").pluck().get(),
		).toBe(0);
	});

	test("a disk that is not encrypted has no recovery key to write down", async () => {
		const plain = setup();
		await done(plain, await keep(plain, SPARE, "Old files"));
		expect((await one(plain))?.recoveryKey).toBeNull();
		await expect(word(plain, true)).rejects.toThrow("not encrypted");
		expect(() =>
			plain.disks.recoveryKey(
				{ slot: "disk2", diskId: "ab".repeat(16), written: true },
				"owner-1",
			),
		).toThrow("There is no disk there");
	});

	test("the word for one disk is not taken for the next one at its place", async () => {
		const s = encrypted();
		await done(s, await erase(s, SPARE, "Archive"));
		const before = (await one(s))?.diskId ?? "";
		await s.disks.forget("disk1");
		await done(s, await erase(s, SPARE, "Films"));
		const now = await one(s);
		expect(now?.slot).toBe("disk1");
		expect(now?.diskId).not.toBe(before);
		// a page that still shows the disk before
		expect(() =>
			s.disks.recoveryKey(
				{ slot: "disk1", diskId: before, written: true },
				"owner-1",
			),
		).toThrow("Another disk is at that place now");
		// and a word that was left in the table is not this disk's
		db.insert(dataDiskKey)
			.values({
				slot: "disk1",
				diskId: before,
				confirmedAt: 1,
				confirmedBy: "owner-1",
			})
			.run();
		expect((await one(s))?.recoveryKey).toEqual({ confirmedAt: null });
		await s.disks.refresh();
		expect(s.disks.seenNow().map((d) => d.keyOpen)).toEqual([true]);
	});

	test("nothing of the encryption is in the database, the job or the list", async () => {
		const s = encrypted();
		const { job } = await done(s, await erase(s, SPARE, "Archive"));
		const volume = (await driveOf(s, SPARE)).partitions[0]?.uuid ?? "none";
		expect(volume).toMatch(/^e/);
		const kept = JSON.stringify([
			db.select().from(dataDisk).all(),
			job,
			await s.disks.list(),
			lines,
		]);
		expect(kept).not.toContain(volume);
		expect(kept).not.toMatch(/disk-keys|luks|\.key\b|neo-disk1/i);
	});

	const withShare = () =>
		writeDockerBackup(
			db,
			{
				...readDockerBackup(db),
				target: { mount: "nas", folder: "neo-backups" },
			},
			1,
		);

	test("a copy of its header goes to the backup share once it is connected; a plain disk has none", async () => {
		withShare();
		const s = encrypted();
		const { job } = await done(s, await erase(s, SPARE, "Archive"));
		const ops = s.calls.filter((c) => /attach|header/.test(c));
		expect(ops).toEqual(["datadisk.attach", "datadisk.header"]);
		expect(job?.state).toBe("succeeded");
		// and after it was used again
		await s.mock.call("datadisk.detach", { slot: "disk1" });
		s.calls.length = 0;
		const part = (await driveOf(s, SPARE)).partitions[0]?.path ?? "";
		await s.disks.useAgain("disk1", part);
		expect(s.calls).toContain("datadisk.header");
		expect(lines).toEqual([]);

		const plain = setup();
		await done(plain, await erase(plain, STICK, "Stick"));
		expect(plain.calls).not.toContain("datadisk.header");
		await expect(plain.disks.backUpHeader("disk2")).rejects.toThrow(
			"not encrypted",
		);
	});

	test("is ready without that copy, and the owner is told how to make it", async () => {
		const s = encrypted();
		await done(s, await erase(s, SPARE, "Archive"));
		expect(await one(s)).toMatchObject({
			state: "ready",
			headerCopies: { here: true, share: false },
		});
		expect(await s.disks.backUpHeader("disk1")).toBe(false);
		expect(lines).toEqual([
			"The copy of the disk's header is only on this system. Set up a backup share (Backups, Docker), then run sudo neo disks header-backup disk1.",
		]);
		withShare();
		const call = s.mock.call.bind(s.mock);
		s.mock.call = (async (op: never, args: never, opts: never) => {
			if (op !== "datadisk.header") return call(op, args, opts);
			if (answer === null) throw new NeoError("UNAVAILABLE", "x");
			return answer;
		}) as typeof s.mock.call;
		const made = { here: true, shared: true, olderLeft: false };
		let answer: typeof made | null = null;
		const tell = async (now: typeof made | null) => {
			answer = now;
			lines = [];
			const shared = await s.disks.backUpHeader("disk1");
			const copies = (await one(s))?.headerCopies;
			return { shared, said: lines.join(), copies };
		};
		expect(await tell(null)).toEqual({
			shared: false,
			said: expect.stringContaining("could not see to the copies"),
			copies: { here: true, share: false },
		});
		expect(await tell({ ...made, shared: false })).toMatchObject({
			shared: false,
			said: expect.stringContaining("is not on the backup share"),
		});
		// none at all is another thing than none on the share
		expect(await tell({ ...made, here: false, shared: false })).toMatchObject({
			shared: false,
			said: expect.stringContaining("there is none on this system"),
			copies: { here: false, share: false },
		});
		expect(await tell({ ...made, olderLeft: true })).toMatchObject({
			shared: true,
			said: expect.stringContaining("older one there could not be removed"),
			copies: { here: true, share: true },
		});
		// the one from before is still there when the share does not answer
		expect((await tell({ ...made, shared: false })).copies?.share).toBe(true);
		expect(await tell(made)).toEqual({
			shared: true,
			said: "",
			copies: { here: true, share: true },
		});
		// the backups went to another share: that one has none
		writeDockerBackup(
			db,
			{
				...readDockerBackup(db),
				target: { mount: "other", folder: "neo-backups" },
			},
			1,
		);
		expect((await one(s))?.headerCopies).toEqual({ here: true, share: false });
	});

	test("a copy the erase could not make is in the job's log", async () => {
		withShare();
		const s = encrypted();
		const call = s.mock.call.bind(s.mock);
		s.mock.call = (async (op: never, args: never, opts: never) => {
			const answer = await call(op, args, opts);
			return op === "datadisk.erase"
				? { ...(answer as object), headerMissed: true }
				: answer;
		}) as typeof s.mock.call;
		const { job } = await done(s, await erase(s, SPARE, "Archive"));
		expect(job?.state).toBe("succeeded");
		expect(
			JSON.stringify(s.jobs.logLines(job?.id ?? "", 0, 100, true)),
		).toContain("could not keep a copy of the disk's header");
	});

	test("closed: says so, and is connected again by neod", async () => {
		const s = encrypted();
		await done(s, await erase(s, SPARE, "Archive"));
		// off the way a stop leaves it, only that nobody stopped it: the system would connect it by itself
		await s.mock.call("datadisk.stop", { slot: "disk1" });
		const call = s.mock.call.bind(s.mock);
		s.mock.call = (async (op: never, args: never, opts: never) => {
			const answer = await call(op, args, opts);
			if (op !== "datadisk.status") return answer;
			const { slots } = answer as { slots: object[] };
			return {
				...(answer as object),
				slots: slots.map((x) => ({ ...x, comesBack: true })),
			};
		}) as typeof s.mock.call;
		expect(await one(s)).toMatchObject({ state: "failed", locked: true });
		expect(await s.disks.ensureMounted("disk1")).toBe("/srv/disks/disk1");
		expect(await one(s)).toMatchObject({ state: "ready", locked: false });
	});

	test("its unit is written again by repair, and by repair without a record it is taken back as encrypted", async () => {
		const s = encrypted();
		await done(s, await erase(s, SPARE, "Archive"));
		await s.mock.call("datadisk.detach", { slot: "disk1" });
		expect(await s.disks.repair()).toMatchObject([
			{ done: true, connected: true },
		]);
		db.delete(dataDisk).run();
		expect(await s.disks.repair()).toMatchObject([{ takenBack: true }]);
		expect(await one(s)).toMatchObject({ encrypted: true, state: "ready" });
	});

	test("is used again with its files: under its record, or as a new disk without one", async () => {
		const s = encrypted();
		await done(s, await erase(s, SPARE, "Archive"));
		const part = (await driveOf(s, SPARE)).partitions[0]?.path ?? "";
		await s.mock.call("datadisk.detach", { slot: "disk1" });
		expect(await s.disks.useAgain("disk1", part)).toBe("Archive");
		expect(await one(s)).toMatchObject({ state: "ready", name: "Archive" });
		const id = db.select().from(dataDisk).get()?.diskId;
		await s.disks.forget("disk1");
		expect(await s.disks.useAgain("disk1", part)).toBe("Disk 1");
		expect(await one(s)).toMatchObject({ state: "ready", encrypted: true });
		expect(db.select().from(dataDisk).get()?.diskId).toBe(id);
	});

	test("is not used again in the place of another disk", async () => {
		const s = encrypted();
		await done(s, await erase(s, SPARE, "Archive"));
		const part = (await driveOf(s, SPARE)).partitions[0]?.path ?? "";
		await s.mock.call("datadisk.detach", { slot: "disk1" });
		db.update(dataDisk)
			.set({ fsUuid: "0f0e0d0c-1111-2222-3333-444455556666" })
			.run();
		await expect(s.disks.useAgain("disk1", part)).rejects.toThrow(
			"neod remembers another disk at this place",
		);
		expect(s.calls.filter((c) => c === "datadisk.attach")).toHaveLength(1);
	});

	test("cut after it was connected, before neod wrote it down: the same command says so, and repair takes it back", async () => {
		const s = encrypted();
		await done(s, await erase(s, SPARE, "Archive"));
		const part = (await driveOf(s, SPARE)).partitions[0]?.path ?? "";
		db.delete(dataDisk).run();
		for (const again of [
			() => s.disks.mayUseAgain("disk1", part),
			() => s.disks.useAgain("disk1", part),
		])
			await expect(again()).rejects.toThrow(
				"neod has no record of. sudo neo disks list says",
			);
		expect((await s.disks.list()).leftovers).toEqual([
			{ slot: "disk1", takeBack: true },
		]);
		expect(await s.disks.repair()).toMatchObject([{ takenBack: true }]);
		expect(await one(s)).toMatchObject({ encrypted: true, state: "ready" });
	});

	test("cut after neod wrote it down: the disk is no unfinished one, and the same command says that it is connected", async () => {
		const s = encrypted();
		await done(s, await erase(s, SPARE, "Archive"));
		const part = (await driveOf(s, SPARE)).partitions[0]?.path ?? "";
		await s.disks.forget("disk1");
		const rows: unknown[] = [];
		const pragma = db.$client.pragma.bind(db.$client);
		vi.spyOn(db.$client, "pragma").mockImplementation((what, options) => {
			const answer = pragma(what, options);
			// the end of a write that a power cut does not take back
			if (what === "synchronous = 1")
				rows.push(...db.select().from(dataDisk).all());
			return answer;
		});
		await s.disks.useAgain("disk1", part);
		expect(rows[0]).toMatchObject({ finished: true, encrypted: true });
		await expect(s.disks.useAgain("disk1", part)).rejects.toThrow(
			"Disk 1 is connected there already",
		);
	});

	test("says before a key is changed which file system may go to a place", async () => {
		const s = encrypted();
		await done(s, await erase(s, SPARE, "Archive"));
		const part = (await driveOf(s, SPARE)).partitions[0]?.path ?? "";
		const uuid = db.select().from(dataDisk).get()?.fsUuid;
		await s.mock.call("datadisk.detach", { slot: "disk1" });
		s.calls.length = 0;
		expect(await s.disks.mayUseAgain("disk1", part)).toEqual({ only: uuid });
		expect(await s.disks.mayUseAgain("disk2", part)).toEqual({ not: [uuid] });
		expect(
			s.calls.filter(
				(c) => c.startsWith("datadisk.") && c !== "datadisk.status",
			),
		).toEqual([]);
		db.update(dataDisk).set({ finished: false }).run();
		await expect(s.disks.mayUseAgain("disk1", part)).rejects.toThrow(
			"has not finished",
		);
		await expect(s.disks.mayUseAgain("disk2", "/dev/sdz9")).rejects.toThrow(
			"not there",
		);
	});
});

describe("a set up that was cut off", () => {
	const never = new Promise<never>(() => {});

	/** neod goes away while the helper is asked `op` (a press of the power button), and a new one starts. */
	const cutAt = async (
		op: "datadisk.erase" | "datadisk.attach",
		input: (s: Setup) => Promise<DataDiskAttachInput>,
		/** True: the helper did its part before neod went, and only the answer is lost. */
		helperDone = false,
	): Promise<Setup> => {
		const before: Setup = setup({
			call: (asked, args) => {
				if (asked !== op) return undefined;
				if (!helperDone) return never;
				return before.mock
					.call(asked as never, args as never)
					.then(() => never);
			},
		});
		await before.disks.attach(await input(before));
		await vi.waitFor(() => expect(before.calls).toContain(op));
		if (helperDone)
			await vi.waitFor(async () =>
				expect(
					(await before.mock.call("datadisk.status", {})).slots,
				).toHaveLength(1),
			);
		const after = setup({}, () => null, before.mock);
		await after.jobs.startup();
		return after;
	};

	const notFinished = [
		expect.objectContaining({
			slot: "disk1",
			name: "Archive",
			state: "not-finished",
		}),
	];

	test("during the erase: shown as not finished, and set up again in the same place under the same name", async () => {
		const s = await cutAt("datadisk.erase", (b) => erase(b, SPARE, "Archive"));
		expect((await s.disks.list()).disks).toEqual(notFinished);
		expect(s.disks.pathOf("disk1")).toBeNull();
		await expect(s.disks.ensureMounted("disk1")).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: "The disk Archive was not set up to the end",
		});
		const { job, slot } = await done(s, await erase(s, SPARE, "Archive"));
		expect(job?.state).toBe("succeeded");
		expect(slot).toBe("disk1");
		expect((await s.disks.list()).disks).toMatchObject([
			{ slot: "disk1", state: "ready" },
		]);
	});

	test("after the helper connected it: set up again takes the old unit away first", async () => {
		const s = await cutAt(
			"datadisk.attach",
			(b) => keep(b, SPARE, "Archive"),
			true,
		);
		expect(await s.disks.list()).toEqual({
			disks: notFinished,
			leftovers: [],
			unreadable: [],
		});
		// the marker on the disk is the one of this very set up: nothing has to be taken over
		const { job } = await done(s, await keep(s, SPARE, "Archive"));
		expect(job?.state).toBe("succeeded");
		expect(s.calls.indexOf("datadisk.detach")).toBeLessThan(
			s.calls.indexOf("datadisk.attach"),
		);
		expect((await s.disks.list()).disks).toMatchObject([
			{ slot: "disk1", state: "ready" },
		]);
	});

	test("a power cut cannot take back the row once the drive is erased or the unit is written", async () => {
		const events: string[] = [];
		const s = setup({
			call: (op) => {
				if (op === "datadisk.erase" || op === "datadisk.attach")
					events.push(op);
				return undefined;
			},
		});
		const input = await erase(s, SPARE, "Archive");
		const pragma = db.$client.pragma.bind(db.$client);
		vi.spyOn(db.$client, "pragma").mockImplementation((what, options) => {
			if (what === "synchronous = FULL") events.push("synced write");
			return pragma(what, options);
		});
		const { job } = await done(s, input);
		expect(job?.state).toBe("succeeded");
		expect(events).toEqual([
			"synced write", // the entry
			"datadisk.erase",
			"synced write", // the id of the new file system, which the unit names too
			"datadisk.attach",
		]);
		expect(pragma("synchronous", { simple: true })).toBe(1);
	});

	test("between the new table and the file system: the drive is not blank any more and is set up again", async () => {
		const before: Setup = setup({
			call: (asked, args) => {
				if (asked !== "datadisk.erase") return undefined;
				void before.mock
					.call(
						asked as never,
						args as never,
						{
							onProgress: (p: { step: string }) => {
								if (p.step === "format") throw new Error("power cut");
							},
						} as never,
					)
					.catch(() => {});
				return never;
			},
		});
		await before.disks.attach(await erase(before, SPARE, "Archive"));
		await vi.waitFor(async () =>
			expect((await driveOf(before, SPARE)).partitions).toMatchObject([
				{ fsType: null },
			]),
		);
		const after = setup({}, () => null, before.mock);
		await after.jobs.startup();
		expect((await after.disks.list()).disks).toEqual(notFinished);
		const { job } = await done(after, await erase(after, SPARE, "Archive"));
		expect(job?.state).toBe("succeeded");
		expect((await after.disks.list()).disks).toMatchObject([
			{ slot: "disk1", state: "ready" },
		]);
	});

	test("a drive with a table and no file system is set up, and says it is not blank", async () => {
		let asked: unknown;
		const s = setup({
			call: (op, args) => {
				if (op === "datadisk.erase") asked = args;
				return undefined;
			},
		});
		const drive = await driveOf(s, SPARE);
		await s.mock
			.call(
				"datadisk.erase",
				{
					driveId: SPARE,
					expect: driveLayoutDigest(drive),
					slot: "disk1",
					holdsFiles: true,
					label: "",
				},
				{
					onProgress: (p: { step: string }) => {
						if (p.step === "format") throw new Error("stop here");
					},
				} as never,
			)
			.catch(() => {});
		expect((await driveOf(s, SPARE)).partitions).toMatchObject([
			{ fsType: null },
		]);
		const { job } = await done(s, await erase(s, SPARE, "Archive"));
		expect(job?.state).toBe("succeeded");
		expect(asked).toMatchObject({ holdsFiles: true });
	});

	/** Makes the next call of `op` answer that the drive is busy, without the helper doing anything. */
	const refuseOnce = (s: Setup, op: string) => {
		const call = s.helper.call.bind(s.helper);
		let left = 1;
		s.helper.call = (async (asked: never, args: never, opts: never) => {
			if (asked === op && left-- > 0)
				throw new NeoError(
					"CONFLICT",
					"Another change to this drive is running",
				);
			return call(asked, args, opts);
		}) as HelperClient["call"];
	};

	test("set up again and refused before anything changed: the earlier entry stays as it was", async () => {
		const s = await cutAt("datadisk.erase", (b) => erase(b, SPARE, "Archive"));
		refuseOnce(s, "datadisk.erase");
		const { job } = await done(s, await erase(s, SPARE, "Another name"));
		expect(job?.state).toBe("failed");
		expect((await s.disks.list()).disks).toEqual(notFinished);
	});

	test("set up again and not started at all: the entry and its unit stay", async () => {
		const s = await cutAt(
			"datadisk.attach",
			(b) => keep(b, SPARE, "Archive"),
			true,
		);
		s.jobs.addStartGuard(() => "not now");
		await expect(
			s.disks.attach(await keep(s, SPARE, "Archive")),
		).rejects.toThrow("not now");
		expect((await s.disks.list()).disks).toEqual(notFinished);
		expect((await s.mock.call("datadisk.status", {})).slots).toHaveLength(1);
		expect(s.calls).not.toContain("datadisk.detach");
	});

	test("a drive whose id another drive answers to as well does not take the entry over", async () => {
		const before = await cutAt("datadisk.erase", (b) =>
			erase(b, SPARE, "Archive"),
		);
		const serial = (await driveOf(before, SPARE)).serial;
		const s = setup({}, () => null, before.mock);
		const call = s.helper.call.bind(s.helper);
		s.helper.call = (async (op: never, args: never, opts: never) => {
			const answer = await call(op, args, opts);
			if (op !== "disk.drives") return answer;
			const list = answer as DriveList;
			return {
				...list,
				drives: list.drives.map((d) => (d.id === STICK ? { ...d, serial } : d)),
			};
		}) as HelperClient["call"];
		const { slot } = await done(s, await erase(s, SPARE, "Second"));
		expect(slot).toBe("disk2");
		expect((await s.disks.list()).disks).toMatchObject([
			{ slot: "disk1", name: "Archive", state: "not-finished" },
			{ slot: "disk2", name: "Second", state: "ready" },
		]);
	});

	test("taking it off does not take away a set up that finished while the helper was asked", async () => {
		let hold: Promise<void> | null = null;
		let release = () => {};
		const before = await cutAt("datadisk.erase", (b) =>
			erase(b, SPARE, "Archive"),
		);
		const s = setup(
			{
				call: (op, args) => {
					if (op !== "datadisk.status" || !hold) return undefined;
					const wait = hold;
					hold = null;
					const answer = before.mock.call(op as never, args as never);
					return wait.then(() => answer);
				},
			},
			() => null,
			before.mock,
		);
		hold = new Promise<void>((resolve) => {
			release = resolve;
		});
		const taking = s.disks.clear("disk1");
		await done(s, await erase(s, SPARE, "Archive"));
		release();
		await expect(taking).rejects.toThrow("That changed meanwhile");
		expect((await s.disks.list()).disks).toMatchObject([
			{ slot: "disk1", state: "ready" },
		]);
	});

	test.each([
		["without a unit", false],
		["with its unit", true],
	])("it can be taken off, %s", async (_, helperDone) => {
		const s = await cutAt(
			"datadisk.attach",
			(b) => keep(b, SPARE, "Archive"),
			helperDone,
		);
		await s.disks.clear("disk1");
		expect(await s.disks.list()).toEqual({
			disks: [],
			leftovers: [],
			unreadable: [],
		});
		expect((await s.mock.call("datadisk.status", {})).slots).toEqual([]);
	});

	test("taking it off leaves a unit of another file system where it is", async () => {
		const s = await cutAt(
			"datadisk.attach",
			(b) => keep(b, SPARE, "Archive"),
			true,
		);
		const call = s.helper.call.bind(s.helper);
		s.helper.call = (async (op: never, args: never, opts: never) => {
			const answer = await call(op, args, opts);
			if (op !== "datadisk.status") return answer;
			const status = answer as DataDiskStatus;
			return {
				...status,
				slots: status.slots.map((x) => ({
					...x,
					uuid: "0f0f0f0f-0000-4000-8000-000000000000",
				})),
			};
		}) as HelperClient["call"];
		s.calls.length = 0;
		await s.disks.clear("disk1");
		expect(s.calls).not.toContain("datadisk.detach");
		expect((await s.disks.list()).disks).toEqual([]);
	});

	test("an unfinished set up whose unit cannot be read is not carried on at its place", async () => {
		const s = await cutAt(
			"datadisk.attach",
			(b) => keep(b, SPARE, "Archive"),
			true,
		);
		const call = s.helper.call.bind(s.helper);
		s.helper.call = (async (op: never, args: never, opts: never) => {
			const answer = await call(op, args, opts);
			return op === "datadisk.status"
				? { slots: [], unreadable: ["disk1"] }
				: answer;
		}) as HelperClient["call"];
		await expect(
			s.disks.attach(await keep(s, SPARE, "Archive")),
		).rejects.toThrow("Another disk has that name");
	});

	test("forgetting it from the shell takes it off too, and nothing is done to it meanwhile", async () => {
		const s = await cutAt("datadisk.erase", (b) => erase(b, SPARE, "Archive"));
		for (const call of [
			() => s.disks.stop("disk1"),
			() => s.disks.retry("disk1"),
			async () => s.disks.rename({ slot: "disk1", name: "Other" }),
		])
			await expect(call()).rejects.toThrow(
				"neod has not finished setting up this disk",
			);
		expect(await s.disks.repair()).toEqual([]);
		await s.disks.forget("disk1");
		expect(await s.disks.list()).toEqual({
			disks: [],
			leftovers: [],
			unreadable: [],
		});
	});

	test("the helper going first, or neod told to stop, keeps it too", async () => {
		const gone = setup({
			call: (op) =>
				op === "datadisk.attach" || op === "datadisk.status"
					? // the status is asked for the slot first, so only the later ones fail
						op === "datadisk.status" && !gone.calls.includes("datadisk.attach")
						? undefined
						: Promise.reject(new NeoError("UNAVAILABLE", "no helper"))
					: undefined,
		});
		const first = await gone.disks.attach(await keep(gone, SPARE, "Archive"));
		await gone.jobs.ended(first.jobId);
		expect(db.$client.prepare("select finished from data_disk").all()).toEqual([
			{ finished: 0 },
		]);
		db.$client.exec("DELETE FROM data_disk");

		let fail = (_: Error) => {};
		const held = new Promise<never>((_, reject) => {
			fail = reject;
		});
		const stopped = setup({
			call: (op) => (op === "datadisk.attach" ? held : undefined),
		});
		const second = await stopped.disks.attach(
			await keep(stopped, SPARE, "Archive"),
		);
		await vi.waitFor(() => expect(stopped.calls).toContain("datadisk.attach"));
		const stopping = stopped.jobs.stop();
		fail(new NeoError("UNAVAILABLE", "aborted"));
		await stopping;
		expect(stopped.jobs.get(second.jobId)?.state).toBe("interrupted");
		expect((await stopped.disks.list()).disks).toMatchObject([
			{ state: "not-finished" },
		]);
	});
});

describe("what a disk is now", () => {
	const withSlot = (over: Partial<DataDiskStatus["slots"][number]>) => ({
		on: false,
		status(answer: DataDiskStatus): DataDiskStatus {
			return this.on
				? { ...answer, slots: answer.slots.map((x) => ({ ...x, ...over })) }
				: answer;
		},
	});

	test.each([
		[
			{ present: false, mounted: false, ours: false, driveId: null },
			"missing",
			"The disk Archive is not connected",
		],
		[
			{ mounted: false, ours: false },
			"failed",
			"The disk Archive is not connected",
		],
		[
			{ ours: false },
			"wrong",
			"Something else is at the place of the disk Archive",
		],
		[
			{ markerDiskId: "f".repeat(32) },
			"wrong",
			"Something else is at the place of the disk Archive",
		],
		[
			{ markerDiskId: null },
			"wrong",
			"Something else is at the place of the disk Archive",
		],
		[{ readOnly: true }, "read-only", "The disk Archive can only be read now"],
		[
			{ markerDiskId: null, markerUnread: true as const },
			"errors",
			"The disk Archive had errors and neod cannot read it now. Restart the server. When nothing uses the disk, you can stop using it and use it again instead. If that does not help, copy what can still be read off it in the terminal and look at its Health details: the drive may be broken",
		],
		// another file system is mounted there, or a marker was read: that is another disk
		[
			{ ours: false, markerDiskId: null, markerUnread: true as const },
			"wrong",
			"Something else is at the place of the disk Archive",
		],
		[
			{ markerDiskId: "f".repeat(32), markerUnread: true as const },
			"wrong",
			"Something else is at the place of the disk Archive",
		],
	])("%o is told as %s", async (over, state, why) => {
		const change = withSlot(over);
		const s = setup({ status: (a) => change.status(a) });
		await done(s, await keep(s, SPARE, "Archive"));
		change.on = true;
		expect(await stateOf(s)).toBe(state);
		await expect(s.disks.ensureMounted("disk1")).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: why,
		});
	});

	test("a disk with errors is closed by what has it open, is not connected over and over, and works again after a stop", async () => {
		const change = withSlot({
			markerDiskId: null,
			markerUnread: true as const,
		});
		const s = setup({ status: (a) => change.status(a) });
		await done(s, await keep(s, SPARE, "Archive"));
		const letGo = vi.fn(async () => {});
		s.disks.registerUser({ kind: "drop", usedBy: async () => [], letGo });
		change.on = true;
		s.calls.length = 0;
		await s.disks.refresh();
		await s.disks.refresh();
		expect(letGo).toHaveBeenCalled();
		expect(s.calls).not.toContain("datadisk.start");
		expect(s.disks.fences()[0]?.away).toContain("had errors");
		expect((await one(s))?.driveId).toBe(SPARE);
		expect((await one(s))?.totalBytes).toBeNull();
		await s.disks.stop("disk1");
		change.on = false;
		expect(await stateOf(s)).toBe("stopped");
		await s.disks.retry("disk1");
		expect(await stateOf(s)).toBe("ready");
	});

	describe("a stopped disk that is to be used again and does not mount", () => {
		/** What the helper does with a start that fails; `enables`: as it does for a disk that is there. */
		const stopped = async (
			at: Partial<DataDiskStatus["slots"][number]>,
			enables: boolean,
		) => {
			let failing = false;
			let comesBack = false;
			const order: string[] = [];
			const s = setup({
				call: (op) => {
					if (!failing || op !== "datadisk.start") return undefined;
					order.push(
						`start, ejected ${db.select().from(dataDisk).get()?.ejected}`,
					);
					comesBack = enables;
					return Promise.reject(
						new NeoError("UNAVAILABLE", "The disk did not mount"),
					);
				},
				status: (a) =>
					failing
						? {
								...a,
								slots: a.slots.map((x) => ({
									...x,
									mounted: false,
									ours: false,
									...at,
									comesBack,
								})),
							}
						: a,
			});
			await done(s, await keep(s, SPARE, "Archive"));
			await s.disks.stop("disk1");
			failing = true;
			const again = () => s.disks.retry("disk1");
			return { s, again, order, works: () => (failing = false) };
		};

		test("is wanted again: not connected, in Home, and tried once more", async () => {
			const { s, again, order, works } = await stopped({}, true);
			expect(await stateOf(s)).toBe("stopped");
			await expect(again()).rejects.toThrow("did not mount");
			// what is seen last says so at once, not only at the next look
			expect(s.disks.seenNow()).toMatchObject([{ state: "failed" }]);
			expect(dataDiskAttention(s.disks.seenNow(), new Map())).toMatchObject([
				{ id: "data-disk-failed:disk1" },
			]);
			expect((await one(s))?.state).toBe("failed");
			// neod's own row first: a cut before the unit is on again leaves a stopped disk, never one that only looks stopped
			expect(order).toEqual(["start, ejected false"]);
			// and the loop does not ask for it over and over
			await s.disks.refresh();
			await s.disks.refresh();
			expect(order).toHaveLength(1);
			works();
			await again();
			expect(await stateOf(s)).toBe("ready");
		});

		test("encrypted and not opened: it is locked", async () => {
			const { s, again } = await stopped({ locked: true }, true);
			await expect(again()).rejects.toThrow();
			expect(await one(s)).toMatchObject({ state: "failed", locked: true });
		});

		test("that is not there stays stopped, and is used when it is plugged in and asked for", async () => {
			const { s, again, works } = await stopped(
				{ present: false, driveId: null },
				false,
			);
			await expect(again()).rejects.toThrow();
			expect(await one(s)).toMatchObject({
				state: "stopped",
				driveId: null,
				comesBack: false,
			});
			expect(dataDiskAttention(s.disks.seenNow(), new Map())).toEqual([]);
			works();
			await again();
			expect(await stateOf(s)).toBe("ready");
		});

		test("cut before the system wants it again: it is stopped, and can be used again", async () => {
			const { s, again, works } = await stopped({}, false);
			await expect(again()).rejects.toThrow();
			expect(await stateOf(s)).toBe("stopped");
			works();
			await again();
			expect(await stateOf(s)).toBe("ready");
		});
	});

	test("an ejected disk that is not there is not called missing by a try to use it", async () => {
		const change = withSlot({
			present: false,
			driveId: null,
			mounted: false,
			ours: false,
		});
		const s = setup({
			status: (a) => change.status(a),
			call: (op) =>
				change.on && op === "datadisk.start"
					? Promise.reject(new NeoError("UNAVAILABLE", "not there"))
					: undefined,
		});
		await done(s, await keep(s, SPARE, "Archive"));
		db.update(dataDisk).set({ ejected: true }).run();
		change.on = true;
		await expect(s.disks.retry("disk1")).rejects.toThrow("not there");
		expect(await stateOf(s)).toBe("stopped");
	});

	// The unit at the place of a disk can name another file system than neod remembers: it is not this disk's.
	const other = { uuid: "0f0f0f0f-0000-4000-8000-000000000000" };

	test("another file system set up at its place is told as wrong, mounted or not", async () => {
		for (const over of [
			other,
			{ ...other, mounted: false, ours: false },
			{ ...other, markerDiskId: null, markerUnread: true as const },
		]) {
			db.$client.exec("DELETE FROM data_disk");
			const change = withSlot(over);
			const s = setup({ status: (a) => change.status(a) });
			await done(s, await keep(s, SPARE, "Archive"));
			change.on = true;
			const [disk] = (await s.disks.list()).disks;
			expect(disk).toMatchObject({ state: "wrong", driveId: null });
			await expect(s.disks.ensureMounted("disk1")).rejects.toMatchObject({
				code: "UNAVAILABLE",
			});
		}
	});

	test("nothing acts on a unit of another file system", async () => {
		const change = withSlot(other);
		const s = setup({ status: (a) => change.status(a) });
		await done(s, await keep(s, SPARE, "Archive"));
		change.on = true;
		s.calls.length = 0;
		const refusal = "Something else is set up at the place of the disk Archive";
		await expect(s.disks.stop("disk1")).rejects.toThrow(refusal);
		await expect(s.disks.retry("disk1")).rejects.toThrow(refusal);
		await expect(
			s.disks.eject({
				slot: "disk1",
				driveId: SPARE,
				expect: driveLayoutDigest(await driveOf(s, SPARE)),
			}),
		).rejects.toThrow(refusal);
		lines.length = 0;
		await s.disks.check();
		expect(lines).toEqual([
			"data disks: what is set up at disk1 is not the disk neod knows there",
		]);
		await s.disks.forget("disk1");
		expect(
			s.calls.filter((op) => !/^(datadisk\.status|disk\.drives)$/.test(op)),
		).toEqual([]);
		// the unit is still there, and neod has no record of it now
		expect(await s.disks.list()).toEqual({
			disks: [],
			leftovers: [{ slot: "disk1", takeBack: true }],
			unreadable: [],
		});
	});

	const BY_HAND =
		"neod cannot read the unit of this place. Remove /etc/systemd/system/srv-disks-disk1.mount by hand, run sudo systemctl daemon-reload, then try again.";
	/** The unit of disk1 was changed by hand: the helper cannot say what it is for. */
	const hand = () => ({
		on: false,
		status(answer: DataDiskStatus): DataDiskStatus {
			return this.on
				? {
						slots: answer.slots.filter((x) => x.slot !== "disk1"),
						unreadable: ["disk1"],
					}
				: answer;
		},
	});

	test("a unit neod cannot read is shown, keeps its place, and is removed by hand", async () => {
		const change = hand();
		const s = setup({ status: (a) => change.status(a) });
		await done(s, await keep(s, SPARE, "Archive"));
		change.on = true;
		const list = await s.disks.list();
		expect(list.disks).toEqual([
			expect.objectContaining({ state: "unreadable", driveId: null }),
		]);
		expect(list.unreadable).toEqual([]);
		s.calls.length = 0;
		await expect(s.disks.forget("disk1")).rejects.toThrow(BY_HAND);
		await expect(s.disks.stop("disk1")).rejects.toThrow(BY_HAND);
		await expect(s.disks.retry("disk1")).rejects.toThrow(BY_HAND);
		await expect(s.disks.ensureMounted("disk1")).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: BY_HAND,
		});
		expect(s.calls.filter((op) => op !== "datadisk.status")).toEqual([]);
		lines.length = 0;
		await s.disks.check();
		expect(lines).toEqual(["data disks: the unit at disk1 cannot be read"]);

		db.$client.exec("DELETE FROM data_disk");
		expect(await s.disks.list()).toEqual({
			disks: [],
			leftovers: [],
			unreadable: ["disk1"],
		});
		await expect(s.disks.clear("disk1")).rejects.toThrow(BY_HAND);
		const next = await done(s, await erase(s, STICK, "Stick"));
		expect(next.slot).toBe("disk2");
	});

	test("a disk neod remembers with no unit for it is not set up", async () => {
		const s = setup();
		await done(s, await keep(s, SPARE, "Archive"));
		await s.helper.call("datadisk.detach", { slot: "disk1" });
		expect(await stateOf(s)).toBe("not-set-up");
		await expect(s.disks.ensureMounted("disk1")).rejects.toThrow(
			"The disk Archive is not set up in this system (sudo neo disks repair)",
		);
	});

	test("a unit neod does not remember is shown, taken away only when asked, and its place is not reused", async () => {
		const s = setup();
		await done(s, await keep(s, SPARE, "Archive"));
		db.$client.exec("DELETE FROM data_disk");
		expect(await s.disks.list()).toEqual({
			disks: [],
			leftovers: [{ slot: "disk1", takeBack: true }],
			unreadable: [],
		});
		await s.disks.check();
		expect(lines).toEqual([
			"data disks: neod has no record of the disk at disk1",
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

describe("a disk neod has no record of", () => {
	/** A disk that was set up, and a database that forgot it: the unit and the marker are still there. */
	const lost = async (change: Change = {}, id = SPARE) => {
		const s = setup(change);
		await done(s, await keep(s, id, "Archive"));
		db.$client.exec("DELETE FROM data_disk");
		return s;
	};

	test("is taken back into the list on the owner's word, named after its file system", async () => {
		const s = await lost();
		s.calls.length = 0;
		await s.disks.adopt("disk1");
		expect((await s.disks.list()).disks).toEqual([
			expect.objectContaining({
				slot: "disk1",
				name: "old-backups",
				state: "ready",
				driveId: SPARE,
			}),
		]);
		expect(s.calls).not.toContain("datadisk.erase");
		expect(s.calls).not.toContain("datadisk.attach");
		await expect(s.disks.adopt("disk1")).rejects.toThrow(
			"neod remembers a disk there",
		);
	});

	test("is connected first when it is not, and gets a plain name when the label will not do", async () => {
		const s = await lost();
		await s.helper.call("datadisk.stop", { slot: "disk1" });
		const call = s.helper.call.bind(s.helper);
		s.helper.call = (async (op: never, args: never, opts: never) => {
			const answer = await call(op, args, opts);
			if (op !== "disk.drives") return answer;
			const list = answer as DriveList;
			return {
				...list,
				drives: list.drives.map((d) => ({
					...d,
					partitions: d.partitions.map((p) => ({ ...p, label: "a/b" })),
				})),
			};
		}) as HelperClient["call"];
		s.calls.length = 0;
		await s.disks.adopt("disk1");
		expect(s.calls).toContain("datadisk.start");
		expect((await s.disks.list()).disks).toMatchObject([
			{ name: "Disk 1", state: "ready" },
		]);
	});

	test.each([
		["its marker does not fit", { markerFits: false }],
		["something else is mounted there", { ours: false }],
		["it has no marker", { markerDiskId: null, markerFits: false }],
	])("is not taken back when %s", async (_, over) => {
		let on = false;
		const s = await lost({
			status: (a) =>
				on ? { ...a, slots: a.slots.map((x) => ({ ...x, ...over })) } : a,
		});
		on = true;
		expect((await s.disks.list()).leftovers).toEqual([
			{ slot: "disk1", takeBack: false },
		]);
		await expect(s.disks.adopt("disk1")).rejects.toThrow(
			"neod cannot tell that this disk is one of its own",
		);
		expect(db.$client.prepare("select * from data_disk").all()).toEqual([]);
	});

	test("is never taken back by itself, only by repair", async () => {
		const s = await lost();
		await s.disks.check();
		await s.disks.refresh();
		expect((await s.disks.list()).disks).toEqual([]);
		expect(await s.disks.repair()).toEqual([
			{
				slot: "disk1",
				name: "old-backups",
				done: true,
				connected: true,
				takenBack: true,
			},
		]);
		expect(await stateOf(s)).toBe("ready");
	});

	test("a place with nothing set up is not one", async () => {
		const s = setup();
		await expect(s.disks.adopt("disk1")).rejects.toThrow(
			"There is no disk there",
		);
	});
});

describe("a disk that goes and comes back", () => {
	/** The status of the mock with something else said of disk1 while `as` is set. */
	const flaky = () => {
		const f = {
			as: null as Partial<DataDiskStatus["slots"][number]> | null,
			status: (answer: DataDiskStatus): DataDiskStatus =>
				f.as
					? { ...answer, slots: answer.slots.map((x) => ({ ...x, ...f.as })) }
					: answer,
		};
		return f;
	};
	const there = async (f = flaky()) => {
		const s = setup({ status: (a) => f.status(a) });
		await done(s, await keep(s, SPARE, "Archive"));
		s.calls.length = 0;
		return { s, f };
	};
	const starts = (s: Setup) =>
		s.calls.filter((op) => op === "datadisk.start").length;

	test("a disk that is there and not connected is connected once, and again after it was away", async () => {
		const { s, f } = await there();
		f.as = { mounted: false, ours: false };
		await s.disks.refresh();
		await s.disks.refresh();
		expect(starts(s)).toBe(1);
		f.as = { mounted: false, ours: false, present: false, driveId: null };
		await s.disks.refresh();
		f.as = { mounted: false, ours: false };
		await s.disks.refresh();
		expect(starts(s)).toBe(2);
	});

	test("a disk that is gone while still connected is missing, and its mount is cleared away", async () => {
		const { s, f } = await there();
		f.as = { present: false, driveId: null, ours: false };
		expect(await stateOf(s)).toBe("missing");
		await s.disks.refresh();
		await s.disks.refresh();
		expect(starts(s)).toBe(2);
		f.as = { present: false, driveId: null, ours: false, mounted: false };
		await s.disks.refresh();
		expect(starts(s)).toBe(2);
	});

	test("what has the disk open closes it before anybody connects the disk again or takes it out of use", async () => {
		const { s, f } = await there();
		const letGo = vi.fn(async (slot: string) => {
			s.calls.push(`letGo ${slot}`);
		});
		let closes = false;
		s.disks.registerUser({
			kind: "app",
			usedBy: async () => [],
			letGo: async () => {
				if (!closes) throw new Error("does not close");
			},
		});
		s.disks.registerUser({ kind: "app", usedBy: async () => [], letGo });
		await s.disks.refresh();
		expect(letGo).not.toHaveBeenCalled();
		f.as = { present: false, driveId: null, ours: false };
		s.calls.length = 0;
		await s.disks.refresh();
		expect(s.calls.indexOf("letGo disk1")).toBeGreaterThanOrEqual(0);
		expect(s.calls.indexOf("letGo disk1")).toBeLessThan(
			s.calls.indexOf("datadisk.start"),
		);
		expect(lines.join()).toContain("the disk at disk1 is still open");
		f.as = null;
		closes = true;
		s.calls.length = 0;
		await s.disks.stop("disk1");
		expect(s.calls.indexOf("letGo disk1")).toBeLessThan(
			s.calls.indexOf("datadisk.stop"),
		);
	});

	test("Drop does not get a disk back while it is let go of, although it was told a moment ago that it is there", async () => {
		const { s, f } = await there();
		await s.disks.refresh();
		const { diskId = "" } = (await one(s)) ?? {};
		const drop = dropOnDisks({
			disks: () => s.disks,
			helper: s.helper,
			clock: () => 1,
			mockRoot: root,
		});
		const target = { disk: "disk1", diskId } as const;
		await drop.ready(target);
		/** Whether something has the folder of the disk open. */
		let open = true;
		const asked: unknown[] = [];
		s.disks.registerUser({
			kind: "drop",
			usedBy: async () => [],
			letGo: async () => {
				open = false;
				// a guest's call that comes just now
				await drop.ready(target).then(
					() => {
						open = true;
					},
					(error) => asked.push(error.message),
				);
			},
		});
		const call = s.mock.call.bind(s.mock);
		const openAt: boolean[] = [];
		s.mock.call = (async (op: string, args: never, opts: never) => {
			if (op === "datadisk.start" || op === "datadisk.stop") openAt.push(open);
			return call(op as never, args, opts);
		}) as typeof s.mock.call;
		// it left while it was mounted; the helper has to clear that away
		f.as = { present: false, driveId: null, ours: false };
		await s.disks.refresh();
		f.as = null;
		await s.disks.refresh();
		await drop.ready(target);
		open = true;
		await s.disks.stop("disk1");
		expect(openAt.length).toBeGreaterThanOrEqual(2);
		expect(openAt).not.toContain(true);
		expect(asked).toHaveLength(2);
	});

	test("a page that reads the list does not keep the loop from connecting a disk that came back", async () => {
		const { s, f } = await there();
		await s.disks.refresh();
		f.as = { present: false, driveId: null, mounted: false, ours: false };
		await s.disks.refresh();
		f.as = { mounted: false, ours: false };
		expect(await stateOf(s)).toBe("failed");
		const before = starts(s);
		await s.disks.refresh();
		expect(starts(s)).toBe(before + 1);
	});

	test("Files is told each place, what neod keeps there, and why a disk cannot be opened", async () => {
		expect(setup().disks.fences()).toEqual([]);
		const { s, f } = await there();
		await s.disks.list();
		const first = () => s.disks.fences()[0];
		expect(s.disks.fences()).toHaveLength(8);
		expect(first()).toEqual({
			path: "/srv/disks/disk1",
			own: ["/srv/disks/disk1/neod", "/srv/disks/disk1/.neod-disk"],
			away: null,
		});
		expect(s.disks.fences()[1]?.away).toBe("neod has no data disk there");
		f.as = { present: false, driveId: null, mounted: false, ours: false };
		await s.disks.list();
		expect(first()?.away).toBe("The disk Archive is not connected");
		f.as = { readOnly: true };
		await s.disks.list();
		expect(first()?.away).toBeNull();
	});

	test("a disk the owner stopped is not connected when it comes back", async () => {
		const { s, f } = await there();
		await s.disks.stop("disk1");
		f.as = { mounted: false, ours: false };
		await s.disks.refresh();
		expect(starts(s)).toBe(0);
	});

	test("since when a disk has been ready is told, and begins again after it was away", async () => {
		const { s, f } = await there();
		const first = await s.disks.lookAt("disk1");
		expect(first).toMatchObject({ state: "ready", name: "Archive" });
		const since = first?.readyAt as number;
		expect((await s.disks.lookAt("disk1"))?.readyAt).toBe(since);
		f.as = { mounted: false, ours: false, present: false, driveId: null };
		expect(await s.disks.lookAt("disk1")).toMatchObject({
			state: "missing",
			readyAt: null,
		});
		f.as = null;
		expect((await s.disks.lookAt("disk1"))?.readyAt).toBeGreaterThan(since);
		expect(await s.disks.lookAt("disk5")).toBeNull();
	});

	test("what the last look found is kept for what is shown without asking", async () => {
		const { s, f } = await there();
		await s.disks.refresh();
		expect(s.disks.seenNow()).toMatchObject([
			{ slot: "disk1", state: "ready", removable: false },
		]);
		f.as = { readOnly: true };
		await s.disks.refresh();
		expect(s.disks.seenNow()).toMatchObject([{ state: "read-only" }]);
		f.as = null;
		await s.disks.forget("disk1");
		expect(s.disks.seenNow()).toEqual([]);
	});

	test("a disk that is away says whether something uses it", async () => {
		const { s, f } = await there();
		s.disks.registerUser({ kind: "app", usedBy: async () => ["stack films"] });
		await s.disks.refresh();
		expect(s.disks.seenNow()).toMatchObject([{ used: false }]);
		f.as = { mounted: false, ours: false, present: false, driveId: null };
		await s.disks.refresh();
		expect(s.disks.seenNow()).toMatchObject([{ state: "missing", used: true }]);
	});

	test("starting neod does not wait for a disk", async () => {
		const s = setup({
			call: (op) =>
				op === "datadisk.status" ? new Promise(() => {}) : undefined,
		});
		s.disks.start();
		s.disks.stopLooking();
		expect(s.disks.seenNow()).toEqual([]);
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

	describe("Use again and a stop at one time", () => {
		const BUSY =
			"The disk Archive is being taken out of use. Wait until that is done, then try again";
		/** Holds the first call of `op` until it is released; the helper has done nothing by then. */
		const holding = async (op: string) => {
			let release = () => {};
			let wait: Promise<void> | null = null;
			const s: Setup = setup({
				call: (asked, args) => {
					if (asked !== op || !wait) return undefined;
					const held = wait;
					wait = null;
					return held.then(() => s.mock.call(asked as never, args as never));
				},
			});
			await done(s, await erase(s, STICK, "Archive"));
			const drive = await driveOf(s, STICK);
			const eject = () =>
				s.disks.eject({
					slot: "disk1",
					driveId: STICK,
					expect: driveLayoutDigest(drive),
				});
			return {
				s,
				eject,
				hold: () => {
					wait = new Promise<void>((r) => {
						release = r;
					});
					s.calls.length = 0;
				},
				release: () => release(),
				reached: () => vi.waitFor(() => expect(s.calls).toContain(op)),
			};
		};
		const ejected = () => db.select().from(dataDisk).get()?.ejected;

		test("while a disk is ejected it is not wanted again, and stays ejected", async () => {
			const { s, eject, hold, release, reached } =
				await holding("datadisk.eject");
			hold();
			const going = eject();
			await reached();
			await expect(s.disks.retry("disk1")).rejects.toThrow(BUSY);
			expect(ejected()).toBe(true);
			// nor by a second press that is refused, which must not end the wait of the first
			await expect(s.disks.stop("disk1")).rejects.toThrow(BUSY);
			await expect(s.disks.retry("disk1")).rejects.toThrow(BUSY);
			release();
			await going;
			expect(ejected()).toBe(true);
			expect(s.calls).not.toContain("datadisk.start");
			await s.disks.refresh();
			expect(await stateOf(s)).toBe("stopped");
		});

		test("an eject that begins while Use again looks at the disk is seen before anything is written", async () => {
			const { s, eject, hold, release, reached } =
				await holding("datadisk.status");
			hold();
			const again = s.disks.retry("disk1");
			await reached();
			const going = eject();
			await vi.waitFor(() => expect(ejected()).toBe(true));
			release();
			await expect(again).rejects.toThrow(BUSY);
			await going;
			expect(ejected()).toBe(true);
			expect(s.calls).not.toContain("datadisk.start");
		});

		test("an eject that begins while the disk is being connected has the last word", async () => {
			const { s, eject, hold, release, reached } =
				await holding("datadisk.start");
			hold();
			const again = s.disks.retry("disk1");
			await reached();
			await eject();
			release();
			await again.catch(() => {});
			expect(ejected()).toBe(true);
		});
	});

	test("a disk that is not connected can be put aside, and one the helper refuses stays as it was", async () => {
		let refuses = true;
		let on = false;
		const s = setup({
			call: (op) =>
				on && refuses && op === "datadisk.stop"
					? Promise.reject(new NeoError("CONFLICT", "not now"))
					: undefined,
			status: (a) =>
				on
					? {
							...a,
							slots: a.slots.map((x) => ({
								...x,
								mounted: false,
								ours: false,
							})),
						}
					: a,
		});
		await done(s, await keep(s, SPARE, "Archive"));
		on = true;
		expect(await stateOf(s)).toBe("failed");
		await expect(s.disks.stop("disk1")).rejects.toThrow("not now");
		// it was not connected before either: that says nothing about the stop
		expect(await stateOf(s)).toBe("failed");
		refuses = false;
		await s.disks.stop("disk1");
		expect(await stateOf(s)).toBe("stopped");
		await s.disks.refresh();
		expect(dataDiskAttention(s.disks.seenNow(), new Map())).toEqual([]);
	});

	describe("something of neod does not close what it has open", () => {
		const OPEN =
			/may still have something open on the disk Archive, so nothing was changed/;
		const held = async (
			encryptedSystem: boolean,
			letGo: () => Promise<void>,
		) => {
			const s = setup(
				{},
				undefined,
				createMockHelper({ usbStick: true, dataStepMs: 0, encryptedSystem }),
				30,
			);
			await done(s, await erase(s, STICK, "Archive"));
			const user = { letGo };
			s.disks.registerUser({
				kind: "drop",
				usedBy: async () => [],
				letGo: () => user.letGo(),
			});
			const drive = await driveOf(s, STICK);
			s.calls.length = 0;
			return {
				s,
				user,
				eject: () =>
					s.disks.eject({
						slot: "disk1",
						driveId: STICK,
						expect: driveLayoutDigest(drive),
					}),
			};
		};
		const never = () => new Promise<void>(() => {});

		test.each([
			["never ends", never],
			["fails", () => Promise.reject(new Error("does not close"))],
		])(
			"it %s: a disk that is not encrypted stays connected, and can be stopped later",
			async (_how, letGo) => {
				const { s, user, eject } = await held(false, letGo);
				// the unmount would work all the same: a process with a view of its own keeps the files open unseen
				await expect(s.disks.stop("disk1")).rejects.toThrow(OPEN);
				await expect(eject()).rejects.toThrow(OPEN);
				expect(s.calls).not.toContain("datadisk.stop");
				expect(s.calls).not.toContain("datadisk.eject");
				expect(await stateOf(s)).toBe("ready");
				await s.disks.retry("disk1");
				user.letGo = async () => {};
				await s.disks.stop("disk1");
				expect(await stateOf(s)).toBe("stopped");
			},
		);

		test("an encrypted disk is asked for all the same: it cannot be closed while anything has it open", async () => {
			const { s } = await held(true, never);
			await s.disks.stop("disk1");
			expect(await stateOf(s)).toBe("stopped");
			// and it is used again without an end of that wait
			await s.disks.retry("disk1");
			expect(await stateOf(s)).toBe("ready");
			expect(lines.join()).toContain("the disk at disk1 is still open");
		});

		test("the loop goes on too", async () => {
			const { s } = await held(false, never);
			await s.mock.call("datadisk.stop", { slot: "disk1" });
			await s.disks.refresh();
			s.calls.length = 0;
			await s.disks.refresh();
			expect(s.calls).toContain("datadisk.status");
		});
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

	test("a failure after the disk was disconnected keeps it out of use", async () => {
		const s = setup({
			call: (op, args) =>
				op === "datadisk.eject"
					? s.mock
							.call("datadisk.stop", {
								slot: (args as { slot: "disk1" }).slot,
							})
							.then(() =>
								Promise.reject(
									new NeoError(
										"UNAVAILABLE",
										"The drive could not be switched off",
									),
								),
							)
					: undefined,
		});
		await done(s, await erase(s, STICK, "Stick"));
		await expect(
			s.disks.eject({
				slot: "disk1",
				driveId: STICK,
				expect: driveLayoutDigest(await driveOf(s, STICK)),
			}),
		).rejects.toThrow("The drive could not be switched off");
		expect(await stateOf(s)).toBe("stopped");
		s.calls.length = 0;
		await expect(s.disks.ensureMounted("disk1")).rejects.toThrow(
			"Stick is not connected",
		);
		expect(s.calls).not.toContain("datadisk.start");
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
			kind: "app",
			usedBy: async (slot) => (slot === "disk1" ? ["Drop"] : []),
		});
		await expect(s.disks.stop("disk1")).rejects.toThrow(
			"Archive is in use by Drop. Stop that first.",
		);
		expect(s.calls).not.toContain("datadisk.stop");
		off();
		await s.disks.stop("disk1");
	});

	test("a disk with an app's data is not forgotten while the app is off, unless the owner says it once more", async () => {
		const s = setup();
		await done(s, await keep(s, SPARE, "Archive"));
		s.disks.registerUser({
			kind: "app",
			usedBy: async () => [],
			keptOn: async (slot) => (slot === "disk1" ? ["stack shop"] : []),
		});
		await expect(s.disks.forget("disk1")).rejects.toThrow(
			"Archive holds data of stack shop, which will not start without it. To take it off all the same: sudo neo disks forget disk1 --yes",
		);
		expect(s.calls).not.toContain("datadisk.detach");
		await s.disks.forget("disk1", { leave: true });
		expect((await s.disks.list()).disks).toEqual([]);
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
		expect(await s.disks.list()).toEqual({
			disks: [],
			leftovers: [],
			unreadable: [],
		});
	});

	test("repair writes the unit of a disk neod remembers again", async () => {
		const s = setup();
		await done(s, await keep(s, SPARE, "Archive"));
		await s.helper.call("datadisk.detach", { slot: "disk1" });
		expect(await s.disks.repair()).toEqual([
			{ slot: "disk1", name: "Archive", done: true, connected: true },
		]);
		expect(await stateOf(s)).toBe("ready");
	});
});

describe("the card of a disk", () => {
	test("what keeps things there is told by kind, and whether it is in the way of a stop", async () => {
		const s = setup();
		await done(s, await keep(s, SPARE, "Archive"));
		s.disks.registerUser({
			kind: "machine",
			usedBy: async () => ["web"],
			keptOn: async () => ["web", "old"],
		});
		s.disks.registerUser({ kind: "drop", usedBy: async () => ["Drop"] });
		expect(await s.disks.uses()).toEqual([
			{
				slot: "disk1",
				users: [
					{ kind: "machine", name: "web", now: true },
					{ kind: "machine", name: "old", now: false },
					{ kind: "drop", name: "Drop", now: true },
				],
			},
		]);
	});

	test("says that a disk is being connected while the helper is at it", async () => {
		let go = () => {};
		const gate = new Promise<void>((resolve) => {
			go = resolve;
		});
		let slow = false;
		const s = setup({
			call: (op) =>
				op === "datadisk.start" && slow
					? gate.then(() => ({ ok: true }))
					: undefined,
		});
		await done(s, await keep(s, SPARE, "Archive"));
		await s.disks.stop("disk1");
		expect((await one(s))?.connecting).toBe(false);
		slow = true;
		const retry = s.disks.retry("disk1");
		await vi.waitFor(async () => expect((await one(s))?.connecting).toBe(true));
		go();
		await retry;
		expect((await one(s))?.connecting).toBe(false);
	});
});

describe("a disk that was forgotten and is connected again", () => {
	const idAt = (slot = "disk1") =>
		db
			.select()
			.from(dataDisk)
			.all()
			.find((r) => r.slot === slot)?.diskId;
	const again = async (s: Setup, id = SPARE, name = "Archive") => ({
		...(await keep(s, id, name)),
		takeOver: true,
	});
	const item = { item: "volume:data", kind: "volume", key: "data", at: 1 };
	/** What of neod can name a disk: each of them alone is enough. */
	const names: Record<string, (disk: string, place?: string) => void> = {
		"data of an app": (disk, place = "disk1") => {
			db.insert(stackData)
				.values({ ...item, stackId: "abcdefabcdef", place, disk })
				.run();
		},
		"the place for an app's new data": (disk, place = "disk1") => {
			db.insert(stackDataPlace)
				.values({ stackId: "abcdefabcdef", place, disk })
				.run();
		},
		"an old copy": (disk, place = "disk1") => {
			const old = { ...item, id: "o1", stackId: "abcdefabcdef" };
			db.insert(stackDataOld)
				.values({ ...old, stackName: "shop", place, disk, why: "moved" })
				.run();
		},
		Drop: (diskId) =>
			writeDropSettings(
				db,
				{
					...readDropSettings(db),
					target: { kind: "disk", disk: "disk1", diskId },
				},
				1,
			),
	};
	const data = names["data of an app"] as (d: string, place?: string) => void;
	/** The disk at the first place, its id, and neod does not know it any more. */
	const forgotten = async (s: Setup, named = data) => {
		await done(s, await erase(s, SPARE, "Archive"));
		const id = idAt() ?? "";
		named(id);
		await s.disks.forget("disk1", { leave: true });
		return id;
	};

	test.each(Object.entries(names))(
		"keeps its id when it is named by: %s",
		async (_, named) => {
			const s = setup();
			const id = await forgotten(s, named);
			const { job, slot } = await done(s, await again(s));
			expect(job?.state).toBe("succeeded");
			expect(slot).toBe("disk1");
			expect(idAt()).toBe(id);
			// and the next look still finds it to be the one of its row
			expect(await stateOf(s)).toBe("ready");
		},
	);

	test("Drop goes on where it was", async () => {
		const s = setup();
		await forgotten(s, names.Drop);
		const { target } = readDropSettings(db);
		expect(dropDisk(target, s.disks)).toBeNull();
		await done(s, await again(s));
		expect(dropDisk(target, s.disks)).toMatchObject({ name: "Archive" });
	});

	test("a move of an app that is still open names it too", async () => {
		const s = setup();
		const id = await forgotten(s, () => {});
		s.disks.registerUser({
			kind: "app",
			usedBy: async () => [],
			names: (disk) => (disk === id ? ["disk1"] : []),
		});
		await done(s, await again(s));
		expect(idAt()).toBe(id);
	});

	test("gets a new id when nothing names it, as a disk of another neod does", async () => {
		const s = setup();
		const id = await forgotten(s, () => {});
		await done(s, await again(s));
		expect(idAt()).toMatch(/^[0-9a-f]{32}$/);
		expect(idAt()).not.toBe(id);
	});

	test("erased, it is a new disk", async () => {
		const s = setup();
		const id = await forgotten(s);
		await done(s, await erase(s, SPARE, "Archive"));
		expect(idAt()).not.toBe(id);
	});

	test("erased after a try to keep it that was cut off: a new id", async () => {
		const s = setup();
		const id = await forgotten(s);
		await done(s, await again(s));
		await s.mock.call("datadisk.detach", { slot: "disk1" });
		db.update(dataDisk).set({ finished: false }).run();
		const { job } = await done(s, await erase(s, SPARE, "Archive"));
		expect(job?.state).toBe("succeeded");
		expect(idAt()).not.toBe(id);
		expect(await stateOf(s)).toBe("ready");
	});

	test("kept after an erase that was cut off before it began: its own id", async () => {
		const s = setup();
		const id = await forgotten(s);
		const drive = await driveOf(s, SPARE);
		db.insert(dataDisk)
			.values({
				slot: "disk1",
				diskId: "c".repeat(32),
				name: "Archive",
				driveId: drive.id,
				removable: false,
				origin: "erased",
				createdAt: 1,
			})
			.run();
		const { job } = await done(s, await again(s));
		expect(job?.state).toBe("succeeded");
		expect(idAt()).toBe(id);
		expect(await stateOf(s)).toBe("ready");
	});

	test("with another disk at its place it goes to a free one, and to its own again when that is free", async () => {
		const s = setup();
		const id = await forgotten(s);
		await done(s, await erase(s, STICK, "Stick"));
		const between = idAt();
		expect(between).not.toBe(id);
		const { slot } = await done(s, await again(s));
		expect(slot).toBe("disk2");
		expect([idAt(), idAt("disk2")]).toEqual([between, id]);
		await s.disks.forget("disk2", { leave: true });
		await s.disks.forget("disk1", { leave: true });
		expect((await done(s, await again(s))).slot).toBe("disk1");
		expect(idAt()).toBe(id);
	});

	test("its own place is the one neod's rows name, not the first free one and not the one on the disk", async () => {
		const s = setup();
		const id = await forgotten(s, (disk) => data(disk, "disk3"));
		// the marker on the disk says disk1
		expect((await done(s, await again(s))).slot).toBe("disk3");
		expect(idAt("disk3")).toBe(id);
	});

	/** What the look finds on the disk instead of its marker; undefined: what is there. */
	const marked = () => {
		const at: { marker?: object | null } = {};
		const s: Setup = setup({
			call: (op, args) =>
				op === "datadisk.peek" && at.marker !== undefined
					? s.mock
							.call("datadisk.peek", args as never)
							.then((look) => ({ ...look, marker: at.marker }))
					: undefined,
		});
		return { s, at };
	};
	const otherFs = "0f0e0d0c-1111-2222-3333-444455556666";
	/** The mock's marker on the spare drive names this disk, written for the file system that is there. */
	const markSpare = async (s: Setup, diskId: string) => {
		const drive = await driveOf(s, SPARE);
		const part = drive.partitions[0];
		await s.mock.call("datadisk.attach", {
			driveId: SPARE,
			expect: driveLayoutDigest(drive),
			partition: part?.path ?? "",
			uuid: part?.uuid ?? "",
			slot: "disk8",
			diskId,
			takeOver: true,
		});
		await s.mock.call("datadisk.detach", { slot: "disk8" });
	};

	test("a copy of its files on another disk, with its marker, is a disk of its own; the disk itself is known afterwards", async () => {
		const { s, at } = marked();
		await done(s, await erase(s, STICK, "Archive"));
		const id = idAt() ?? "";
		data(id);
		await s.disks.forget("disk1", { leave: true });
		await markSpare(s, id);
		at.marker = { diskId: id, slot: "disk1", fsUuid: otherFs };
		// what is on it is taken over only on the owner's word
		expect((await done(s, await keep(s, SPARE, "Copy"))).job?.state).toBe(
			"failed",
		);
		const copy = await done(s, await again(s, SPARE, "Copy"));
		expect(copy.job?.state).toBe("succeeded");
		expect(idAt(copy.slot)).toMatch(/^[0-9a-f]{32}$/);
		expect(idAt(copy.slot)).not.toBe(id);
		at.marker = undefined;
		const itself = await done(s, await again(s, STICK));
		expect(itself.job?.state).toBe("succeeded");
		expect(idAt(itself.slot)).toBe(id);
	});

	test("a copy of the files of a disk on the list is a disk of its own too", async () => {
		const { s, at } = marked();
		await done(s, await erase(s, STICK, "Stick"));
		const id = idAt() ?? "";
		data(id);
		at.marker = { diskId: id, slot: "disk1", fsUuid: otherFs };
		const { job, slot } = await done(s, await again(s));
		expect([job?.state, slot]).toEqual(["succeeded", "disk2"]);
		expect(idAt()).toBe(id);
		expect(idAt("disk2")).not.toBe(id);
	});

	test("the marker of a disk neod knows is not written over while a copy has its id on the list", async () => {
		const s = setup();
		// as beta.12 took a copy: under the id of the disk it was made from
		await done(s, await erase(s, STICK, "Stick"));
		const id = idAt() ?? "";
		data(id);
		await markSpare(s, id);
		await expect(s.disks.attach(await again(s))).rejects.toThrow(
			"take Stick off the list first (sudo neo disks forget disk1)",
		);
		await s.disks.forget("disk1", { leave: true });
		expect((await done(s, await again(s))).slot).toBe("disk1");
		expect(idAt()).toBe(id);
	});

	test("with the same id as a disk on the list and nothing that names it: a new id, and repair does not take it back", async () => {
		const s = setup();
		await done(s, await erase(s, STICK, "Stick"));
		const id = idAt() ?? "";
		await markSpare(s, id);
		const drive = await driveOf(s, SPARE);
		await s.mock.call("datadisk.attach", {
			driveId: SPARE,
			expect: driveLayoutDigest(drive),
			partition: drive.partitions[0]?.path ?? "",
			uuid: drive.partitions[0]?.uuid ?? "",
			slot: "disk2",
			diskId: id,
			takeOver: false,
		});
		await expect(s.disks.adopt("disk2")).rejects.toThrow(
			"the same id as Stick",
		);
		await s.mock.call("datadisk.detach", { slot: "disk2" });
		const { job, slot } = await done(s, await again(s));
		expect([job?.state, slot]).toEqual(["succeeded", "disk2"]);
		expect(idAt()).toBe(id);
		expect(idAt("disk2")).not.toBe(id);
	});

	describe("a try to keep it that was cut off, done again", () => {
		/** The row of the first try is there and the system has no unit for it. */
		const cut = async (s: Setup, named = false) => {
			await done(s, await again(s));
			const id = idAt() ?? "";
			if (named) data(id);
			await s.mock.call("datadisk.detach", { slot: "disk1" });
			db.update(dataDisk).set({ finished: false }).run();
			return id;
		};

		test("the marker is the one of that try: the same id, with nothing to take over", async () => {
			const s = setup();
			const id = await cut(s);
			const { job } = await done(s, await keep(s, SPARE, "Archive"));
			expect(job?.state).toBe("succeeded");
			expect(idAt()).toBe(id);
		});

		test.each([
			["no marker", null],
			[
				"the marker of another disk",
				{ diskId: "e".repeat(32), slot: "disk1", fsUuid: "own" },
			],
			["a marker that came with files from elsewhere", { fsUuid: otherFs }],
		])("%s: a new id", async (_, marker) => {
			const { s, at } = marked();
			const id = await cut(s);
			const own = (await driveOf(s, SPARE)).partitions[0]?.uuid;
			at.marker = marker && {
				diskId: id,
				slot: "disk1",
				...marker,
				fsUuid: marker.fsUuid === "own" ? own : marker.fsUuid,
			};
			const { job } = await done(s, await again(s));
			expect(job?.state).toBe("succeeded");
			expect(idAt()).toMatch(/^[0-9a-f]{32}$/);
			expect(idAt()).not.toBe(id);
			expect(await stateOf(s)).toBe("ready");
		});

		test("cut while the marker was written, with apps that wait for the disk: it keeps its id", async () => {
			const { s, at } = marked();
			const id = await cut(s, true);
			at.marker = null;
			// the mock still has the marker, and the id is the same
			const { job } = await done(s, await again(s));
			expect(job?.state).toBe("succeeded");
			expect(idAt()).toBe(id);
		});

		test("with its unit still there, the marker is looked at once that is gone", async () => {
			const { s, at } = marked();
			await done(s, await again(s));
			db.update(dataDisk).set({ finished: false }).run();
			const known = "b".repeat(32);
			data(known);
			const own = (await driveOf(s, SPARE)).partitions[0]?.uuid;
			at.marker = { diskId: known, slot: "disk1", fsUuid: own };
			const first = await done(s, await again(s));
			expect(first.job?.state).toBe("failed");
			expect(first.job?.message).toContain("Set it up once more");
			expect(await stateOf(s)).toBe("not-finished");
			await markSpare(s, known);
			expect((await done(s, await again(s))).job?.state).toBe("succeeded");
			expect(idAt()).toBe(known);
		});
	});

	test("the disk is looked at when it is connected; a marker of the wrong form is not used", async () => {
		const fsUuid = "0f0e0d0c-1111-2222-3333-444455556666";
		let marker: unknown = { diskId: "../../etc", slot: "disk1", fsUuid };
		const s: Setup = setup({
			call: (op, args) =>
				op === "datadisk.peek"
					? s.mock
							.call("datadisk.peek", args as never)
							.then((look) => ({ ...look, marker }))
					: undefined,
		});
		await done(s, await erase(s, SPARE, "Archive"));
		data(idAt() ?? "");
		await s.disks.forget("disk1", { leave: true });
		await expect(s.disks.attach(await again(s))).rejects.toThrow();
		marker = { diskId: "a".repeat(32), slot: "../disk1", fsUuid };
		await expect(s.disks.attach(await again(s))).rejects.toThrow();
		expect(db.select().from(dataDisk).all()).toEqual([]);
		expect(s.jobs.activeParams("disk.attach")).toEqual([]);
	});

	test("a disk whose marker is another one by the time it is connected is left as it is", async () => {
		const known = "b".repeat(32);
		const s: Setup = setup({
			call: (op, args) =>
				op === "datadisk.peek"
					? s.mock.call("datadisk.peek", args as never).then((look) => ({
							...look,
							marker: { diskId: known, slot: "disk1", fsUuid: look.uuid },
						}))
					: undefined,
		});
		await forgotten(s, () => data(known));
		const { job } = await done(s, await again(s));
		expect(job?.state).toBe("failed");
		expect(job?.message).toContain("was a data disk of another neod");
		expect(db.select().from(dataDisk).all()).toEqual([]);
	});

	test("a disk neod could not look into is not written over", async () => {
		const mock = createMockHelper({ usbStick: true, dataStepMs: 0 });
		const s: Setup = setup(
			{
				call: (op, args) =>
					op === "datadisk.peek"
						? mock.call("datadisk.peek", args as never).then((look) => ({
								...look,
								marker: null,
								cannotKeep: "unchecked",
							}))
						: undefined,
			},
			undefined,
			mock,
		);
		await forgotten(s);
		const { job } = await done(s, await again(s));
		expect(job?.state).toBe("failed");
	});

	describe("encrypted, with use-again", () => {
		const encrypted = async () => {
			const s = setup(
				{},
				undefined,
				createMockHelper({
					usbStick: true,
					dataStepMs: 0,
					encryptedSystem: true,
				}),
			);
			const id = await forgotten(s);
			const part = (await driveOf(s, SPARE)).partitions[0]?.path ?? "";
			return { s, id, part };
		};

		test("goes to its own place when that is free, else where the owner says", async () => {
			const { s, id, part } = await encrypted();
			await expect(s.disks.useAgain("disk2", part)).rejects.toThrow(
				`sudo neo disks use-again disk1 ${part}`,
			);
			expect(db.select().from(dataDisk).all()).toEqual([]);
			await done(s, await erase(s, STICK, "Stick"));
			await s.disks.useAgain("disk2", part);
			expect(idAt("disk2")).toBe(id);
		});

		test("the marker of a disk neod knows is not written over while a copy has its id on the list", async () => {
			const { s, id, part } = await encrypted();
			await done(s, await erase(s, STICK, "Stick"));
			db.update(dataDisk).set({ diskId: id }).run();
			await expect(s.disks.useAgain("disk2", part)).rejects.toThrow(
				"take Stick off the list first (sudo neo disks forget disk1)",
			);
			expect(idAt("disk2")).toBeUndefined();
			// nothing names it: a disk of its own
			db.delete(stackData).run();
			await s.disks.useAgain("disk2", part);
			expect(idAt("disk2")).toMatch(/^[0-9a-f]{32}$/);
			expect(idAt("disk2")).not.toBe(id);
			expect(await stateOf(s, "disk2")).toBe("ready");
		});

		test("the files of a data disk that were copied into it, with the marker, do not make it that disk", async () => {
			const { s, id, part } = await encrypted();
			const call = s.helper.call.bind(s.helper);
			s.helper.call = (async (op: never, args: never, opts: never) => {
				const answer = await call(op, args, opts);
				return op === "datadisk.unlock"
					? {
							...(answer as object),
							marker: { diskId: id, slot: "disk1", fsUuid: otherFs },
						}
					: answer;
			}) as HelperClient["call"];
			await s.disks.useAgain("disk2", part);
			expect(idAt("disk2")).toMatch(/^[0-9a-f]{32}$/);
			expect(idAt("disk2")).not.toBe(id);
		});
	});
});
