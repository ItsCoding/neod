import { DriveList, NeoError } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { createMockDriveHost, mockSystemMoveMode } from "./drives.js";
import { createMockHelper } from "./helper.js";

const host = (mode: Parameters<typeof createMockDriveHost>[0]["systemMove"]) =>
	createMockDriveHost({
		usb: false,
		...(mode ? { systemMove: mode } : {}),
		eraseStepMs: 0,
	});

describe("the flag", () => {
	test("NEO_MOCK_SYSTEM_MOVE knows two modes and nothing else", () => {
		expect(mockSystemMoveMode(undefined)).toBe("none");
		expect(mockSystemMoveMode("")).toBe("none");
		expect(mockSystemMoveMode("source-preparing")).toBe("source-preparing");
		expect(mockSystemMoveMode(" target-kept-due ")).toBe("target-kept-due");
		expect(mockSystemMoveMode("erased")).toBe("none");
	});
});

describe("none", () => {
	test("three disks, no record", () => {
		const list = host("none").list(1);
		expect(list.drives.map((d) => d.path)).toEqual([
			"/dev/nvme0n1",
			"/dev/sda",
			"/dev/sdb",
		]);
		expect(list.systemMove).toBeUndefined();
		expect(DriveList.safeParse(list).success).toBe(true);
	});
});

describe("source-preparing", () => {
	test("the new disk is the move target: locked, with the reason and the use; the record says so", () => {
		const list = host("source-preparing").list(1);
		expect(DriveList.safeParse(list).success).toBe(true);
		const target = list.drives.find((d) => d.path === "/dev/nvme1n1");
		expect(target).toMatchObject({
			use: ["move-target"],
			changeable: false,
			lockedReason: "Being prepared as the new system disk",
		});
		expect(list.systemMove).toMatchObject({
			role: "source",
			state: "copied",
			canErase: false,
			newDriveId: target?.id,
		});
	});

	test("the erase is refused: this host still runs from the old disk", () => {
		const h = host("source-preparing");
		expect(() =>
			h.erasePlan({ driveId: "x", serial: "NEOMOVE000002", tableId: "" }),
		).toThrow(/still runs from the old system disk/);
	});
});

describe("target-kept-due", () => {
	const old = (h: ReturnType<typeof host>) => {
		const d = h.list(1).drives.find((x) => x.path === "/dev/sdd");
		if (!d) throw new Error("no old disk");
		return d;
	};
	const args = (h: ReturnType<typeof host>) => {
		const d = old(h);
		return { driveId: d.id, serial: d.serial ?? "", tableId: d.tableId ?? "" };
	};

	test("the old disk is the way back: locked with the date, can be erased", () => {
		const h = host("target-kept-due");
		const list = h.list(1);
		expect(DriveList.safeParse(list).success).toBe(true);
		expect(old(h)).toMatchObject({
			use: ["old-system"],
			changeable: false,
			lockedReason: expect.stringMatching(
				/^The old system disk: the way back until \d{4}-\d{2}-\d{2}$/,
			),
		});
		expect(list.systemMove).toMatchObject({
			role: "target",
			state: "kept",
			canErase: true,
			oldDriveId: old(h).id,
			method: null,
		});
	});

	test("the plan names the methods in order", () => {
		const h = host("target-kept-due");
		const plan = h.erasePlan(args(h));
		expect(plan.methods).toEqual([
			"blkdiscard-secure",
			"blkdiscard-zero",
			"zero-fill",
		]);
		expect(plan.note).toMatch(/SATA drive's own secure erase/);
	});

	test("refuses a wrong serial, a wrong table id and another drive", () => {
		const h = host("target-kept-due");
		const a = args(h);
		expect(() => h.erasePlan({ ...a, serial: "OTHER" })).toThrow(
			/not the old system disk/,
		);
		expect(() => h.erasePlan({ ...a, tableId: "zzzz" })).toThrow(
			/not the old system disk/,
		);
		expect(() => h.erasePlan({ ...a, driveId: "nothing" })).toThrow(
			/not there any more/,
		);
		expect(() =>
			h.erasePlan({
				driveId: "ST4000VN006-3CW104-ZW60A1B2-4000787030016",
				serial: "ZW60A1B2",
				tableId: "5f3c1a2e-7a40-4d0b-9a4c-0000000000a3",
			}),
		).toThrow(NeoError);
	});

	test("the erase reports its steps, wipes the disk, frees it and records the method; a second one is refused", async () => {
		const h = host("target-kept-due");
		const seen: string[] = [];
		const out = await h.eraseOld(args(h), {
			onProgress: (p) => seen.push(`${p.step}:${p.bytes}`),
		});
		expect(out).toMatchObject({
			ok: true,
			method: "blkdiscard-zero",
		});
		expect(seen[0]).toBe(
			"Trying: a discard with zeros: remapped blocks may keep old data:0",
		);
		expect(seen.length).toBe(4);
		const after = h.list(2);
		const d = after.drives.find((x) => x.path === "/dev/sdd");
		expect(d).toMatchObject({
			partitions: [],
			table: null,
			use: [],
			changeable: true,
			lockedReason: null,
		});
		expect(after.systemMove).toMatchObject({
			state: "erased",
			canErase: false,
			method: "blkdiscard-zero",
		});
		await expect(h.eraseOld(args(h))).rejects.toThrow(/erased already/);
	});

	test("a stop between steps ends the erase and leaves the disk as it was", async () => {
		const h = host("target-kept-due");
		const abort = new AbortController();
		abort.abort();
		await expect(h.eraseOld(args(h), { signal: abort.signal })).rejects.toThrow(
			/stopped/,
		);
		expect(old(h).use).toEqual(["old-system"]);
	});

	test("the mock helper answers the two operations and reports progress", async () => {
		const helper = createMockHelper({
			systemMove: "target-kept-due",
			eraseStepMs: 0,
		});
		const list = DriveList.parse(await helper.call("disk.drives", {}));
		const d = list.drives.find((x) => x.path === "/dev/sdd");
		const a = {
			driveId: d?.id ?? "",
			serial: d?.serial ?? "",
			tableId: d?.tableId ?? "",
		};
		const plan = await helper.call("system-move.erase-plan", a);
		expect(plan.methods.length).toBeGreaterThan(1);
		const steps: number[] = [];
		const out = await helper.call("system-move.erase-old", a, {
			onProgress: (p) => steps.push(p.bytes),
		});
		expect(out.method).toBe("blkdiscard-zero");
		expect(steps.at(-1)).toBeGreaterThan(0);
		// the helper checks the arguments like the real one
		await expect(
			helper.call("system-move.erase-plan", { ...a, extra: 1 } as never),
		).rejects.toThrow();
	});
});

describe("target-erase-stopped (N1)", () => {
	const old = (h: ReturnType<typeof host>) => {
		const d = h.list(1).drives.find((x) => x.path === "/dev/sdd");
		if (!d) throw new Error("no old disk");
		return d;
	};
	const args = (h: ReturnType<typeof host>) => {
		const d = old(h);
		return { driveId: d.id, serial: d.serial ?? "", tableId: d.tableId ?? "" };
	};

	test("the flag knows it", () => {
		expect(mockSystemMoveMode("target-erase-stopped")).toBe(
			"target-erase-stopped",
		);
	});

	test("the old disk has no table and no partitions, is still the old system disk and can be erased again", async () => {
		const h = host("target-erase-stopped");
		const list = h.list(1);
		expect(DriveList.safeParse(list).success).toBe(true);
		expect(old(h)).toMatchObject({
			table: null,
			tableId: null,
			partitions: [],
			use: ["old-system"],
			changeable: false,
		});
		expect(list.systemMove).toMatchObject({
			state: "kept",
			canErase: true,
			oldDriveId: old(h).id,
		});
		expect(args(h).tableId).toBe("");
		const out = await h.eraseOld(args(h));
		expect(out.ok).toBe(true);
		expect(h.list(2).systemMove).toMatchObject({ state: "erased" });
	});

	test("a stop in the real mock leaves the same state: blank, still the old disk, erasable", async () => {
		const h = host("target-kept-due");
		const abort = new AbortController();
		abort.abort();
		const first = args(h);
		await expect(h.eraseOld(first, { signal: abort.signal })).rejects.toThrow(
			/stopped/,
		);
		expect(old(h)).toMatchObject({
			table: null,
			partitions: [],
			use: ["old-system"],
		});
		expect(h.list(3).systemMove?.canErase).toBe(true);
		const out = await h.eraseOld({ ...first, tableId: "" });
		expect(out.ok).toBe(true);
	});
});
