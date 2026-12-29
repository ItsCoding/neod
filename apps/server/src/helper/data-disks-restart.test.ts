import type { HelperClient } from "@neo/host";
import { describe, expect, it } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { dataDiskAttention } from "../disk/data-disks/attention.js";
import { DataDisks } from "../disk/data-disks/service.js";
import { DataDiskStore } from "../disk/data-disks/store.js";
import {
	DISK_ID,
	photos,
	rig,
	SDB,
	system,
	U_PHOTOS,
	type World,
} from "./data-disks-world.js";

// "Stop using" holds until "Use again": the helper and neod's own side together, on a host that is started again.

const at = (world: World) => {
	if (world.uuidOf("/dev/sdb1") === undefined) return null;
	const part = world.lsblk
		.flatMap((d) => (d.children as Record<string, unknown>[]) ?? [])
		.find((d) => d.kname === "sdb1");
	return (part?.mountpoints as (string | null)[] | undefined)?.[0];
};

/** neod as it is after a start, over the same database. */
const neod = (
	r: ReturnType<typeof rig>,
	db: ReturnType<typeof openDb>,
	logged: string[] = [],
) =>
	new DataDisks({
		store: new DataDiskStore(db),
		helper: {
			call: (op: string, args: unknown) => r.call(op as never, args),
		} as unknown as HelperClient,
		jobs: { start: async () => ({}), activeParams: () => [] } as never,
		clock: () => 5,
		log: (line) => logged.push(line),
		onError: (what) => logged.push(what),
		headerShare: () => null,
	});

const setUp = async (removable: boolean) => {
	const r = rig(system(), photos(removable ? { tran: "usb", rm: true } : {}));
	await r.attach();
	const db = openDb(":memory:");
	runMigrations(db);
	const store = new DataDiskStore(db);
	store.add({
		slot: "disk1",
		diskId: DISK_ID,
		name: "Photos",
		fsType: "ext4",
		fsUuid: U_PHOTOS,
		driveId: SDB,
		removable,
		origin: "kept",
		createdAt: 1,
	});
	store.update("disk1", { finished: true });
	return { r, db };
};

describe("a disk the owner stopped", () => {
	it.each([false, true])(
		"stays stopped after a restart of the server, with no warning (removable: %s)",
		async (removable) => {
			const { r, db } = await setUp(removable);
			const before = neod(r, db);
			await before.check();
			expect((await before.list()).disks[0]).toMatchObject({
				state: "ready",
				comesBack: true,
			});
			await before.stop("disk1");
			await r.world.restart();
			expect(at(r.world)).toBeNull();

			const logged: string[] = [];
			const after = neod(r, db, logged);
			await after.check();
			await after.refresh();
			expect(at(r.world)).toBeNull();
			expect((await after.list()).disks[0]).toMatchObject({
				state: "stopped",
				comesBack: false,
			});
			expect(dataDiskAttention(after.seenNow(), new Map())).toEqual([]);
			expect(logged).toEqual([]);

			// used again: from then on it comes back by itself
			await after.retry("disk1");
			expect((await after.list()).disks[0]?.state).toBe("ready");
			await r.world.restart();
			expect(at(r.world)).not.toBeNull();
			expect((await neod(r, db).list()).disks[0]).toMatchObject({
				state: "ready",
				comesBack: true,
			});
		},
	);

	it("is not missed either when neod's own note of it is lost", async () => {
		const { r, db } = await setUp(false);
		await neod(r, db).stop("disk1");
		new DataDiskStore(db).update("disk1", { ejected: false });
		await r.world.restart();
		const after = neod(r, db);
		await after.refresh();
		await after.refresh();
		expect((await after.list()).disks[0]?.state).toBe("stopped");
		expect(at(r.world)).toBeNull();
	});

	it("is left alone when it is plugged in again; an ejected one connects", async () => {
		for (const how of ["stop", "eject"] as const) {
			const { r } = await setUp(true);
			if (how === "stop") await r.call("datadisk.stop", { slot: "disk1" });
			else await r.drive("datadisk.eject", SDB, { slot: "disk1" });
			await r.world.plug(r.world.pull("sdb"));
			expect(at(r.world) === null, how).toBe(how === "stop");
		}
	});

	it("is connected still when it could not be taken off, and then also after a restart", async () => {
		const { r, db } = await setUp(false);
		r.world.systemctlExit.set("stop", 1);
		const disks = neod(r, db);
		await expect(disks.stop("disk1")).rejects.toThrow();
		r.world.systemctlExit.delete("stop");
		await r.world.restart();
		expect((await neod(r, db).list()).disks[0]?.state).toBe("ready");
	});

	it("says so when a restart would connect it again", async () => {
		const { r } = await setUp(false);
		r.world.systemctlExit.set("disable", 1);
		await expect(r.call("datadisk.stop", { slot: "disk1" })).rejects.toThrow(
			"a restart of the server would connect it again",
		);
	});
});
