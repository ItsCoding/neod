import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createMockHelperHandle,
	createMockVm,
	type MockHelper,
} from "@neo/host";
import { IsoImage, NAS_UNSET, type NasSetting, NeoError } from "@neo/shared";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
} from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { setting as setting_ } from "../db/schema.js";
import { StorageService } from "../storage/service.js";
import { listIsos } from "./library.js";
import {
	MAX_SUBFOLDERS,
	NasService,
	subfolderPool,
	validateNasPath,
} from "./nas.js";

let root = "";
let outside = "";
let roots: string[] = [];

beforeAll(() => {
	// realpath: the temp dir itself may sit behind a symlink (macOS /var -> /private/var)
	const base = realpathSync(mkdtempSync(join(tmpdir(), "neo-nas-test-")));
	root = join(base, "mnt");
	outside = join(base, "outside");
	mkdirSync(join(root, "share", "isos"), { recursive: true });
	mkdirSync(join(root, "share", "empty"));
	mkdirSync(join(root, ".hidden"));
	mkdirSync(outside);
	writeFileSync(join(outside, "secret.iso"), "x");
	writeFileSync(join(root, "share", "debian.iso"), "12345");
	writeFileSync(join(root, "share", "notes.txt"), "no");
	writeFileSync(join(root, "share", "a b.iso"), "no");
	symlinkSync(outside, join(root, "share", "escape"));
	symlinkSync(join(root, "share", "isos"), join(root, "share", "inside"));
	symlinkSync(outside, join(root, "link-to-outside"));
	roots = [root];
});
afterAll(() => {
	rmSync(join(root, ".."), { recursive: true, force: true });
});

const opts = () => ({ roots, forbidden: [] as string[] });

describe("validateNasPath", () => {
	test("a directory under a root is allowed and returned as it is", async () => {
		await expect(validateNasPath(join(root, "share"), opts())).resolves.toBe(
			join(root, "share"),
		);
		await expect(
			validateNasPath(join(root, "share", "isos"), opts()),
		).resolves.toBe(join(root, "share", "isos"));
	});

	test("a symlink to /etc, to anywhere, is refused", async () => {
		await expect(
			validateNasPath(join(root, "link-to-outside"), opts()),
		).rejects.toMatchObject({ code: "INVALID" });
		// a symlink inside the tree that stays inside is a symlink all the same
		await expect(
			validateNasPath(join(root, "share", "inside"), opts()),
		).rejects.toMatchObject({ code: "INVALID" });
		await expect(
			validateNasPath(join(root, "share", "escape"), opts()),
		).rejects.toMatchObject({ code: "INVALID" });
	});

	test("a path that goes through a symlink directory is refused", async () => {
		await expect(
			validateNasPath(join(root, "link-to-outside", ".."), opts()),
		).rejects.toMatchObject({ code: "INVALID" });
		await expect(
			validateNasPath(join(root, "link-to-outside"), opts()),
		).rejects.toMatchObject({ code: "INVALID" });
	});

	test.each([
		"/mnt/nas/../../etc",
		"/mnt/nas/./x",
		"/mnt//nas",
		"/mnt/nas/",
		"mnt/nas",
		"",
		"/mnt/na\ns",
		"/mnt/na\0s",
	])("the path %j is refused as not normalised", async (path) => {
		await expect(validateNasPath(path, opts())).rejects.toMatchObject({
			code: "INVALID",
		});
	});

	test("the default roots are /mnt, /media and /srv; /etc, /var/lib/neo and /var/lib/libvirt are outside", async () => {
		for (const path of [
			"/etc",
			"/etc/ssh",
			"/var/lib/neo/x",
			"/var/lib/neo",
			"/var/lib/libvirt/images",
			"/root",
			"/mnt", // the root itself is not a share
			"/mntx/y",
			"/",
		])
			await expect(validateNasPath(path)).rejects.toMatchObject({
				code: "INVALID",
			});
	});

	test("a forbidden directory below a root is refused even when it is a root", async () => {
		await expect(
			validateNasPath(join(root, "share", "isos"), {
				roots,
				forbidden: [join(root, "share")],
			}),
		).rejects.toMatchObject({ code: "INVALID" });
	});

	test("a file, a missing path and an XML-significant name are refused", async () => {
		await expect(
			validateNasPath(join(root, "share", "debian.iso"), opts()),
		).rejects.toMatchObject({ code: "INVALID" });
		await expect(
			validateNasPath(join(root, "share", "missing"), opts()),
		).rejects.toMatchObject({ code: "INVALID" });
		await expect(
			validateNasPath(join(root, "share", "<x>"), opts()),
		).rejects.toMatchObject({ code: "INVALID" });
	});
});

describe("NasService", () => {
	let base = "";
	let mountRoot = "";
	let clock = 1_000_000;
	let helper: MockHelper;
	let errors: string[] = [];

	beforeEach(() => {
		base = realpathSync(mkdtempSync(join(tmpdir(), "neo-nas-svc-")));
		mountRoot = join(base, "mnt");
		mkdirSync(mountRoot);
		clock = 1_000_000;
		errors = [];
		helper = createMockHelperHandle({ now: () => clock, mountRoot });
	});
	afterEach(() => rmSync(base, { recursive: true, force: true }));

	const dir = (...parts: string[]) => join(mountRoot, "nas", ...parts);
	const file = (...parts: string[]) => writeFileSync(dir(...parts), "iso");

	async function rig(
		machines: { name: string }[] = [{ name: "win11-desktop" }],
	) {
		const db = openDb(":memory:");
		runMigrations(db);
		const vm = createMockVm();
		const storage = new StorageService({
			db,
			helper,
			clock: () => clock,
			mountRoot,
			fileDeadlineMs: 300,
			statusMaxAgeMs: 0,
			onError: (what) => errors.push(what),
		});
		await storage.add(
			{
				name: "nas",
				server: "nas.lan",
				export: "/volume1/neo",
				version: "3",
				readOnly: false,
			},
			["iso"],
		);
		mkdirSync(dir("isos", "linux"), { recursive: true });
		mkdirSync(dir("isos", "tools"));
		mkdirSync(dir("isos", ".hidden"));
		file("isos", "top.iso");
		file("isos", "linux", "debian.iso");
		file("isos", "tools", "memtest.iso");
		file("isos", ".hidden", "secret.iso");
		const nas = new NasService({
			db,
			driver: vm,
			clock: () => clock,
			machines: () => machines,
			storage,
			onError: (what) => errors.push(what),
		});
		return { nas, vm, storage, db };
	}

	const nasImages = async (
		vm: Parameters<typeof listIsos>[0],
		opts?: Parameters<typeof listIsos>[2],
	) => (await listIsos(vm, [], opts)).filter((i) => i.pool !== "neo-iso");

	const poolNames = async (vm: { pools(): Promise<{ name: string }[]> }) =>
		(await vm.pools())
			.map((p) => p.name)
			.filter((n) => n.startsWith("neo-nas"));
	const setting = (over: Partial<NasSetting> = {}): NasSetting => ({
		mount: "nas",
		folder: "isos",
		includeSubfolders: false,
		...over,
	});

	test("starts unset; set defines the pool over the folder on the share and get returns the setting", async () => {
		const { nas, vm } = await rig();
		expect(await nas.get()).toEqual(NAS_UNSET);
		expect(await nas.set(setting())).toEqual(setting());
		expect(await nas.get()).toEqual(setting());
		const pools = await vm.pools();
		expect(pools.find((p) => p.name === "neo-nas")?.path).toBe(dir("isos"));
		expect((await nasImages(vm)).map((i) => i.name)).toEqual(["top.iso"]);
	});

	test("subfolders become pools with stable names, and their images carry the folder", async () => {
		const { nas, vm } = await rig();
		await nas.set(setting({ includeSubfolders: true }));
		const names = await poolNames(vm);
		expect(names).toEqual([
			"neo-nas",
			subfolderPool("isos/linux"),
			subfolderPool("isos/tools"),
		]);
		expect(subfolderPool("isos/linux")).toMatch(/^neo-nas-[0-9a-f]{8}$/);
		expect(subfolderPool("isos/linux")).toBe(subfolderPool("isos/linux"));
		const images = await nasImages(vm);
		expect(
			images.map((i) => [i.name, i.pool === "neo-nas" ? null : i.folder]),
		).toEqual([
			["debian.iso", "linux"],
			["memtest.iso", "tools"],
			["top.iso", null],
		]);
		expect(images.find((i) => i.name === "debian.iso")?.pool).toBe(
			subfolderPool("isos/linux"),
		);
	});

	test("the listing matches the wire schema", async () => {
		const { nas, vm } = await rig();
		await nas.set(setting({ includeSubfolders: true }));
		const options = await nas.listOptions();
		const listed = await listIsos(vm, [{ name: "win11-desktop" }], options);
		expect(IsoImage.array().safeParse(listed).error).toBeUndefined();
		const cached = await listIsos(vm, [], {
			nasUnavailable: true,
			nasCache: (await nas.listOptions()).nasCache,
		});
		expect(IsoImage.array().safeParse(cached).error).toBeUndefined();
	});

	test("the same name in two folders is two images", async () => {
		const { nas, vm } = await rig();
		file("isos", "debian.iso");
		await nas.set(setting({ includeSubfolders: true }));
		const same = (await nasImages(vm)).filter((i) => i.name === "debian.iso");
		expect(same.map((i) => i.folder ?? "").sort()).toEqual(["", "linux"]);
		expect(new Set(same.map((i) => i.pool)).size).toBe(2);
	});

	test("hidden folders are skipped", async () => {
		const { nas, vm } = await rig();
		await nas.set(setting({ includeSubfolders: true }));
		expect(await poolNames(vm)).not.toContain(subfolderPool("isos/.hidden"));
		expect((await nasImages(vm)).some((i) => i.name === "secret.iso")).toBe(
			false,
		);
	});

	test("a symlinked subfolder is skipped, and a symlinked ISO folder is refused", async () => {
		const { nas, vm } = await rig();
		const outside = join(base, "outside");
		mkdirSync(outside);
		writeFileSync(join(outside, "evil.iso"), "x");
		symlinkSync(outside, dir("isos", "escape"));
		await nas.set(setting({ includeSubfolders: true }));
		expect(await poolNames(vm)).not.toContain(subfolderPool("isos/escape"));
		expect((await nasImages(vm)).some((i) => i.name === "evil.iso")).toBe(
			false,
		);
		symlinkSync(dir("isos"), dir("viaLink"));
		await expect(nas.set(setting({ folder: "viaLink" }))).rejects.toMatchObject(
			{ code: "INVALID" },
		);
		expect((await nas.get()).folder).toBe("isos");
	});

	test("33 subfolders: the first 32 by name", async () => {
		const { nas, vm } = await rig();
		for (let i = 0; i < 33; i++)
			mkdirSync(dir("many", `d${String(i).padStart(2, "0")}`), {
				recursive: true,
			});
		await nas.set(setting({ folder: "many", includeSubfolders: true }));
		const names = await poolNames(vm);
		expect(names).toHaveLength(1 + MAX_SUBFOLDERS);
		expect(names).toContain(subfolderPool("many/d31"));
		expect(names).not.toContain(subfolderPool("many/d32"));
	});

	test("only direct subfolders: depth 1", async () => {
		const { nas, vm } = await rig();
		mkdirSync(dir("isos", "linux", "deep"));
		await nas.set(setting({ includeSubfolders: true }));
		expect(await poolNames(vm)).not.toContain(subfolderPool("isos/linux/deep"));
	});

	test("the share itself can be the folder", async () => {
		const { nas, vm } = await rig();
		await nas.set(setting({ folder: "", includeSubfolders: true }));
		const pools = await vm.pools();
		expect(pools.find((p) => p.name === "neo-nas")?.path).toBe(dir());
		expect(await poolNames(vm)).toContain(subfolderPool("isos"));
	});

	test("changing the folder removes the old pools and keeps the files", async () => {
		const { nas, vm } = await rig();
		await nas.set(setting({ includeSubfolders: true }));
		await nas.set(setting({ folder: "isos/linux" }));
		expect(await poolNames(vm)).toEqual(["neo-nas"]);
		expect((await vm.pools()).find((p) => p.name === "neo-nas")?.path).toBe(
			dir("isos", "linux"),
		);
		expect(existsSync(dir("isos", "top.iso"))).toBe(true);
		expect(existsSync(dir("isos", "tools", "memtest.iso"))).toBe(true);
		await nas.set(NAS_UNSET);
		expect(await poolNames(vm)).toEqual([]);
		expect(existsSync(dir("isos", "linux", "debian.iso"))).toBe(true);
	});

	test("turning subfolders off removes their pools only", async () => {
		const { nas, vm } = await rig();
		await nas.set(setting({ includeSubfolders: true }));
		await nas.set(setting());
		expect(await poolNames(vm)).toEqual(["neo-nas"]);
	});

	test("an invalid setting changes nothing", async () => {
		const { nas, vm } = await rig();
		await nas.set(setting());
		for (const bad of [
			setting({ mount: "ghost" }),
			setting({ folder: "missing" }),
			setting({ folder: "top.iso" }),
		])
			await expect(nas.set(bad)).rejects.toBeInstanceOf(NeoError);
		await expect(nas.set({ ...setting(), folder: "../x" })).rejects.toThrow();
		expect(await nas.get()).toEqual(setting());
		expect(await poolNames(vm)).toEqual(["neo-nas"]);
	});

	test("an image in a machine's CD drive blocks changes that remove its pool", async () => {
		const { nas, vm } = await rig();
		await nas.set(setting({ includeSubfolders: true }));
		await vm.setCdrom("win11-desktop", "sda", {
			pool: subfolderPool("isos/linux"),
			volume: "debian.iso",
		});
		await expect(nas.set(NAS_UNSET)).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("win11-desktop"),
		});
		await expect(nas.set(setting())).rejects.toMatchObject({
			code: "CONFLICT",
		});
		// the pool of the image stays, so the switch of an unused one is fine
		await expect(
			nas.set(setting({ includeSubfolders: true })),
		).resolves.toBeTruthy();
		await vm.setCdrom("win11-desktop", "sda", null);
		await expect(nas.set(NAS_UNSET)).resolves.toEqual(NAS_UNSET);
	});

	test("the share is kept mounted while it is the ISO folder", async () => {
		const { nas, storage } = await rig();
		nas.start();
		try {
			await nas.set(setting());
			await expect(storage.unmount("nas")).rejects.toMatchObject({
				code: "CONFLICT",
				message: expect.stringContaining("ISO folder"),
			});
			await expect(storage.remove("nas")).rejects.toMatchObject({
				code: "CONFLICT",
			});
			await nas.set(NAS_UNSET);
			await expect(storage.unmount("nas")).resolves.toBeTruthy();
		} finally {
			nas.stop();
		}
	});

	test("a share that is gone from the host makes the images unavailable, and no change is possible", async () => {
		const { nas, vm, storage } = await rig();
		await nas.set(setting());
		expect(await nas.unavailable()).toBe(false);
		// A good listing fills the cache that stands in for the files while the share is silent.
		const good = await nasImages(vm, await nas.listOptions());
		expect(good.map((i) => i.name)).toEqual(["top.iso"]);
		expect(good.some((i) => i.unavailable)).toBe(false);
		await storage.checkHealth();
		helper.setMountState("nas", "stalled");
		await storage.checkHealth();
		expect(await nas.unavailable()).toBe(true);
		// The pools are not asked at all: a driver that fails on any NAS call still lists.
		const asked: string[] = [];
		const silent = {
			...vm,
			volumes: (pool: Parameters<typeof vm.volumes>[0]) => {
				asked.push(pool);
				return vm.volumes(pool);
			},
			pools: () => {
				asked.push("pools");
				return vm.pools();
			},
			get: vm.get,
		};
		const images = await nasImages(silent, await nas.listOptions());
		expect(asked).toEqual(["neo-iso"]);
		expect(images.map((i) => i.name)).toEqual(["top.iso"]);
		expect(images.every((i) => i.unavailable === true)).toBe(true);
		await expect(nas.assertImageAvailable("neo-nas")).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		await expect(nas.assertImageAvailable("neo-iso")).resolves.toBeUndefined();
		await expect(
			nas.set(setting({ includeSubfolders: true })),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		// the pools stay as they were
		expect(await poolNames(vm)).toEqual(["neo-nas"]);
		// the ISO folder can still be unset
		await expect(nas.set(NAS_UNSET)).resolves.toEqual(NAS_UNSET);
	});

	test("sub directories that libvirt lists as volumes are not images", async () => {
		const info = (name: string) => ({
			name,
			path: `/mnt/neo/nas/isos/${name}`,
			format: "raw",
			capacityBytes: 5,
			allocationBytes: 5,
			mtime: 1,
		});
		const driver = {
			pools: async () => [
				{
					name: "neo-nas",
					path: "/mnt/neo/nas/isos",
					active: true,
					capacityBytes: 1,
					allocationBytes: 1,
					availableBytes: 1,
				},
			],
			volumes: async (pool: string) =>
				pool === "neo-nas" ? [info("linux"), info("a.iso"), info("b.img")] : [],
			get: async () => null,
		};
		const found = await listIsos(driver, []);
		expect(found.map((i) => i.name)).toEqual(["a.iso", "b.img"]);
	});

	test("a pool read that hangs shows the cached files, marked unavailable, instead of hanging the listing", async () => {
		const { nas, vm } = await rig();
		await nas.set(setting());
		await nasImages(vm, await nas.listOptions());
		const hung = {
			pools: () => vm.pools(),
			get: (name: string) => vm.get(name),
			volumes: (pool: Parameters<typeof vm.volumes>[0]) =>
				pool === "neo-iso" ? vm.volumes(pool) : new Promise<never>(() => {}),
		};
		const started = Date.now();
		const images = await nasImages(hung, {
			...(await nas.listOptions()),
			nasReadMs: 50,
		});
		expect(Date.now() - started).toBeLessThan(2000);
		expect(images.map((i) => i.name)).toEqual(["top.iso"]);
		expect(images.every((i) => i.unavailable === true)).toBe(true);
	});

	test("refresh follows the folders on the share: new subfolders get pools, gone ones lose theirs", async () => {
		const { nas, vm } = await rig();
		await nas.set(setting({ includeSubfolders: true }));
		mkdirSync(dir("isos", "new"));
		rmSync(dir("isos", "tools"), { recursive: true });
		await nas.refresh();
		expect(await poolNames(vm)).toEqual([
			"neo-nas",
			subfolderPool("isos/linux"),
			subfolderPool("isos/new"),
		]);
	});

	test("a refresh while the share does not answer changes nothing", async () => {
		const { nas, vm } = await rig();
		await nas.set(setting({ includeSubfolders: true }));
		helper.setMountState("nas", "stalled");
		await nas.refresh();
		expect(await poolNames(vm)).toHaveLength(3);
	});

	test("a setting of the old shape reads as unset, and the stray pool goes at the next refresh", async () => {
		const { nas, vm, db } = await rig();
		db.insert(setting_)
			.values({ key: "nas", value: { path: dir("isos") }, updatedAt: 1 })
			.run();
		await vm.setNasPools([{ pool: "neo-nas", path: dir("isos") }]);
		expect(await nas.get()).toEqual(NAS_UNSET);
		await nas.refresh();
		expect(await poolNames(vm)).toEqual([]);
		expect(existsSync(dir("isos", "top.iso"))).toBe(true);
	});

	test("folder() is the confined folder for exports, null while unset", async () => {
		const { nas } = await rig();
		expect(await nas.folder()).toBeNull();
		await nas.set(setting());
		expect(await nas.folder()).toBe(dir("isos"));
	});

	test("browse and shares go through the storage service", async () => {
		const { nas } = await rig();
		expect((await nas.shares()).map((m) => m.spec.name)).toEqual(["nas"]);
		expect((await nas.browse("nas", "isos")).map((e) => e.name)).toEqual([
			"linux",
			"tools",
			"top.iso",
		]);
		await expect(nas.browse("nas", "isos/../..")).rejects.toThrow();
	});
});
