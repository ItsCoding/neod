import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	type ContainerRecord,
	createMockHelper,
	createMockVm,
	type HelperClient,
} from "@neo/host";
import { driveLayoutDigest } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { minimalSpec } from "../../../../packages/host/src/contract/vm.contract.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import {
	audit,
	dataDisk,
	stack,
	stackData,
	stackDataOld,
} from "../db/schema.js";
import { DockerStoreNotes } from "../disk/docker-store/notes.js";
import { listDrives } from "../disk/drives.js";
import { readDropSettings, writeDropSettings } from "../settings/drop.js";
import { type CliIo, runNeo } from "./neo.js";

// `neo disks list|repair|forget`: the data disks from the server's own shell.

const SPARE = "ST4000VN006-3CW104-ZW60A1B2-4000787030016";

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

async function fixture(encryptedSystem = false) {
	const dir = mkdtempSync(join(tmpdir(), "neo-cli-disks-"));
	cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
	const path = join(dir, "neo.db");
	const db = openDb(path);
	runMigrations(db);
	cleanup.push(() => db.$client.close());
	const mock = createMockHelper({ dataStepMs: 0, encryptedSystem });
	const vm = createMockVm();
	const running: ContainerRecord[] = [];
	/** Containers that are there and do not run. */
	const off: ContainerRecord[] = [];
	const stacks = join(dir, "stacks");
	const docker = {
		containers: async (o?: { all?: boolean }): Promise<ContainerRecord[]> =>
			o?.all ? [...running, ...off] : running,
	};
	const calls: string[] = [];
	const helper: HelperClient = {
		...mock,
		call: ((op: never, args: never, opts: never) => {
			calls.push(op);
			return mock.call(op, args, opts);
		}) as HelperClient["call"],
	};
	const out: string[] = [];
	const err: string[] = [];
	const io: CliIo = {
		out: (l) => out.push(l),
		err: (l) => err.push(l),
		readPassword: async () => "",
		readRecoveryCode: async () => "",
	};
	const run = async (...argv: string[]) => {
		out.length = 0;
		err.length = 0;
		calls.length = 0;
		return runNeo(
			argv,
			{ NEO_DB: path, NEO_STACKS_STATE: stacks },
			io,
			() => 5,
			{
				helper,
				vm,
				docker,
			},
		);
	};
	/** A disk as the server leaves it: the unit of the helper and the row. */
	const setUp = async (slot: "disk1" | "disk2", name: string) => {
		const drive = (await listDrives(mock)).drives.find((d) => d.id === SPARE);
		if (!drive) throw new Error("no spare drive");
		const part = drive.partitions[0];
		await mock.call("datadisk.attach", {
			driveId: SPARE,
			expect: driveLayoutDigest(drive),
			partition: part?.path ?? "",
			uuid: part?.uuid ?? "",
			slot,
			diskId: "a".repeat(32),
			takeOver: false,
		});
		db.insert(dataDisk)
			.values({
				slot,
				name,
				diskId: "a".repeat(32),
				fsType: "ext4",
				fsUuid: part?.uuid ?? "",
				driveId: SPARE,
				removable: false,
				origin: "kept",
				finished: true,
				createdAt: 1,
			})
			.run();
	};
	const actions = () =>
		db
			.select()
			.from(audit)
			.all()
			.map((a) => [a.action, a.target]);
	return {
		db,
		mock,
		vm,
		docker,
		running,
		off,
		stacks,
		run,
		setUp,
		out,
		err,
		calls,
		actions,
	};
}

describe("neo disks", () => {
	test("list: nothing, then each disk with how it is, and no name can draw on the terminal", async () => {
		const f = await fixture();
		expect(await f.run("disks", "list")).toBe(0);
		expect(f.out).toEqual(["No data disks."]);
		await f.setUp("disk1", "Arch\u001b[2Jive");
		expect(await f.run("disks", "list")).toBe(0);
		expect(f.out).toEqual([
			"disk1\t/srv/disks/disk1\tready\tArch\\u{1b}[2Jive",
		]);
	});

	test("repair writes the units that are gone and says which", async () => {
		const f = await fixture();
		await f.setUp("disk1", "Archive");
		expect(await f.run("disks", "repair")).toBe(0);
		expect(f.out).toEqual(["Every disk is set up in this system."]);
		await f.mock.call("datadisk.detach", { slot: "disk1" });
		expect(await f.run("disks", "repair")).toBe(0);
		expect(f.out).toEqual(["disk1\tArchive\tset up again"]);
		expect(f.calls).toContain("datadisk.restore");
		expect(f.actions()).toEqual([["disk.data.repair", "disk1"]]);
	});

	test("repair says when a disk is set up and not connected", async () => {
		const f = await fixture();
		await f.setUp("disk1", "Archive");
		await f.mock.call("datadisk.detach", { slot: "disk1" });
		const call = f.mock.call.bind(f.mock);
		f.mock.call = (async (op: never, args: never) => {
			const answer = await call(op, args);
			return op === "datadisk.restore" ? { ok: true, mounted: false } : answer;
		}) as typeof f.mock.call;
		expect(await f.run("disks", "repair")).toBe(0);
		expect(f.out).toEqual(["disk1\tArchive\tset up again, not connected"]);
	});

	test("forget takes the unit and the row away and touches no disk", async () => {
		const f = await fixture();
		await f.setUp("disk1", "Archive");
		expect(await f.run("disks", "forget", "disk1")).toBe(0);
		expect(f.out).toEqual([
			"neod forgot Archive (disk1). The files on it are as they were.",
		]);
		expect(f.calls.filter((op) => op !== "docker.store.status")).toEqual([
			"datadisk.status",
			"datadisk.detach",
		]);
		expect(f.db.select().from(dataDisk).all()).toEqual([]);
		expect(f.actions()).toEqual([["disk.data.forget", "disk1"]]);
		expect((await f.mock.call("datadisk.status", {})).slots).toEqual([]);
	});

	test("a disk that is not connected is taken off with Drop's items on it", async () => {
		const f = await fixture();
		await f.setUp("disk1", "Archive");
		writeDropSettings(
			f.db,
			{
				...readDropSettings(f.db),
				target: { kind: "disk", disk: "disk1", diskId: "a".repeat(32) },
			},
			1,
		);
		await f.mock.call("datadisk.stop", { slot: "disk1" });
		expect(await f.run("disks", "forget", "disk1")).toBe(1);
		expect(f.err.join()).toMatch(/holds data of Drop.* disk1 --yes/);
		expect(await f.run("disks", "forget", "disk1", "--yes")).toBe(0);
		expect(f.db.select().from(dataDisk).all()).toEqual([]);
	});

	describe("with a machine that has a disk there", () => {
		const withMachine = async () => {
			const f = await fixture();
			await f.setUp("disk1", "Archive");
			await f.vm.setDiskPool("neo-disk1", true);
			await f.vm.createVolume("neo-disk1", "vm-1.qcow2", 2 ** 30, "qcow2");
			const spec = minimalSpec("vm-1", await f.vm.capabilities());
			await f.vm.define({
				...spec,
				disks: spec.disks.map((d) => ({
					...d,
					pool: "neo-disk1" as const,
					volume: "vm-1.qcow2",
				})),
			});
			return f;
		};

		test("forget names it and does nothing without --yes", async () => {
			const f = await withMachine();
			expect(await f.run("disks", "forget", "disk1")).toBe(1);
			expect(f.err).toEqual([
				"Archive holds data of vm-1, which will not start without it. To take it off all the same: sudo neo disks forget disk1 --yes",
			]);
			expect(f.calls).not.toContain("datadisk.detach");
			expect(f.db.select().from(dataDisk).all()).toHaveLength(1);
			expect(f.actions()).toEqual([]);
			expect(await f.run("disks", "forget", "disk1", "--yes")).toBe(0);
			expect(f.db.select().from(dataDisk).all()).toEqual([]);
			expect((await f.vm.volumes("neo-disk1")).map((v) => v.name)).toEqual([
				"vm-1.qcow2",
			]);
		});

		test("a machine that runs has to be stopped, also with --yes", async () => {
			const f = await withMachine();
			await f.vm.power("vm-1", "start");
			expect(await f.run("disks", "forget", "disk1", "--yes")).toBe(1);
			expect(f.err.join(" ")).toContain("in use by vm-1");
		});

		test("a disk neod has no record of is named by its place", async () => {
			const f = await withMachine();
			f.db.delete(dataDisk).run();
			expect(await f.run("disks", "forget", "disk1")).toBe(1);
			expect(f.err.join(" ")).toContain("the disk at disk1 holds data of vm-1");
			expect(await f.run("disks", "forget", "disk1", "--yes")).toBe(0);
		});

		test("machines that cannot be seen are said, and --yes still works", async () => {
			const f = await withMachine();
			f.vm.list = async () => {
				throw new Error("libvirt is not there");
			};
			expect(await f.run("disks", "forget", "disk1")).toBe(1);
			expect(f.err.join(" ")).toContain(
				"neod cannot see now which machines have a disk on Archive",
			);
			expect(await f.run("disks", "forget", "disk1", "--yes")).toBe(0);
		});
	});

	describe("with an app that has data there", () => {
		const container = (over: Partial<ContainerRecord>) =>
			({ name: "shop-web-1", project: null, ...over }) as ContainerRecord;
		const withApp = async () => {
			const f = await fixture();
			await f.setUp("disk1", "Archive");
			f.db
				.insert(stack)
				.values({
					id: "s1",
					name: "shop",
					sourceKind: "inline",
					source: {},
					tags: [],
					autoDeploy: {},
					restartPolicy: "unless-stopped",
					hooks: [],
					limits: {},
					createdAt: 1,
					updatedAt: 1,
				})
				.run();
			f.db
				.insert(stackData)
				.values({
					stackId: "s1",
					item: "vol-db-00000001",
					kind: "volume",
					key: "db",
					place: "disk1",
					volume: "shop_db.disk1.1",
					path: "/srv/disks/disk1/neod/apps/shop/db.1",
					disk: f.db.select().from(dataDisk).get()?.diskId ?? null,
					at: 1,
				})
				.run();
			return f;
		};

		test("forget names it and does nothing without --yes", async () => {
			const f = await withApp();
			expect(await f.run("disks", "forget", "disk1")).toBe(1);
			expect(f.err).toEqual([
				"Archive holds data of stack shop, which will not start without it. To take it off all the same: sudo neo disks forget disk1 --yes",
			]);
			expect(f.calls).not.toContain("datadisk.detach");
			expect(f.db.select().from(dataDisk).all()).toHaveLength(1);
			expect(f.actions()).toEqual([]);
			expect(await f.run("disks", "forget", "disk1", "--yes")).toBe(0);
			expect(f.db.select().from(dataDisk).all()).toEqual([]);
			// where the data lies is still known: the app goes on waiting for the disk
			expect(f.db.select().from(stackData).all()).toHaveLength(1);
		});

		test("an app that runs has to be stopped, also with --yes, and also at a disk neod has no record of", async () => {
			const f = await withApp();
			f.running.push(container({ project: "shop" }));
			expect(await f.run("disks", "forget", "disk1", "--yes")).toBe(1);
			expect(f.err.join(" ")).toContain("Archive is in use by stack shop");
			f.db.delete(dataDisk).run();
			expect(await f.run("disks", "forget", "disk1", "--yes")).toBe(1);
			expect(f.err.join(" ")).toContain("in use by stack shop");
			expect(f.calls).not.toContain("datadisk.detach");
			f.running.length = 0;
			expect(await f.run("disks", "forget", "disk1")).toBe(1);
			expect(f.err.join(" ")).toContain(
				"the disk at disk1 holds data of stack shop",
			);
			expect(await f.run("disks", "forget", "disk1", "--yes")).toBe(0);
		});

		test("a container that has any folder of the disk counts too, and nothing of another disk", async () => {
			const f = await fixture();
			await f.setUp("disk1", "Archive");
			const at = (source: string) =>
				container({
					mounts: [
						{ type: "bind", source, target: "/x", rw: true, volume: null },
					],
				});
			f.running.push(at("/srv/disks/disk1/films"));
			expect(await f.run("disks", "forget", "disk1", "--yes")).toBe(1);
			expect(f.err.join(" ")).toContain("in use by shop-web-1");
			f.running.splice(0, 1, at("/srv/disks/disk10/films"));
			expect(await f.run("disks", "forget", "disk1")).toBe(0);
		});

		test("an old copy that lies there is named, and one that lies elsewhere is not", async () => {
			const f = await withApp();
			f.db.delete(stackData).run();
			const old = (id: string, place: "disk1" | "disk2") =>
				f.db
					.insert(stackDataOld)
					.values({
						id,
						stackId: "s1",
						stackName: "shop",
						item: "vol-db-00000001",
						kind: "volume",
						key: "db",
						place,
						volume: `shop_db.${place}.1`,
						path: `/srv/disks/${place}/neod/apps/shop/db.1`,
						bytes: 5,
						at: 1,
						why: "moved",
					})
					.run();
			old("0123456789ab", "disk1");
			old("0123456789ac", "disk2");
			expect(await f.run("disks", "forget", "disk1")).toBe(1);
			expect(f.err).toEqual([
				"Archive has an old copy of db of shop. Look first whether you still need it. To take it off all the same: sudo neo disks forget disk1 --yes",
			]);
			expect(await f.run("disks", "forget", "disk1", "--yes")).toBe(0);
		});

		test("an app that is off and has a folder of the owner's own there is named: by its file, or by what is left of its containers", async () => {
			const f = await withApp();
			f.db.delete(stackData).run();
			f.db.update(stack).set({ id: "0123456789ab" }).run();
			const file = join(f.stacks, "0123456789ab", "frozen.json");
			mkdirSync(dirname(file), { recursive: true });
			const deployed = (source: string) =>
				writeFileSync(
					file,
					JSON.stringify({
						services: {
							web: { volumes: [{ type: "bind", source, target: "/x" }] },
							db: {},
						},
					}),
				);
			deployed("/srv/disks/disk1/films");
			expect(await f.run("disks", "forget", "disk1")).toBe(1);
			expect(f.err.join(" ")).toContain("Archive holds data of stack shop,");
			deployed("/srv/disks/disk10/films");
			f.off.push(
				container({
					mounts: [
						{
							type: "bind",
							source: "/srv/disks/disk1/films",
							target: "/x",
							rw: true,
							volume: null,
						},
					],
				}),
			);
			expect(await f.run("disks", "forget", "disk1")).toBe(1);
			expect(f.err.join(" ")).toContain("holds data of shop-web-1,");
			f.off.length = 0;
			expect(await f.run("disks", "forget", "disk1")).toBe(0);
		});

		test("without Docker nothing runs that could be named: --yes still works", async () => {
			const f = await withApp();
			f.docker.containers = async () => {
				throw new Error("Docker is not there");
			};
			expect(await f.run("disks", "forget", "disk1")).toBe(1);
			expect(await f.run("disks", "forget", "disk1", "--yes")).toBe(0);
		});
	});

	test("a place whose unit cannot be read is listed with what to do by hand", async () => {
		const f = await fixture();
		const call = f.mock.call.bind(f.mock);
		f.mock.call = (async (op: never, args: never) =>
			op === "datadisk.status"
				? { slots: [], unreadable: ["disk2"] }
				: call(op, args)) as typeof f.mock.call;
		expect(await f.run("disks", "list")).toBe(0);
		expect(f.out).toEqual([
			"disk2\tneod cannot read the unit here (sudo rm /etc/systemd/system/srv-disks-disk2.mount, then sudo systemctl daemon-reload)",
		]);
		expect(await f.run("disks", "forget", "disk2")).toBe(1);
		expect(f.err.join(" ")).toContain(
			"Remove /etc/systemd/system/srv-disks-disk2.mount by hand",
		);
	});

	test("a disk with no record is listed, and repair takes it back", async () => {
		const f = await fixture();
		await f.setUp("disk1", "Archive");
		f.db.delete(dataDisk).run();
		await f.run("disks", "list");
		expect(f.out).toEqual([
			"disk1\tneod has no record of the disk here (sudo neo disks repair takes it back, sudo neo disks forget disk1 takes it off)",
		]);
		expect(await f.run("disks", "repair")).toBe(0);
		expect(f.out).toEqual(["disk1\told-backups\ttaken back into the list"]);
		expect(f.actions()).toEqual([["disk.data.adopt", "disk1"]]);
	});

	test("a set up that was cut off is listed and can be forgotten", async () => {
		const f = await fixture();
		await f.setUp("disk1", "Archive");
		f.db.delete(dataDisk).run();
		await f.run("disks", "list");
		expect(f.out).toEqual([
			"disk1\tneod has no record of the disk here (sudo neo disks repair takes it back, sudo neo disks forget disk1 takes it off)",
		]);
		expect(await f.run("disks", "forget", "disk1")).toBe(0);
		expect(f.out).toEqual(["neod took away what was left at disk1."]);
	});

	test("a set up that was not finished is listed as that, and forgetting it promises nothing about the files", async () => {
		const f = await fixture();
		await f.setUp("disk1", "Archive");
		f.db.update(dataDisk).set({ finished: false }).run();
		await f.run("disks", "list");
		expect(f.out).toEqual([
			"disk1\t/srv/disks/disk1\tnot-finished\tArchive (set it up again in the panel, or sudo neo disks forget disk1)",
		]);
		expect(await f.run("disks", "forget", "disk1")).toBe(0);
		expect(f.out).toEqual([
			"neod took Archive (disk1) off the list. It was not set up to the end.",
		]);
		expect((await f.mock.call("datadisk.status", {})).slots).toEqual([]);
	});

	test("a place with nothing in it, and words that are no command", async () => {
		const f = await fixture();
		expect(await f.run("disks", "forget", "disk3")).toBe(1);
		expect(f.err).toEqual(["There is no disk there"]);
		expect(await f.run("disks", "forget", "../x")).toBe(2);
		expect(await f.run("disks")).toBe(2);
		expect(f.calls).toEqual([]);
	});
});

describe("neo disks connect", () => {
	test("is for a slot and a partition, and says where the disk is", async () => {
		const f = await fixture(true);
		expect(await f.run("disks", "connect", "disk1", "/etc/passwd")).toBe(2);
		const drive = (await listDrives(f.mock)).drives.find((d) => d.id === SPARE);
		await f.mock.call("datadisk.erase", {
			driveId: SPARE,
			expect: drive ? driveLayoutDigest(drive) : "",
			slot: "disk1",
			holdsFiles: true,
			label: "",
		});
		const part = (await listDrives(f.mock)).drives.find((d) => d.id === SPARE)
			?.partitions[0]?.path;
		// asked first, by the service user, for the half that runs as root
		expect(await f.run("disks", "fits", "disk1", part ?? "")).toBe(0);
		expect(f.out).toEqual(["not="]);
		// it only looks
		expect(f.calls).toEqual(["disk.drives", "datadisk.status"]);
		expect(await f.run("disks", "connect", "disk1", part ?? "")).toBe(0);
		expect(f.out.at(-1)).toBe(
			"Disk 1 is connected at /srv/disks/disk1. The files on it are as they were.",
		);
		expect(f.actions()).toEqual([["disk.data.use-again", "disk1"]]);
		// no backup share in this database: said, and the exit code says it too
		expect(await f.run("disks", "header-backup", "disk1")).toBe(1);
		expect(f.out.join()).toMatch(/only on this system/);
		expect(await f.run("disks", "forget", "disk1")).toBe(0);
		expect(f.out.join("\n")).toMatch(/Its keys stay in \/etc\/neo\/disk-keys/);
		expect(f.out.join("\n")).toContain("sudo neo disks use-again disk1");
	});
});

describe("neo disks docker", () => {
	/** The running neod: it finds the wish in the database and answers. */
	const answers = (f: Awaited<ReturnType<typeof fixture>>, ok: boolean) => {
		const notes = new DockerStoreNotes(f.db, () => 5);
		const timer = setInterval(() => {
			const { wanted } = notes.read();
			if (wanted && !wanted.answer)
				notes.change({
					wanted: { ...wanted, answer: { ok, said: `to ${wanted.to}` } },
				});
		}, 50);
		cleanup.push(() => clearInterval(timer));
		return notes;
	};

	test("says where Docker's images are", async () => {
		const f = await fixture();
		expect(await f.run("disks", "docker")).toBe(0);
		expect(f.out).toEqual([
			"Docker's images\t/var/lib/containerd\tDocker runs",
		]);
		expect(f.calls).toEqual(["docker.store.status"]);
	});

	test("says what a move costs and does nothing without --yes", async () => {
		const f = await fixture();
		expect(await f.run("disks", "docker", "disk1")).toBe(2);
		expect(f.err.join()).toMatch(/Every app stops.*--yes/);
		expect(new DockerStoreNotes(f.db, () => 5).read().wanted).toBe(null);
		expect(f.actions()).toEqual([]);
	});

	test.each([
		[true, 0],
		[false, 1],
	])("asks neod, which does it, and says its answer (%s)", async (ok, code) => {
		const f = await fixture();
		const notes = answers(f, ok);
		expect(await f.run("disks", "docker", "disk1", "--yes")).toBe(code);
		expect((ok ? f.out : f.err).at(-1)).toBe("to disk1");
		expect(notes.read().wanted).toBe(null);
		expect(f.actions()).toEqual([["disk.docker.move", "disk1"]]);
		// it changes nothing on the host itself
		expect(f.calls).toEqual(["docker.store.status"]);
	});

	test("takes a place, never a path", async () => {
		const f = await fixture();
		for (const words of [
			["/srv"],
			["disk9"],
			["disk1", "--now"],
			["system", "--yes", "x"],
		])
			expect(await f.run("disks", "docker", ...words)).toBe(2);
		expect(f.calls).toEqual([]);
	});

	test("the disk with Docker's images is not forgotten", async () => {
		const f = await fixture();
		await f.setUp("disk1", "Archive");
		await f.mock.call("docker.store.stop", {});
		await f.mock.call("docker.store.copy", { place: "disk1" });
		await f.mock.call("docker.store.switch", { place: "disk1" });
		await f.mock.call("docker.store.start", {});
		for (const more of [[], ["--yes"]]) {
			expect(await f.run("disks", "forget", "disk1", ...more)).toBe(1);
			expect(f.err.join()).toMatch(/Docker's images/);
		}
	});
});
