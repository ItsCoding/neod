import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { duplexPair } from "node:stream";
import { inspect } from "node:util";
import {
	createMockHelper,
	createRealHelper,
	type HelperClient,
	type HostDrivers,
} from "@neo/host";
import {
	CONFIRM_MESSAGE,
	DRIVE_PAGE_OLD_MESSAGE,
	driveLayoutDigest,
	NeoError,
} from "@neo/shared";
import { TRPCError } from "@trpc/server";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { appOfProcedure, kindOfProcedure } from "../access/map.js";
import type { Context } from "../context.js";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { audit, dataDisk, dataDiskKey } from "../db/schema.js";
import { createDataDisks } from "../disk/data-disks/wiring.js";
import { listDrives } from "../disk/drives.js";
import { JobService } from "../jobs/service.js";
import { formatRecoveryKey } from "../statelock/recovery.js";
import { appRouter } from "./index.js";

// disk.data.*: the panel only. Erasing takes the typed phrase and then the password; keeping the files takes neither. Every
// call is audited with the slot, the drive and the mode, never a name from the disk.

const SPARE = "ST4000VN006-3CW104-ZW60A1B2-4000787030016";
const STICK = "SanDisk_Ultra_Fit-4C530001231221108292-31914983424";

let db: Db;
let root: string;
let confirmations = 0;
let now = 1;
let blocked: string | null = null;
beforeEach(() => {
	db = openDb(":memory:");
	runMigrations(db);
	root = mkdtempSync(join(tmpdir(), "neo-disk-data-"));
	confirmations = 0;
	blocked = null;
});
afterEach(() => {
	vi.unstubAllEnvs();
	db.$client.close();
	rmSync(root, { recursive: true, force: true });
});

const setup = (
	helper = createMockHelper({
		usbStick: true,
		dataStepMs: 0,
	}) as HelperClient,
	log: (line: string) => void = () => {},
) => {
	const jobs = new JobService({
		db,
		root,
		clock: () => now++,
		mode: "in-process",
		host: { helper } as HostDrivers,
		pollMs: 10_000,
	});
	const data = createDataDisks({
		db,
		helper,
		jobs,
		clock: () => now++,
		log,
		onError: (what, error) => log(`${what}: ${String(error)}`),
		blocked: () => blocked,
	});
	const context = (over: Record<string, unknown> = {}) =>
		({
			session: { id: "s1", ownerId: "owner-1" },
			peer: "127.0.0.1",
			ip: "127.0.0.1",
			network: "lan",
			services: { disk: { data }, jobs },
			deps: {
				db,
				host: { helper },
				clock: () => 1,
				auth: {
					isActive: () => true,
					consumeCritical: () => {
						if (confirmations <= 0)
							throw new NeoError("FORBIDDEN", CONFIRM_MESSAGE);
						confirmations -= 1;
					},
				},
				config: { features: [] },
			},
			csrf: { valid: () => true },
			csrfHeader: "csrf",
			...over,
		}) as unknown as Context;
	const caller = (over: Record<string, unknown> = {}) =>
		appRouter.createCaller(context(over)).disk;
	const drive = async (id: string) => {
		const found = (await listDrives(helper)).drives.find((d) => d.id === id);
		if (!found) throw new Error("no such drive");
		return { ...found, expect: driveLayoutDigest(found) };
	};
	return { helper, jobs, data, caller, drive };
};

type Setup = ReturnType<typeof setup>;

const audits = () =>
	(
		db.select().from(audit).all() as {
			action: string;
			target: string | null;
			detail: unknown;
		}[]
	).map((a) => [a.action, a.target, a.detail]);

const keepInput = async (s: Setup, name = "Archive") => {
	const drive = await s.drive(SPARE);
	return {
		mode: "keep" as const,
		driveId: SPARE,
		expect: drive.expect,
		name,
		partition: drive.partitions[0]?.path ?? "",
		takeOver: false,
	};
};

const eraseInput = async (s: Setup, confirm: string, name = "Archive") => ({
	mode: "erase" as const,
	driveId: SPARE,
	expect: (await s.drive(SPARE)).expect,
	name,
	confirm,
});

const finished = async (s: Setup, jobId: string) => {
	await s.jobs.ended(jobId);
	expect(s.jobs.get(jobId)?.state).toBe("succeeded");
};

describe("who may", () => {
	test("every call needs the panel: no visitor, no API token, no Assistant", async () => {
		const s = setup();
		const diskId = "a".repeat(32);
		const calls = (c: ReturnType<Setup["caller"]>) => [
			() => c.data.list(),
			() =>
				c.data.peek({
					driveId: SPARE,
					expect: "0".repeat(32),
					partition: null,
				}),
			async () => c.data.attach(await keepInput(s)),
			() => c.data.rename({ slot: "disk1", name: "x" }),
			() => c.data.retry({ slot: "disk1" }),
			() => c.data.stop({ slot: "disk1" }),
			() =>
				c.data.eject({
					slot: "disk1",
					driveId: SPARE,
					expect: "0".repeat(32),
				}),
			() => c.data.clear({ slot: "disk1" }),
			() => c.data.adopt({ slot: "disk1" }),
			() => c.data.uses(),
			() => c.data.recoveryKey({ slot: "disk1", diskId, written: true }),
			() => c.data.recoveryKey({ slot: "disk1", diskId, written: false }),
		];
		for (const call of calls(s.caller({ session: null })))
			await expect(call()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
		for (const over of [
			{ apiToken: { id: "t1" } },
			{ assistant: { chatId: "c1" } },
		])
			for (const call of calls(s.caller(over)))
				await expect(call()).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(s.jobs.list()).toEqual([]);
	});

	test("judged by Settings, the list as a read", () => {
		for (const path of ["list", "peek", "attach", "stop", "clear"])
			expect(appOfProcedure(`disk.data.${path}`)).toBe("settings");
		expect(kindOfProcedure("disk.data.list", "query")).toBe("view");
		expect(kindOfProcedure("disk.data.attach", "mutation")).toBe("change");
	});
});

describe("erase", () => {
	test("the typed phrase comes first, then the password; neither is used up by the other", async () => {
		const s = setup();
		const device = (await s.drive(SPARE)).path.slice(5);
		confirmations = 1;
		await expect(
			s.caller().data.attach(await eraseInput(s, device)),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: `Type erase ${device} to confirm.`,
		});
		expect(confirmations).toBe(1);
		confirmations = 0;
		await expect(
			s.caller().data.attach(await eraseInput(s, `erase ${device}`)),
		).rejects.toMatchObject({ code: "FORBIDDEN", message: CONFIRM_MESSAGE });
		expect(s.jobs.list()).toEqual([]);
		confirmations = 1;
		const { jobId, slot } = await s
			.caller()
			.data.attach(await eraseInput(s, `erase ${device}`));
		expect(slot).toBe("disk1");
		await finished(s, jobId);
		expect(confirmations).toBe(0);
		// the wrong phrase is on record; asking for the confirmation is the page's ordinary first step and is not
		expect(audits()).toEqual([
			[
				"disk.data.attach.refused",
				SPARE,
				{ mode: "erase", reason: `Type erase ${device} to confirm.` },
			],
			["disk.data.attach", SPARE, { mode: "erase", slot: "disk1" }],
		]);
	});

	test("what was typed is never written down", async () => {
		const s = setup();
		await expect(
			s.caller().data.attach(await eraseInput(s, "typed by hand")),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(audits()).toHaveLength(1);
		expect(JSON.stringify(audits())).not.toContain("typed by hand");
	});

	test("an empty drive is confirmed with its name alone", async () => {
		vi.stubEnv("NEO_MOCK_DRIVES", "data");
		const s = setup();
		const blank = (await listDrives(s.helper)).drives.find(
			(d) => d.partitions.length === 0 && d.table === null,
		);
		if (!blank) throw new Error("the mock has no empty drive");
		confirmations = 1;
		const { jobId } = await s.caller().data.attach({
			mode: "erase",
			driveId: blank.id,
			expect: driveLayoutDigest(blank),
			name: "New",
			confirm: blank.path.slice(5),
		});
		await finished(s, jobId);
	});

	test("nothing is asked while neod is being updated", async () => {
		const s = setup();
		blocked = "neod is being updated. Wait until that is done.";
		confirmations = 1;
		await expect(
			s.caller().data.attach(await eraseInput(s, "erase sdb")),
		).rejects.toMatchObject({ code: "CONFLICT", message: blocked });
		expect(confirmations).toBe(1);
		expect(audits()).toEqual([
			["disk.data.attach.refused", SPARE, { mode: "erase", reason: blocked }],
		]);
	});
});

describe("keep, look and the rest", () => {
	test("keeping the files asks for no password; every step is audited", async () => {
		const s = setup();
		const c = s.caller();
		const { jobId } = await c.data.attach(await keepInput(s));
		await finished(s, jobId);
		await c.data.rename({ slot: "disk1", name: "Old" });
		await c.data.stop({ slot: "disk1" });
		await c.data.retry({ slot: "disk1" });
		await expect(
			c.data.eject({
				slot: "disk1",
				driveId: SPARE,
				expect: (await s.drive(SPARE)).expect,
			}),
		).rejects.toThrow("Only a removable drive can be ejected");
		await expect(c.data.clear({ slot: "disk1" })).rejects.toThrow(
			"neod remembers a disk there",
		);
		expect((await c.data.list()).disks).toMatchObject([
			{ slot: "disk1", name: "Old", state: "ready" },
		]);
		expect(audits()).toEqual([
			["disk.data.attach", SPARE, { mode: "keep", slot: "disk1" }],
			["disk.data.rename", "disk1", null],
			["disk.data.stop", "disk1", null],
			["disk.data.retry", "disk1", null],
			[
				"disk.data.eject.refused",
				"disk1",
				{ drive: SPARE, reason: "Only a removable drive can be ejected" },
			],
			[
				"disk.data.clear.refused",
				"disk1",
				{ reason: "neod remembers a disk there" },
			],
		]);
	});

	test("taking a disk back into the list is audited", async () => {
		const s = setup();
		const c = s.caller();
		const { jobId } = await c.data.attach(await keepInput(s));
		await finished(s, jobId);
		db.$client.exec("DELETE FROM data_disk");
		await c.data.adopt({ slot: "disk1" });
		await expect(c.data.adopt({ slot: "disk2" })).rejects.toThrow(
			"There is no disk there",
		);
		expect(audits().slice(1)).toEqual([
			["disk.data.adopt", "disk1", null],
			[
				"disk.data.adopt.refused",
				"disk2",
				{ reason: "There is no disk there" },
			],
		]);
	});

	test("a refused set up is audited with the drive and the mode", async () => {
		const s = setup();
		const input = { ...(await keepInput(s)), partition: "/dev/sdz1" };
		await expect(s.caller().data.attach(input)).rejects.toThrow(
			"That partition is not on that drive",
		);
		expect(audits()).toEqual([
			[
				"disk.data.attach.refused",
				SPARE,
				{ mode: "keep", reason: "That partition is not on that drive" },
			],
		]);
	});

	test("a look shows the names on the disk and keeps none of them", async () => {
		const s = setup();
		const drive = await s.drive(SPARE);
		const seen = await s
			.caller()
			.data.peek({ driveId: SPARE, expect: drive.expect, partition: null });
		expect(seen.entries).toContain("vm-2025");
		expect(audits()).toEqual([["disk.data.peek", SPARE, null]]);
		const stored = JSON.stringify([
			db.$client.prepare("SELECT * FROM audit").all(),
			db.$client.prepare("SELECT * FROM job").all(),
			db.$client.prepare("SELECT * FROM data_disk").all(),
		]);
		expect(stored).not.toContain("vm-2025");
	});
});

describe("format and partition", () => {
	const format = async (s: Setup, confirm: string) => {
		const drive = await s.drive(STICK);
		return {
			driveId: STICK,
			expect: drive.expect,
			target: drive.partitions[0]?.path ?? "",
			fs: "ext4" as const,
			label: "stick",
			confirm,
		};
	};

	test("take the same phrase as erasing, and wait while neod is updated", async () => {
		const s = setup();
		const device = (await s.drive(STICK)).path.slice(5);
		confirmations = 1;
		await expect(
			s.caller().drive.format(await format(s, device)),
		).rejects.toThrow(`Type erase ${device} to confirm.`);
		blocked = "neod is being updated. Wait until that is done.";
		await expect(
			s.caller().drive.format(await format(s, `erase ${device}`)),
		).rejects.toMatchObject({ code: "CONFLICT", message: blocked });
		await expect(
			s.caller().drive.partition({
				driveId: STICK,
				expect: (await s.drive(STICK)).expect,
				table: "gpt",
				parts: [{ sizeBytes: "rest", fs: "ext4", label: "a" }],
				confirm: `erase ${device}`,
			}),
		).rejects.toMatchObject({ code: "CONFLICT", message: blocked });
		expect(confirmations).toBe(1);
		blocked = null;
		await s.caller().drive.format(await format(s, `erase ${device}`));
		expect(s.data.busy()).toBeNull();
	});

	test("a page from before the update is still told to reload", async () => {
		const s = setup();
		await expect(
			s.caller().drive.format({ driveId: STICK } as never),
		).rejects.toThrow(DRIVE_PAGE_OLD_MESSAGE);
	});
});

// The recovery key opens the disk anywhere. It is made by root's side and shown by `sudo neo disks recovery-key`; the panel has
// no way to it. Here the host knows one, and puts it wherever a host could let it slip.
describe("the recovery key", () => {
	const KEY = formatRecoveryKey(Buffer.alloc(32, 0xa7));
	const FORMS = [KEY, KEY.replaceAll("-", ""), KEY.slice(0, 15)];

	/** neod's own client of the helper, and at the other end of its socket one that puts the key into every refusal. */
	const refusing = (mock: HelperClient): HelperClient =>
		createRealHelper({
			connect: () => {
				const [ours, theirs] = duplexPair();
				theirs.once("data", (line: Buffer) => {
					const { id, op, args } = JSON.parse(line.toString("utf8"));
					const reads = op === "disk.drives" || op === "datadisk.status";
					const answer = reads
						? mock.call(op as never, args as never)
						: Promise.reject(
								new Error(`cryptsetup: ${KEY} (${KEY.replaceAll("-", "")})`),
							);
					void answer
						.then(
							(result) => ({ v: 1, id, ok: true, result }),
							(error: Error) => ({
								v: 1,
								id,
								ok: false,
								error: { code: "UNAVAILABLE", message: error.message },
							}),
						)
						.then((said) => theirs.write(`${JSON.stringify(said)}\n`));
				});
				return ours;
			},
		});

	const rig = (slip: "nowhere" | "answers" | "errors") => {
		const mock = createMockHelper({
			usbStick: true,
			dataStepMs: 0,
			encryptedSystem: true,
		});
		const lines: string[] = [];
		const helper = {
			...mock,
			async call(op: string, args: unknown, opts?: { onProgress?: unknown }) {
				const say = opts?.onProgress as ((p: unknown) => void) | undefined;
				if (slip === "answers") say?.({ step: "erase", recoveryKey: KEY });
				const answer = await mock.call(
					op as never,
					args as never,
					opts as never,
				);
				return slip === "answers" && op.startsWith("datadisk.")
					? { ...(answer as object), recoveryKey: KEY }
					: answer;
			},
		} as HelperClient;
		return {
			...setup(slip === "errors" ? refusing(mock) : helper, (line) =>
				lines.push(line),
			),
			lines,
		};
	};

	/** An error as the server's log has it: with everything it was made of. */
	const asTheLogHasIt = (error: unknown): string =>
		inspect(error, { depth: 10, showHidden: true });

	/** An error as it leaves the server. The text of one that is not neod's own stays in the server's log. */
	const asTheBrowserSees = (error: unknown) => {
		if (!(error instanceof TRPCError)) return null;
		return appRouter._def._config.errorFormatter({
			error,
			type: "mutation",
			path: undefined,
			input: undefined,
			ctx: undefined,
			shape: {
				message: error.message,
				code: -32603,
				data: { code: error.code, httpStatus: 500 },
			},
		});
	};

	test.each(["nowhere", "answers", "errors"] as const)(
		"is in no answer, job, log, audit row or error (the host lets it slip: %s)",
		async (slip) => {
			const s = rig(slip);
			const c = s.caller();
			const said: unknown[] = [];
			const attempt = async (call: () => Promise<unknown>) => {
				try {
					said.push(await call());
				} catch (error) {
					said.push(asTheBrowserSees(error));
					s.lines.push(asTheLogHasIt(error));
				}
			};
			confirmations = 1;
			await attempt(async () => {
				const started = await c.data.attach(await eraseInput(s, "erase sdb"));
				await s.jobs.ended(started.jobId);
				return started;
			});
			const drive = await s.drive(SPARE);
			const at = { driveId: SPARE, expect: drive.expect };
			const { diskId = "a".repeat(32) } =
				db.select().from(dataDisk).get() ?? {};
			for (const call of [
				() => c.data.list(),
				() => c.data.uses(),
				() => c.data.peek({ ...at, partition: null }),
				() => c.data.recoveryKey({ slot: "disk1", diskId, written: true }),
				() => c.data.recoveryKey({ slot: "disk1", diskId, written: false }),
				() => c.data.rename({ slot: "disk1", name: "Films" }),
				() => c.data.stop({ slot: "disk1" }),
				() => c.data.retry({ slot: "disk1" }),
				() => c.data.eject({ slot: "disk1", ...at }),
				() => c.data.adopt({ slot: "disk1" }),
				() => c.data.clear({ slot: "disk1" }),
				() => s.data.refresh(),
				() => s.data.repair(),
				async () => s.data.seenNow(),
				async () => s.jobs.list(),
			])
				await attempt(call);
			if (slip === "nowhere")
				expect((await c.data.list()).disks).toMatchObject([
					{ encrypted: true, name: "Films" },
				]);
			const tables = db.$client
				.prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
				.pluck()
				.all() as string[];
			const stored = tables.map((t) =>
				db.$client.prepare(`SELECT * FROM "${t}"`).all(),
			);
			const files = readdirSync(root, { recursive: true, withFileTypes: true })
				.filter((f) => f.isFile())
				.map((f) => readFileSync(join(f.parentPath, f.name), "utf8"));
			if (slip === "errors")
				expect(s.lines.join("\n")).toContain("cryptsetup: (a recovery key)");
			const everything = JSON.stringify([said, stored, files, s.lines]);
			for (const form of FORMS) expect(everything).not.toContain(form);
		},
	);

	test("saying it is written down is on record: who, and that it was taken back", async () => {
		const s = rig("nowhere");
		const c = s.caller();
		confirmations = 1;
		const { jobId } = await c.data.attach(await eraseInput(s, "erase sdb"));
		await finished(s, jobId);
		const { diskId = "" } = (await c.data.list()).disks[0] ?? {};
		await c.data.recoveryKey({ slot: "disk1", diskId, written: true });
		expect(db.select().from(dataDiskKey).all()).toEqual([
			{
				slot: "disk1",
				diskId,
				confirmedAt: expect.any(Number),
				confirmedBy: "owner-1",
			},
		]);
		await c.data.recoveryKey({ slot: "disk1", diskId, written: false });
		expect(db.select().from(dataDiskKey).all()).toEqual([]);
		expect(audits().slice(1)).toEqual([
			["disk.data.recoveryKey", "disk1", { written: true }],
			["disk.data.recoveryKey", "disk1", { written: false }],
		]);
	});
});
