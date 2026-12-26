import type { PoolInfo } from "@neo/host";
import { describe, expect, test } from "vitest";
import {
	createDiskGuard,
	permissiveGuard,
	type Space,
	sharesSpaceAcrossDevices,
} from "./guard.js";

const GIB = 2 ** 30;

function rig(opts: {
	vms?: Partial<PoolInfo>;
	iso?: Partial<PoolInfo>;
	staging?: Space | "missing";
	percent?: number;
	pools?: PoolInfo[];
	/** neo-iso and the staging directory are on one filesystem (the NUC), neo-vms on another. */
	isoSharesStaging?: boolean;
	/** All three on one filesystem. */
	oneDisk?: boolean;
	/** The device lookup fails for every path. */
	unknownDevice?: boolean;
}) {
	const pool = (name: string, over: Partial<PoolInfo>): PoolInfo => ({
		name,
		path: `/var/lib/libvirt/images/${name}`,
		active: true,
		capacityBytes: 100 * GIB,
		allocationBytes: 0,
		availableBytes: 100 * GIB,
		...over,
	});
	const state = { percent: opts.percent ?? 10 };
	const statfsCalls: string[] = [];
	const poolArgs: ({ refresh?: boolean } | undefined)[] = [];
	const guard = createDiskGuard({
		driver: {
			pools: async (args) => {
				poolArgs.push(args);
				return (
					opts.pools ?? [
						pool("neo-vms", opts.vms ?? {}),
						pool("neo-iso", opts.iso ?? {}),
					]
				);
			},
		},
		reservePercent: () => state.percent,
		stagingDir: "/var/lib/neo/uploads",
		deviceOf: (path) => {
			if (opts.unknownDevice) return undefined;
			if (opts.oneDisk) return "disk";
			if (opts.isoSharesStaging && !path.endsWith("neo-vms")) return "shared";
			return path;
		},
		statfs: (path) => {
			statfsCalls.push(path);
			if (opts.staging === "missing") throw new Error("ENOENT");
			return (
				opts.staging ?? { capacityBytes: 100 * GIB, availableBytes: 100 * GIB }
			);
		},
	});
	return { guard, state, statfsCalls, poolArgs };
}

describe("disk guard", () => {
	test("refuses below the reserve with the message", async () => {
		const { guard } = rig({ vms: { availableBytes: 20 * GIB } });
		await expect(
			guard.check({ bytes: 11 * GIB, purpose: "create" }),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message:
				"Not enough free disk space: 11.0 GB needed, 20.0 GB free, 10.0 GB are kept free (Disk > VM reserve 10 %)",
		});
	});

	test("room promised to a request in flight is not promised again; releasing gives it back", async () => {
		const { guard } = rig({ vms: { availableBytes: 50 * GIB } });
		// 10 GiB are kept free, so 40 GiB can be spent: two of 30 do not fit together.
		const first = await guard.check({ bytes: 30 * GIB, purpose: "create" });
		await expect(
			guard.check({ bytes: 30 * GIB, purpose: "disk" }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		first();
		first(); // releasing twice does not give back more than was taken
		const second = await guard.check({ bytes: 30 * GIB, purpose: "disk" });
		await expect(
			guard.check({ bytes: 11 * GIB, purpose: "snapshot" }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		second();
	});

	test("an image copied into a library takes its room where the library lies, not where the disks do", async () => {
		const libraryFull = rig({
			vms: { availableBytes: 90 * GIB },
			iso: { availableBytes: 20 * GIB },
		});
		await expect(
			libraryFull.guard.check({ bytes: 11 * GIB, purpose: "image" }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		const disksFull = rig({
			vms: { availableBytes: 20 * GIB },
			iso: { availableBytes: 90 * GIB },
		});
		await expect(
			disksFull.guard.check({ bytes: 11 * GIB, purpose: "image" }),
		).resolves.toBeTypeOf("function");
	});

	test("checks that run at the same moment cannot all pass the same free space", async () => {
		const { guard } = rig({ vms: { availableBytes: 50 * GIB } });
		const results = await Promise.allSettled(
			[1, 2, 3, 4].map(() =>
				guard.check({ bytes: 15 * GIB, purpose: "create" }),
			),
		);
		expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(2);
	});

	test("a refused check reserves nothing", async () => {
		const { guard } = rig({ vms: { availableBytes: 50 * GIB } });
		await expect(
			guard.check({ bytes: 60 * GIB, purpose: "create" }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await expect(
			guard.check({ bytes: 40 * GIB, purpose: "create" }),
		).resolves.toBeTypeOf("function");
	});

	test("pools on one disk share their reservations", async () => {
		const { guard } = rig({
			oneDisk: true,
			vms: { availableBytes: 50 * GIB },
			iso: { availableBytes: 50 * GIB },
			staging: { capacityBytes: 100 * GIB, availableBytes: 50 * GIB },
		});
		await guard.check({ bytes: 30 * GIB, purpose: "create" });
		await expect(
			guard.check({ bytes: 20 * GIB, purpose: "upload" }),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});

	test("an upload whose staging directory and library are on one filesystem needs the whole amount there (I-1)", async () => {
		// 100 GiB filesystem, 10 GiB reserve, 55 GiB free, a 25 GiB file: both copies (50) exist together, which
		// leaves 5 GiB. Asked as 25 for each place alone it would pass.
		const space = { capacityBytes: 100 * GIB, availableBytes: 55 * GIB };
		const shared = rig({
			isoSharesStaging: true,
			iso: { availableBytes: 55 * GIB },
			staging: space,
		});
		await expect(
			shared.guard.check({ bytes: 50 * GIB, purpose: "upload" }),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("50.0 GB needed, 55.0 GB free"),
		});
		// The same numbers on two filesystems pass: each holds its own copy.
		const apart = rig({ iso: { availableBytes: 55 * GIB }, staging: space });
		await expect(
			apart.guard.check({ bytes: 50 * GIB, purpose: "upload" }),
		).resolves.toBeTypeOf("function");
		// And a shared filesystem that has room for both copies is allowed.
		const roomy = rig({
			isoSharesStaging: true,
			iso: { availableBytes: 61 * GIB },
			staging: { capacityBytes: 100 * GIB, availableBytes: 61 * GIB },
		});
		await expect(
			roomy.guard.check({ bytes: 50 * GIB, purpose: "upload" }),
		).resolves.toBeTypeOf("function");
	});

	test("when the device cannot be told, the places are assumed to share their space (M-R2-1)", async () => {
		const space = { capacityBytes: 100 * GIB, availableBytes: 55 * GIB };
		const unknown = rig({
			unknownDevice: true,
			iso: { availableBytes: 55 * GIB },
			staging: space,
		});
		// Both copies must fit in each place: 50 of 55 free leaves 5, below the 10 GiB reserve.
		await expect(
			unknown.guard.check({ bytes: 50 * GIB, purpose: "upload" }),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("50.0 GB needed, 55.0 GB free"),
		});
		// Unknown devices also share one reservation between pools.
		const { guard } = rig({
			unknownDevice: true,
			vms: { availableBytes: 50 * GIB },
			iso: { availableBytes: 50 * GIB },
			staging: { capacityBytes: 100 * GIB, availableBytes: 50 * GIB },
		});
		await guard.check({ bytes: 30 * GIB, purpose: "create" });
		await expect(
			guard.check({ bytes: 20 * GIB, purpose: "upload" }),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});

	test("btrfs and ZFS count as one pool of space across their devices", () => {
		expect(sharesSpaceAcrossDevices(0x9123683e)).toBe(true);
		expect(sharesSpaceAcrossDevices(0x2fc12fc1)).toBe(true);
		expect(sharesSpaceAcrossDevices(0xef53)).toBe(false); // ext4
		expect(sharesSpaceAcrossDevices(0x58465342)).toBe(false); // xfs
	});

	test("every check re-reads the pool before it decides (M-R2-3)", async () => {
		const { guard, poolArgs } = rig({});
		await guard.check({ bytes: GIB, purpose: "snapshot" });
		await guard.check({ bytes: GIB, purpose: "upload" });
		expect(poolArgs).toEqual([{ refresh: true }, { refresh: true }]);
	});

	test("headroom is the largest file whose two copies pass the check, and it reserves nothing", async () => {
		// two filesystems: each holds one copy, 100 GiB, 10 reserve, 60 and 45 free -> min(50, 35) = 35
		const apart = rig({
			iso: { availableBytes: 60 * GIB },
			staging: { capacityBytes: 100 * GIB, availableBytes: 45 * GIB },
		});
		expect(await apart.guard.headroom?.()).toBe(35 * GIB);
		// one filesystem holds both copies: (60 - 10) / 2
		const shared = rig({
			isoSharesStaging: true,
			iso: { availableBytes: 60 * GIB },
			staging: { capacityBytes: 100 * GIB, availableBytes: 60 * GIB },
		});
		expect(await shared.guard.headroom?.()).toBe(25 * GIB);
		// what a request has promised is not available
		await shared.guard.check({ bytes: 20 * GIB, purpose: "upload" });
		expect(await shared.guard.headroom?.()).toBe(15 * GIB);
		// a disk that is already below the reserve has no room
		const full = rig({ iso: { availableBytes: 5 * GIB } });
		expect(await full.guard.headroom?.()).toBe(0);
		expect(await permissiveGuard.headroom?.()).toBeUndefined();
	});

	test("headroom of a box is asked of the pool of that box, not of this server's (review M-8)", async () => {
		const pool = (name: string, availableBytes: number): PoolInfo => ({
			name,
			path: `/var/lib/libvirt/images/${name}`,
			active: true,
			capacityBytes: 1000 * GIB,
			allocationBytes: 0,
			availableBytes,
		});
		const here = async () => [
			pool("neo-vms", 500 * GIB),
			pool("neo-iso", 500 * GIB),
		];
		const there = async () => [
			pool("neo-vms", 30 * GIB),
			pool("neo-iso", 30 * GIB),
		];
		const guard = createDiskGuard({
			driver: {
				pools: here,
				on: () => ({ pools: there }),
			} as never,
			reservePercent: () => 0,
			stagingDir: "/var/lib/neo/uploads",
			deviceOf: (path) => path,
			statfs: () => ({ capacityBytes: 1000 * GIB, availableBytes: 500 * GIB }),
		});
		expect(await guard.headroom?.()).toBe(500 * GIB);
		// box 2's library has 30 GiB and holds one copy (the staging copy is on this server): that is the limit
		expect(await guard.headroom?.("box-0a1b2c3d" as never)).toBe(30 * GIB);
	});

	test("the permissive guard hands back a release that can be called", async () => {
		const release = await permissiveGuard.check({
			bytes: 1,
			purpose: "create",
		});
		expect(() => release()).not.toThrow();
	});

	test("samePool tells whether a directory shares its free space with the VM pool", async () => {
		const own = rig({});
		// the test rig gives every path its own device
		expect(await own.guard.samePool?.("/var/lib/neo/staging")).toBe(false);
		const one = rig({ oneDisk: true });
		expect(await one.guard.samePool?.("/var/lib/neo/staging")).toBe(true);
		// a device that cannot be told counts as shared, like everywhere else in the guard
		const unknown = rig({ unknownDevice: true });
		expect(await unknown.guard.samePool?.("/var/lib/neo/staging")).toBe(true);
	});

	test("reserveBytes is the Disk > VM reserve of the pool, read at every call", async () => {
		const { guard, state } = rig({ vms: { capacityBytes: 200 * GIB } });
		expect(await guard.reserveBytes?.()).toBe(20 * GIB);
		state.percent = 5;
		expect(await guard.reserveBytes?.()).toBe(10 * GIB);
		expect(await permissiveGuard.reserveBytes?.()).toBeUndefined();
	});

	test("the permissive guard says nothing is shared", async () => {
		expect(await permissiveGuard.samePool?.("/var/lib/neo/staging")).toBe(
			false,
		);
	});

	test("the real device lookup puts two directories of one filesystem together", async () => {
		const guard = createDiskGuard({
			driver: {
				pools: async () => [
					{
						name: "neo-iso",
						path: "/tmp",
						active: true,
						capacityBytes: 100 * GIB,
						allocationBytes: 0,
						availableBytes: 100 * GIB,
					},
				],
			},
			reservePercent: () => 0,
			stagingDir: "/tmp/neo-does-not-exist-yet/uploads",
			statfs: () => ({ capacityBytes: 100 * GIB, availableBytes: 100 * GIB }),
		});
		// /tmp and a directory below it share a filesystem, so one check holds the whole amount against both.
		const hold = await guard.check({ bytes: 80 * GIB, purpose: "upload" });
		await expect(
			guard.check({ bytes: 30 * GIB, purpose: "upload" }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		hold();
	});

	test("allows exactly at the reserve, refuses one byte more", async () => {
		const { guard } = rig({ vms: { availableBytes: 20 * GIB } });
		await expect(
			guard.check({ bytes: 10 * GIB, purpose: "disk" }),
		).resolves.toBeTypeOf("function");
		await expect(
			guard.check({ bytes: 10 * GIB + 1, purpose: "disk" }),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});

	test("the reserve is the setting, read at every check", async () => {
		const { guard, state } = rig({ vms: { availableBytes: 30 * GIB } });
		await expect(
			guard.check({ bytes: 15 * GIB, purpose: "snapshot" }),
		).resolves.toBeTypeOf("function");
		state.percent = 20;
		await expect(
			guard.check({ bytes: 15 * GIB, purpose: "snapshot" }),
		).rejects.toMatchObject({
			message: expect.stringContaining("VM reserve 20 %"),
		});
	});

	test.each(["create", "disk", "snapshot"] as const)(
		"%s is asked of neo-vms, never of neo-iso or the staging area",
		async (purpose) => {
			const { guard, statfsCalls } = rig({
				vms: { availableBytes: 50 * GIB },
				iso: { availableBytes: 0 },
				staging: { capacityBytes: 100 * GIB, availableBytes: 0 },
			});
			await expect(guard.check({ bytes: GIB, purpose })).resolves.toBeTypeOf(
				"function",
			);
			expect(statfsCalls).toEqual([]);
		},
	);

	test("uses neo-iso and staging for uploads, half of the bytes each", async () => {
		// a 30 GiB file: 60 GiB asked, 30 GiB for the library and 30 GiB for staging
		const ok = rig({
			vms: { availableBytes: 0 },
			iso: { availableBytes: 45 * GIB },
			staging: { capacityBytes: 100 * GIB, availableBytes: 45 * GIB },
		});
		await expect(
			ok.guard.check({ bytes: 60 * GIB, purpose: "upload" }),
		).resolves.toBeTypeOf("function");
		expect(ok.statfsCalls).toEqual(["/var/lib/neo/uploads"]);
		const isoFull = rig({
			iso: { availableBytes: 35 * GIB },
		});
		await expect(
			isoFull.guard.check({ bytes: 60 * GIB, purpose: "upload" }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		const stagingFull = rig({
			staging: { capacityBytes: 100 * GIB, availableBytes: 35 * GIB },
		});
		await expect(
			stagingFull.guard.check({ bytes: 60 * GIB, purpose: "upload" }),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("30.0 GB needed, 35.0 GB free"),
		});
	});

	test("an upload does not care how full the VM pool is", async () => {
		const { guard } = rig({ vms: { availableBytes: 0 } });
		await expect(
			guard.check({ bytes: 2 * GIB, purpose: "upload" }),
		).resolves.toBeTypeOf("function");
	});

	test("a pool that is missing or inactive is UNAVAILABLE, not a pass", async () => {
		await expect(
			rig({ pools: [] }).guard.check({ bytes: 1, purpose: "create" }),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		await expect(
			rig({ vms: { active: false } }).guard.check({
				bytes: 1,
				purpose: "disk",
			}),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		await expect(
			rig({ staging: "missing" }).guard.check({ bytes: 2, purpose: "upload" }),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
	});

	test("a size that is not a number is INVALID", async () => {
		const { guard } = rig({});
		for (const bytes of [Number.NaN, -1, Number.POSITIVE_INFINITY])
			await expect(
				guard.check({ bytes, purpose: "create" }),
			).rejects.toMatchObject({ code: "INVALID" });
	});

	test("the real filesystem default answers for a directory that does not exist yet", async () => {
		const guard = createDiskGuard({
			driver: {
				pools: async () => [
					{
						name: "neo-iso",
						path: "/x",
						active: true,
						capacityBytes: 100 * GIB,
						allocationBytes: 0,
						availableBytes: 100 * GIB,
					},
				],
			},
			reservePercent: () => 5,
			stagingDir: "/tmp/neo-does-not-exist-yet/uploads",
		});
		await expect(
			guard.check({ bytes: 2, purpose: "upload" }),
		).resolves.toBeTypeOf("function");
	});
});

describe("disk guard, work that writes (2c.0)", () => {
	test("a reservation shrinks as the upload writes", async () => {
		// 100 GiB, 10 GiB reserve, 60 GiB free on each of two filesystems. A 40 GiB file asks 40 GiB of each place.
		const r = rig({
			vms: { availableBytes: 100 * GIB },
			iso: { availableBytes: 60 * GIB },
			staging: { capacityBytes: 100 * GIB, availableBytes: 60 * GIB },
		});
		const upload = await r.guard.check({
			bytes: 80 * GIB,
			purpose: "upload",
		});
		// Both places hold 40 GiB: 20 GiB are left to spend in each, so 21 GiB of upload (42) is refused.
		await expect(
			r.guard.check({ bytes: 42 * GIB, purpose: "upload" }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		// 30 GiB are on disk now (the staging directory has 30 GiB less free, the statfs numbers move with it).
		upload.progress?.(30 * GIB);
		// Staging holds 10 GiB more to come. The pool copy has not started: its 40 GiB stay (20 free, 22 asked).
		await expect(
			r.guard.check({ bytes: 22 * GIB, purpose: "upload" }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		upload.progress?.(40 * GIB);
		// The staging copy is complete, the pool copy still holds 40 GiB.
		await expect(
			r.guard.check({ bytes: 22 * GIB, purpose: "upload" }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		upload.progress?.(70 * GIB);
		// 10 GiB of the pool copy are left, so another upload of 40 GiB (20 each side) fits.
		await expect(
			r.guard.check({ bytes: 40 * GIB, purpose: "upload" }),
		).resolves.toBeTypeOf("function");
	});

	test("on one filesystem the written bytes count once", async () => {
		const r = rig({
			vms: { availableBytes: 100 * GIB },
			oneDisk: true,
			iso: { availableBytes: 70 * GIB },
		});
		const job = await r.guard.check({ bytes: 50 * GIB, purpose: "create" });
		// 60 GiB can be spent (70 - 10 reserve... on the vms pool 100 - 10): 50 held, a second 50 does not fit.
		await expect(
			r.guard.check({ bytes: 50 * GIB, purpose: "disk" }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		job.progress?.(45 * GIB);
		await expect(
			r.guard.check({ bytes: 80 * GIB, purpose: "disk" }),
		).resolves.toBeTypeOf("function");
	});

	test("progress never grows a reservation and is ignored after the release", async () => {
		const r = rig({ vms: { availableBytes: 50 * GIB } });
		const held = await r.guard.check({ bytes: 30 * GIB, purpose: "create" });
		held.progress?.(20 * GIB);
		held.progress?.(5 * GIB); // a smaller number later does not take room back
		held.progress?.(Number.NaN);
		// 10 GiB are held: 30 GiB can still be spent (50 - 10 reserve - 10 held).
		await expect(
			r.guard.check({ bytes: 30 * GIB, purpose: "disk" }),
		).resolves.toBeTypeOf("function");
		held();
		held.progress?.(1);
		held();
	});

	test("an export checks staging and exports, not the vm pool", async () => {
		const spaces: Record<string, Space> = {
			"/var/lib/neo/staging": {
				capacityBytes: 100 * GIB,
				availableBytes: 50 * GIB,
			},
			"/var/lib/neo/exports": {
				capacityBytes: 100 * GIB,
				availableBytes: 50 * GIB,
			},
		};
		const asked: string[] = [];
		const guard = createDiskGuard({
			driver: {
				pools: async () => {
					asked.push("pools");
					return [];
				},
			},
			reservePercent: () => 10,
			deviceOf: (path) => path,
			statfs: (path) => {
				asked.push(path);
				const space = spaces[path];
				if (!space) throw new Error("ENOENT");
				return space;
			},
		});
		const need = {
			purpose: "export" as const,
			staging: "/var/lib/neo/staging",
			output: "/var/lib/neo/exports",
		};
		// The pool is full (not even asked), the two folders have room for 30 GiB each.
		await expect(guard.check({ ...need, bytes: 60 * GIB })).resolves.toBeTypeOf(
			"function",
		);
		expect(asked).toEqual(["/var/lib/neo/staging", "/var/lib/neo/exports"]);
		// Output folder with less room: refused, naming the sizes.
		spaces["/var/lib/neo/exports"] = {
			capacityBytes: 100 * GIB,
			availableBytes: 35 * GIB,
		};
		await expect(
			guard.check({ ...need, bytes: 60 * GIB }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		// A folder that cannot be read is UNAVAILABLE, not a pass.
		delete spaces["/var/lib/neo/exports"];
		await expect(guard.check({ ...need, bytes: 2 })).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		// An export without its folders is a programming error, not a pass.
		await expect(
			guard.check({ purpose: "export", bytes: 2 } as never),
		).rejects.toMatchObject({ code: "INVALID" });
	});

	test("restore holds the room of work that was running before a restart, without asking", async () => {
		// 8 GiB free of 100, below the 10 GiB reserve: a check would refuse, a restore takes the room anyway.
		const r = rig({ vms: { availableBytes: 8 * GIB } });
		await expect(
			r.guard.check({ bytes: 1, purpose: "create" }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		const restored = await r.guard.restore?.({
			bytes: 30 * GIB,
			writtenBytes: 25 * GIB,
			purpose: "create",
		});
		expect(restored).toBeTypeOf("function");
		// Only the 5 GiB still to write are held: with 50 GiB free a 30 GiB request passes.
		const later = rig({ vms: { availableBytes: 50 * GIB } });
		const held = await later.guard.restore?.({
			bytes: 30 * GIB,
			writtenBytes: 25 * GIB,
			purpose: "create",
		});
		// 50 - 10 reserve - 5 held = 35 GiB can still be spent, not one GiB more.
		const big = await later.guard.check({ bytes: 35 * GIB, purpose: "disk" });
		await expect(
			later.guard.check({ bytes: 1 * GIB, purpose: "disk" }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		big();
		held?.();
		await expect(
			later.guard.check({ bytes: 40 * GIB, purpose: "disk" }),
		).resolves.toBeTypeOf("function");
	});

	test("the permissive guard restores and reports progress without effect", async () => {
		const release = await permissiveGuard.restore?.({
			bytes: 1,
			writtenBytes: 0,
			purpose: "create",
		});
		release?.();
	});
});
