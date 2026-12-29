import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DiskNode, ICLOUD_ITEM_ID, type MountName } from "@neo/shared";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { addFolderBackup, connectICloud } from "../../test/backup-items.js";
import {
	DEFAULT_DOCKER_BACKUP,
	writeDockerBackup,
} from "../backups/docker/settings.js";
import { ItemStore } from "../backups/items/store.js";
import { BackupStore } from "../backups/store.js";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import {
	backupSchedule,
	backupStack,
	boxMachine,
	imageProject,
	nasMount,
	setting,
	stack,
	stackMount,
	vmBackup,
} from "../db/schema.js";
import { DiskStore } from "../disk/store.js";
import { writeLayout } from "./layout.js";
import {
	machinePaths,
	pathRefs,
	usedFolders,
	type WhereDeps,
} from "./where.js";

let base: string;
let db: Db;
let present: Set<string>;

beforeEach(() => {
	base = realpathSync(mkdtempSync(join(tmpdir(), "neo-where-")));
	db = openDb(":memory:");
	runMigrations(db);
	present = new Set();
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const SHARES = ["nas", "private"];

function deps(over: Partial<WhereDeps> = {}): WhereDeps {
	return {
		db,
		storage: {
			list: async () => SHARES.map((name) => ({ spec: { name } })) as never,
			pathOf: (name: MountName, rel = "") => {
				if (!SHARES.includes(name)) throw new Error(`no share ${name}`);
				return rel === "" ? `/mnt/neo/${name}` : `/mnt/neo/${name}/${rel}`;
			},
		},
		env: {
			stacksRoot: join(base, "stacks"),
			stacksState: join(base, "state"),
			loginHome: "/home/user",
			exists: (path) => present.has(path),
			hostname: () => "neo-host",
		},
		...over,
	};
}

const setSetting = (key: string, value: unknown) =>
	db.insert(setting).values({ key, value, updatedAt: 1 }).run();

const SEED_TIME = 1_000;
function seedStack(name: string, id: string, compose?: string, env?: string) {
	db.insert(stack)
		.values({
			id,
			name,
			sourceKind: "inline",
			source: { kind: "inline" },
			tags: [],
			autoDeploy: { mode: "manual", pollMinutes: 5 },
			restartPolicy: "compose",
			hooks: {},
			limits: {},
			createdAt: SEED_TIME,
			updatedAt: SEED_TIME,
		})
		.run();
	const dir = join(base, "stacks", name);
	mkdirSync(dir, { recursive: true });
	if (compose !== undefined) writeFileSync(join(dir, "compose.yaml"), compose);
	if (env !== undefined) writeFileSync(join(dir, ".env"), env);
}

/** One row of everything that names a path. */
async function seedAll() {
	db.insert(nasMount)
		.values({
			name: "nas",
			spec: { name: "nas" },
			purposes: [],
			createdAt: 1,
			updatedAt: 1,
		})
		.run();
	setSetting("backups.docker", {
		...DEFAULT_DOCKER_BACKUP,
		enabled: true,
		target: { mount: "nas", folder: "neo-backups/docker" },
		initialised: true,
	});
	setSetting("backup.defaults", {
		target: { mount: "nas", folder: "neo-backups/vms" },
	});
	setSetting("nas", { mount: "nas", folder: "isos", includeSubfolders: false });
	setSetting("notes.storage", { share: "nas" });
	setSetting("memory.raw", {
		at: { location: "nas", share: "nas", folder: "box1/memory" },
		leftover: { location: "disk" },
	});
	setSetting("apps.root", { path: "/srv/apps-root" });
	setSetting("apps.offload", { share: "nas", days: 7 });
	setSetting("backups.takeout", {
		settings: {
			source: { share: null, folder: "unzipped" },
			archive: { share: "private", folder: "photos/takeout" },
		},
	});
	db.insert(backupSchedule)
		.values({
			machineUuid: "uuid-1",
			enabled: true,
			schedule: {},
			retention: {},
			target: { mount: "nas", folder: "neo-backups/vms" },
			updatedAt: 1,
		})
		.run();
	db.insert(vmBackup)
		.values({
			id: "a1",
			machineUuid: "uuid-1",
			machineName: "web",
			mount: "nas",
			path: "neo-backups/vms/web-12345678/20261201-040000",
			kind: "scheduled",
			state: "succeeded",
			startedAt: 1,
			format: "folder",
		})
		.run();
	connectICloud(db, {
		legacy: { share: "private" as MountName, folder: "iCloud Drive" },
	});
	await addFolderBackup(db, "Folders", ["/home/user/Documents"]);
	seedStack(
		"web",
		"aaaaaaaaaaaa",
		"volumes:\n  - /mnt/neo/nas/media:/m\n  - /srv/data/x:/d\n  - /home/user/Pictures:/p\n",
		"DIR=/mnt/neo/private/files\n",
	);
	db.insert(stackMount)
		.values({
			stackId: "aaaaaaaaaaaa",
			service: "app",
			target: "/data",
			kind: "nas",
			source: "/mnt/neo/nas/web-data",
			readOnly: false,
		})
		.run();
	db.insert(imageProject)
		.values({
			id: "p1",
			name: "site",
			buildArgs: {},
			createdAt: 1,
			updatedAt: 1,
			folder: "/srv/apps/site",
			offloadShare: "nas",
		})
		.run();
}

const find = (
	refs: Awaited<ReturnType<typeof pathRefs>>,
	key: string,
	field?: string,
) =>
	refs.filter(
		(r) => r.key === key && (field === undefined || r.field === field),
	);

describe("pathRefs", () => {
	test("an iCloud account with a folder for Drive and one for Photos has a reference for each", async () => {
		connectICloud(db, {
			drive: { place: "home", share: null, folder: "iCloud Drive" },
			photos: {
				place: "share",
				share: "private" as MountName,
				folder: "Pictures/iCloud",
			},
		});
		const refs = await pathRefs(deps());
		expect(
			find(refs, `backup_item:${ICLOUD_ITEM_ID}`, "config.drive")[0]?.value,
		).toBe("/home/user/iCloud Drive");
		expect(
			find(refs, `backup_item:${ICLOUD_ITEM_ID}`, "config.photos")[0]?.value,
		).toBe("/mnt/neo/private/Pictures/iCloud");
		expect(
			find(refs, `backup_item:${ICLOUD_ITEM_ID}`, "config.destination"),
		).toEqual([]);
	});

	test("one reference for each source that holds a path", async () => {
		await seedAll();
		const refs = await pathRefs(
			deps({
				machines: {
					list: async () => [
						{ name: "vm1", disks: ["/var/lib/libvirt/images/vm1.qcow2"] },
					],
				},
			}),
		);
		const at = (key: string, field?: string) =>
			find(refs, key, field)[0]?.value;
		expect(at("backups.docker")).toBe("/mnt/neo/nas/neo-backups/docker");
		expect(at("backup.defaults")).toBe("/mnt/neo/nas/neo-backups/vms");
		expect(at("nas")).toBe("/mnt/neo/nas/isos");
		expect(at("notes.storage")).toBe("/mnt/neo/nas/neo-notes");
		expect(at("memory.raw", "at")).toBe("/mnt/neo/nas/box1/memory");
		expect(at("apps.root")).toBe("/srv/apps-root");
		expect(at("apps.offload")).toBe("/mnt/neo/nas/neo-apps");
		expect(at("backups.takeout", "settings.source")).toBe(
			"/srv/takeout/unzipped",
		);
		expect(at("backups.takeout", "settings.archive")).toBe(
			"/mnt/neo/private/photos/takeout",
		);
		expect(at("nas_mount:nas")).toBe("/mnt/neo/nas");
		expect(at("backup_schedule:uuid-1")).toBe("/mnt/neo/nas/neo-backups/vms");
		expect(at("vm_backup:web")).toBe("/mnt/neo/nas/neo-backups/vms");
		expect(at(`backup_item:${ICLOUD_ITEM_ID}`)).toBe(
			"/mnt/neo/private/iCloud Drive",
		);
		expect(refs.find((r) => r.field === "config.paths.0")?.value).toBe(
			"/home/user/Documents",
		);
		expect(at("image_project:site", "folder")).toBe("/srv/apps/site");
		expect(at("image_project:site", "offload_share")).toBe(
			"/mnt/neo/nas/neo-apps",
		);
		expect(refs.find((r) => r.where === "stack_mount")?.value).toBe(
			"/mnt/neo/nas/web-data",
		);
		const compose = refs
			.filter((r) => r.where === "compose")
			.map((r) => r.value);
		expect(compose.sort()).toEqual(
			["/home/user/Pictures", "/mnt/neo/nas/media", "/srv/data/x"].sort(),
		);
		expect(refs.find((r) => r.where === "env")?.value).toBe(
			"/mnt/neo/private/files",
		);
		expect(refs.find((r) => r.where === "libvirt")).toMatchObject({
			key: "vm1",
			value: "/var/lib/libvirt/images/vm1.qcow2",
		});
		expect(refs.some((r) => r.unreadable)).toBe(false);
	});

	test("a Takeout in the home folder or on a share is listed where it really is, a legacy row at /srv/takeout", async () => {
		const at = async (settings: unknown, over?: Partial<WhereDeps>) => {
			db.delete(setting).run();
			setSetting("backups.takeout", { settings });
			const refs = await pathRefs(deps(over));
			return (field: string) => find(refs, "backups.takeout", field)[0];
		};
		const home = await at({
			source: { place: "home", share: null, folder: "Downloads/Takeout" },
			archive: { place: "home", share: null, folder: "Pictures/Google Photos" },
		});
		expect(home("settings.source")?.value).toBe("/home/user/Downloads/Takeout");
		expect(home("settings.archive")?.value).toBe(
			"/home/user/Pictures/Google Photos",
		);
		const share = await at({
			source: { place: "home", share: null, folder: "Downloads/Takeout" },
			archive: { place: "share", share: "private", folder: "Pictures/Google" },
		});
		expect(share("settings.archive")?.value).toBe(
			"/mnt/neo/private/Pictures/Google",
		);
		const legacy = await at({
			source: { share: null, folder: "unzipped" },
			archive: { share: "private", folder: "photos/takeout" },
		});
		expect(legacy("settings.source")?.value).toBe("/srv/takeout/unzipped");
		expect(legacy("settings.archive")?.value).toBe(
			"/mnt/neo/private/photos/takeout",
		);
		// a home folder whose path is not known is a reference that cannot be read, never a made-up /srv/takeout path
		const unknown = await at(
			{
				source: { place: "home", share: null, folder: "Downloads/Takeout" },
				archive: { share: "private", folder: "photos/takeout" },
			},
			{ env: { ...deps().env, loginHome: null } },
		);
		expect(unknown("settings.source")).toMatchObject({
			unreadable: true,
			value: "",
		});
	});

	test("a corrupt setting row gives an unreadable reference, not a gap", async () => {
		setSetting("backups.docker", { target: { mount: "BAD NAME", folder: 3 } });
		setSetting("notes.storage", "not an object");
		const refs = await pathRefs(deps());
		expect(
			refs
				.filter((r) => r.unreadable)
				.map((r) => r.key)
				.sort(),
		).toEqual(["backups.docker", "notes.storage"]);
		expect(refs.every((r) => r.value === "")).toBe(true);
	});

	test("a share that is not configured any more is unreadable too", async () => {
		setSetting("notes.storage", { share: "gone" });
		const refs = await pathRefs(deps());
		expect(refs).toHaveLength(1);
		expect(refs[0]).toMatchObject({ key: "notes.storage", unreadable: true });
	});

	test("a path inside a word of a .env value is no folder: no fragment of a secret reaches the list", async () => {
		seedStack(
			"leaky",
			"eeeeeeeeeeee",
			undefined,
			[
				"API_TOKEN=s3cr3t/srv/leaked-fragment",
				"PASS=ab/home/user/leaked-two",
				"KEY=zz/mnt/neo/nas/leaked-three",
				"DIR=/srv/data/plain",
				'QUOTED="/mnt/neo/nas/quoted"',
				"DEFAULTED=$" + "{X:-/home/user/defaulted}",
				"",
			].join("\n"),
		);
		const refs = await pathRefs(deps());
		const env = refs
			.filter((r) => r.where === "env" && r.key === "leaky")
			.map((r) => r.value);
		expect(env.sort()).toEqual(
			["/home/user/defaulted", "/mnt/neo/nas/quoted", "/srv/data/plain"].sort(),
		);
		expect(JSON.stringify(refs)).not.toMatch(/leaked|s3cr3t/);
	});

	test("a path is listed only as the whole value, never a piece of a longer one", async () => {
		seedStack(
			"whole",
			"ffffffffffff",
			[
				"services:",
				"  app:",
				"    environment:",
				"      - PASS=abc=/srv/leaked-c1",
				'      - "TOKEN=a b /home/leaked-c2"',
				"      - K=x,/mnt/neo/leaked-c3",
				"      - OK=/srv/data/c-env",
				"    volumes:",
				"      - /srv/data/c-bind:/data:ro",
				'      - "/mnt/neo/nas/c-quoted:/q"',
				"      - /srv/leaked-c4,/srv/leaked-c5:/z",
				"x-secret: abc=/srv/leaked-c6",
				"x-other: pass /home/leaked-c7",
				"",
			].join("\n"),
			[
				"PASS=abc=/srv/leaked-e1",
				'TOKEN="a b /home/leaked-e2"',
				"K=x,/mnt/neo/leaked-e3",
				"SP=pass /srv/leaked-e4",
				"DIR=/srv/data/x",
				'DIRQ="/srv/data/y"',
				"",
			].join("\n"),
		);
		const refs = await pathRefs(deps());
		const of = (where: string) =>
			refs
				.filter((r) => r.where === where && r.key === "whole")
				.map((r) => r.value)
				.sort();
		expect(of("env")).toEqual(["/srv/data/x", "/srv/data/y"]);
		expect(of("compose")).toEqual(
			["/mnt/neo/nas/c-quoted", "/srv/data/c-bind", "/srv/data/c-env"].sort(),
		);
		expect(JSON.stringify(refs)).not.toMatch(/leaked/);
	});

	test("the default of a compose variable is listed in a bind, short and long, with or without a suffix", async () => {
		const d = (name: string, value: string) =>
			["$", "{", name, value, "}"].join("");
		seedStack(
			"defaults",
			"aaaaaaaaaa11",
			[
				"services:",
				"  app:",
				"    volumes:",
				`      - ${d("DATA", ":-/srv/dflt1")}:/data`,
				`      - ${d("DATA", ":-/srv/dflt2")}/media:/media`,
				`      - "${d("DATA", ":-/srv/dflt3")}/media:/media:ro"`,
				`      - ${d("DATA", "-/srv/dflt4")}:/d`,
				"      - type: bind",
				`        source: ${d("DATA", ":-/srv/dflt5")}`,
				"        target: /x",
				`      - ${d("DATA", ":-/srv/dflt6")}/sub`,
				"  other:",
				`    volumes: ["${d("DATA", ":-/srv/dflt7")}:/f"]`,
				"  last:",
				"    volumes:",
				// never a piece of a longer value
				`      - abc${d("DATA", ":-/srv/leaked-1")}:/y`,
				`      - ${d("DATA", ":-x")}/srv/leaked-2:/z`,
				`      - ${d("DATA", ":-ab c /srv/leaked-3")}:/w`,
				// a nested default is not read
				`      - ${d("A", `:-${d("B", ":-/srv/leaked-4")}`)}:/n`,
				"",
			].join("\n"),
			[
				`PASS=${d("X", ":-ab c /srv/leaked-5")}`,
				`DIR=${d("X", ":-/srv/dflt8")}/sub`,
				"",
			].join("\n"),
		);
		const refs = await pathRefs(deps());
		const of = (where: string) =>
			refs
				.filter((r) => r.where === where && r.key === "defaults")
				.map((r) => r.value)
				.sort();
		expect(of("compose")).toEqual(
			[
				"/srv/dflt1",
				"/srv/dflt2/media",
				"/srv/dflt3/media",
				"/srv/dflt4",
				"/srv/dflt5",
				"/srv/dflt6/sub",
				"/srv/dflt7",
			].sort(),
		);
		expect(of("env")).toEqual(["/srv/dflt8/sub"]);
		expect(JSON.stringify(refs)).not.toMatch(/leaked/);
	});

	test("an escaped or doubled quote does not end a quoted value early", async () => {
		seedStack(
			"quotes",
			"bbbbbbbbbb22",
			[
				"services:",
				"  app:",
				"    environment:",
				`      - "A=/srv/leaked-a\\"secret"`,
				`      - 'B=/srv/leaked-b''secret'`,
				"      - C=/srv/quoted-c",
				"    volumes:",
				`      - "/srv/leaked-d\\"secret:/d"`,
				`      - "/srv/quoted-e:/e"  # note`,
				`x-one: "/srv/leaked-f\\"secret"`,
				`x-two: '/srv/leaked-g''secret'`,
				`x-three: "/srv/leaked-h"secret`,
				`x-four: "/srv/quoted-i"`,
				"",
			].join("\n"),
			[
				`KEY="/srv/leaked-1\\"secret"`,
				`KEY2='/srv/leaked-2''secret'`,
				`KEY3="/srv/leaked-3"secret`,
				`KEY4="/srv/quoted-4" # c`,
				`KEY5='/srv/quoted-5'`,
				"",
			].join("\n"),
		);
		const refs = await pathRefs(deps());
		const of = (where: string) =>
			refs
				.filter((r) => r.where === where && r.key === "quotes")
				.map((r) => r.value)
				.sort();
		expect(of("env")).toEqual(["/srv/quoted-4", "/srv/quoted-5"]);
		expect(of("compose")).toEqual(
			["/srv/quoted-c", "/srv/quoted-e", "/srv/quoted-i"].sort(),
		);
		expect(JSON.stringify(refs)).not.toMatch(/leaked/);
	});

	test("an unreadable compose file is reported, a missing one is not", async () => {
		seedStack("none", "bbbbbbbbbbbb");
		seedStack("dir", "cccccccccccc");
		mkdirSync(join(base, "stacks", "dir", "compose.yaml"));
		const refs = await pathRefs(deps());
		expect(refs.filter((r) => r.unreadable)).toEqual([
			expect.objectContaining({ where: "compose", key: "dir" }),
		]);
	});

	// A read through such a link holds the whole server when the share behind it went silent: it is looked at first.
	test("a compose file that leads into a folder to be left alone is not opened", async () => {
		const away = join(base, "home", "away");
		mkdirSync(away, { recursive: true });
		writeFileSync(join(away, "compose.yaml"), "x: /srv/data/behind\n");
		seedStack("web", "aaaaaaaaaaaa");
		symlinkSync(
			join(away, "compose.yaml"),
			join(base, "stacks", "web", "compose.yaml"),
		);
		const env = { ...deps().env, loginHome: join(base, "home") };
		const read = await pathRefs(deps({ env }));
		expect(read.map((r) => r.value)).toContain("/srv/data/behind");
		const left = await pathRefs(deps({ env, avoid: [realpathSync(away)] }));
		expect(left.map((r) => r.value)).not.toContain("/srv/data/behind");
		expect(left.filter((r) => r.unreadable)).toEqual([
			expect.objectContaining({ where: "compose", field: "compose.yaml" }),
		]);
	});

	test("a machine list that fails is one unreadable reference", async () => {
		const refs = await pathRefs(
			deps({
				machines: {
					list: async () => {
						throw new Error("libvirt is down");
					},
				},
			}),
		);
		expect(refs).toEqual([
			expect.objectContaining({ where: "libvirt", unreadable: true }),
		]);
	});

	test("no rows, no references", async () => {
		expect(await pathRefs(deps())).toEqual([]);
	});
});

describe("usedFolders", () => {
	const FIXED = [
		"/opt/neo",
		"/var/lib/neo",
		"/etc/neo",
		"/var/lib/neo-update",
		"/var/lib/libvirt",
		"/var/lib/neonotesnas",
		"/var/lib/neomemorynas",
		"/media/neo",
	];

	test("the fixed system folders are always there, flagged, with a purpose", async () => {
		const folders = await usedFolders(deps());
		for (const path of [...FIXED, join(base, "stacks")]) {
			const f = folders.find((x) => x.path === path);
			expect(f, path).toBeDefined();
			expect(f?.fixed).toBe(true);
			expect(f?.purpose.length).toBeGreaterThan(5);
		}
		expect(folders.find((f) => f.path === "/var/lib/neo")?.kind).toBe("neod");
		expect(folders.find((f) => f.path === join(base, "stacks"))?.kind).toBe(
			"apps",
		);
	});

	test("the legacy /srv folders are listed only when they are there", async () => {
		let folders = await usedFolders(deps());
		expect(folders.some((f) => f.path === "/srv/data")).toBe(false);
		present.add("/srv/icloud");
		folders = await usedFolders(deps());
		const legacy = folders.filter(
			(f) => !f.fixed && f.path.startsWith("/srv/"),
		);
		expect(legacy.map((f) => f.path)).toEqual(["/srv/icloud"]);
		expect(legacy[0]?.kind).toBe("yours");
		expect(legacy[0]?.purpose).toMatch(/moved/);
	});

	test("the home folder is yours", async () => {
		const folders = await usedFolders(deps());
		expect(folders.find((f) => f.path === "/home/user")).toMatchObject({
			kind: "yours",
			fixed: false,
		});
		const none = await usedFolders(
			deps({ env: { ...deps().env, loginHome: null } }),
		);
		expect(none.some((f) => f.path === "/home/user")).toBe(false);
	});

	test("referenced share folders get their users, and the kind of the use", async () => {
		await seedAll();
		const folders = await usedFolders(deps());
		const vms = folders.find((f) => f.path === "/mnt/neo/nas/neo-backups/vms");
		expect(vms?.kind).toBe("neod");
		expect(vms?.users.map((u) => u.type)).toContain("backup");
		expect(vms?.backedUp).toBe("no");
		const icloud = folders.find(
			(f) => f.path === "/mnt/neo/private/iCloud Drive",
		);
		expect(icloud?.kind).toBe("yours");
		expect(icloud?.users[0]?.type).toBe("icloud");
		const media = folders.find((f) => f.path === "/mnt/neo/nas/media");
		expect(media?.users[0]).toMatchObject({ type: "stack", name: "web" });
		expect(media?.kind).toBe("apps");
		// a share's own mount point is not a folder somebody uses
		expect(folders.some((f) => f.path === "/mnt/neo/nas")).toBe(false);
	});

	test("a folder a host-folders item lists is in a backup", async () => {
		await seedAll();
		const folders = await usedFolders(deps());
		expect(
			folders.find((f) => f.path === "/home/user/Documents"),
		).toMatchObject({
			backedUp: "yes",
			// it stays the owner's
			kind: "yours",
			purpose: "A folder a backup copies",
		});
	});

	test("disks of machines join the fixed libvirt folder as users", async () => {
		const folders = await usedFolders(
			deps({
				machines: {
					list: async () => [
						{ name: "vm1", disks: ["/var/lib/libvirt/images/vm1.qcow2"] },
					],
				},
			}),
		);
		const libvirt = folders.find((f) => f.path === "/var/lib/libvirt");
		expect(libvirt?.users).toEqual([
			expect.objectContaining({ type: "machine", name: "vm1" }),
		]);
		expect(
			folders.some((f) => f.path.startsWith("/var/lib/libvirt/images")),
		).toBe(false);
	});

	test("the roles of the layout list the box folder and the Home share", async () => {
		writeLayout(
			db,
			{
				v: 1,
				neoShare: "nas",
				homeShare: "private",
				labels: {},
				boxFolders: { local: "neo-host" },
			},
			SHARES,
			1,
		);
		const folders = await usedFolders(deps());
		expect(folders.find((f) => f.path === "/mnt/neo/nas/neo-host")?.kind).toBe(
			"neod",
		);
		expect(folders.find((f) => f.path === "/mnt/neo/private")?.kind).toBe(
			"yours",
		);
	});

	test("below the neo share, <box>/docker is apps and the rest neod; below the Home share, yours", async () => {
		writeLayout(
			db,
			{
				v: 1,
				neoShare: "nas",
				homeShare: "private",
				labels: {},
				boxFolders: { local: "neo-host" },
			},
			SHARES,
			1,
		);
		seedStack(
			"wiki",
			"dddddddddddd",
			"x: /mnt/neo/nas/neo-host/docker/wiki\ny: /mnt/neo/private/Pictures\nz: /mnt/neo/nas/neo-host/misc\n",
		);
		const folders = await usedFolders(deps());
		const kind = (p: string) => folders.find((f) => f.path === p)?.kind;
		expect(kind("/mnt/neo/nas/neo-host/docker/wiki")).toBe("apps");
		expect(kind("/mnt/neo/private/Pictures")).toBe("yours");
		expect(kind("/mnt/neo/nas/neo-host/misc")).toBe("neod");
	});

	test("sizes and their date come from the last scan; a folder not in a scan has none", async () => {
		await seedAll();
		const store = new DiskStore(db, () => 5_000);
		const tree: DiskNode = {
			name: "/mnt/neo/nas",
			disk: 900,
			size: 900,
			dir: true,
			children: [
				{
					name: "neo-backups",
					disk: 600,
					size: 600,
					dir: true,
					children: [{ name: "vms", disk: 500, size: 500, dir: true }],
				},
				{ name: "media", disk: 300, size: 300, dir: true },
			],
		};
		const id = store.begin("local", "/mnt/neo/nas", "nas");
		await store.finish(id, {
			root: tree.name,
			fsType: "nfs4",
			device: "nas:/vol",
			total: { disk: 900, size: 900 },
			files: 1,
			dirs: 3,
			unreadable: 0,
			skipped: [],
			complete: true,
			tree,
		});
		const folders = await usedFolders(deps({ disk: store }));
		const get = (p: string) => folders.find((f) => f.path === p);
		expect(get("/mnt/neo/nas/neo-backups/vms")).toMatchObject({
			sizeBytes: 500,
			sizeAt: 5_000,
		});
		expect(get("/mnt/neo/nas/media")).toMatchObject({ sizeBytes: 300 });
		expect(get("/mnt/neo/private/iCloud Drive")).toMatchObject({
			sizeBytes: null,
			sizeAt: null,
		});
		expect(get("/var/lib/neo")).toMatchObject({
			sizeBytes: null,
			sizeAt: null,
		});
	});

	describe("whether the backup holds a folder", () => {
		const held = async (path: string) =>
			(await usedFolders(deps())).find((f) => f.path === path)?.backedUp;
		const neod = (enabled: boolean) =>
			new ItemStore(db).update("neo", { enabled }, 1);
		/** A repository, as the Docker backups set it up; `on` is their schedule. */
		const repository = (on = false) =>
			writeDockerBackup(
				db,
				{
					...DEFAULT_DOCKER_BACKUP,
					enabled: on,
					schedule: { ...DEFAULT_DOCKER_BACKUP.schedule, enabled: on },
					target: { mount: "nas", folder: "docker" },
					initialised: true,
				},
				1,
			);
		const deployed = (name: string, id: string) => {
			seedStack(name, id);
			db.update(stack).set({ deployedRev: 1 }).where(eq(stack.id, id)).run();
		};

		test("without a repository nothing but a machine is", async () => {
			deployed("web", "aaaaaaaaaaaa");
			new ItemStore(db).setOverlay("aaaaaaaaaaaa", "web", { enabled: true }, 1);
			await addFolderBackup(db, "Folders", ["/home/user/Documents"]);
			expect(await held("/home/user/Documents")).toBe("no");
			expect(await held("/var/lib/neo")).toBe("no");
			expect(await held(join(base, "stacks"))).toBe("no");
		});

		test("the backup of neod holds all project folders and a part of its own", async () => {
			repository();
			expect(await held(join(base, "stacks"))).toBe("yes");
			expect(await held("/var/lib/neo")).toBe("partly");
			expect(await held("/etc/neo")).toBe("partly");
			expect(await held("/opt/neo")).toBe("no");
			neod(false);
			expect(await held(join(base, "stacks"))).toBe("no");
			expect(await held("/var/lib/neo")).toBe("no");
		});

		test("the backups of stacks hold their project folders only", async () => {
			repository(true);
			neod(false);
			const stacks = join(base, "stacks");
			// a stack that never ran is in no backup
			seedStack("draft", "bbbbbbbbbbbb");
			expect(await held(stacks)).toBe("no");
			deployed("web", "aaaaaaaaaaaa");
			expect(await held(stacks)).toBe("partly");
			db.insert(backupStack)
				.values({
					stackId: "aaaaaaaaaaaa",
					config: {
						stack: "web",
						volumes: [],
						projectDir: false,
						stopDuringBackup: false,
					},
					updatedAt: 1,
				})
				.run();
			expect(await held(stacks)).toBe("no");
			db.delete(backupStack).run();
			new ItemStore(db).setOverlay(
				"aaaaaaaaaaaa",
				"web",
				{ enabled: false },
				1,
			);
			expect(await held(stacks)).toBe("no");
		});

		test("the backups of machines hold a part of the libvirt folder", async () => {
			const backups = new BackupStore(db);
			const save = (enabled: boolean) =>
				backups.saveSchedule(
					"uuid-1",
					{
						enabled,
						at: "03:00",
						days: [],
						target: { mount: "nas", folder: "vms" },
						encryptFirmware: false,
						excludeDisks: [],
					} as Parameters<BackupStore["saveSchedule"]>[1],
					DEFAULT_DOCKER_BACKUP.retention,
					1,
				);
			expect(await held("/var/lib/libvirt")).toBe("no");
			save(true);
			expect(await held("/var/lib/libvirt")).toBe("partly");
			// a machine of the second computer has its disks there
			db.insert(boxMachine)
				.values({
					boxId: "box-2",
					machines: JSON.stringify([{ id: "uuid-1", name: "web" }]),
					seenAt: 1,
				})
				.run();
			expect(await held("/var/lib/libvirt")).toBe("no");
			db.delete(boxMachine).run();
			save(false);
			expect(await held("/var/lib/libvirt")).toBe("no");
		});

		// A row of a schedule outlives its machine.
		test("the schedule of a machine that was deleted holds nothing of the libvirt folder", async () => {
			new BackupStore(db).saveSchedule(
				"uuid-gone",
				{
					enabled: true,
					at: "03:00",
					days: [],
					target: { mount: "nas", folder: "vms" },
					encryptFirmware: false,
					excludeDisks: [],
				} as Parameters<BackupStore["saveSchedule"]>[1],
				DEFAULT_DOCKER_BACKUP.retention,
				1,
			);
			const libvirt = async (uuid: string) =>
				(
					await usedFolders(
						deps({
							machines: { list: async () => [{ uuid, name: "a", disks: [] }] },
						}),
					)
				).find((f) => f.path === "/var/lib/libvirt")?.backedUp;
			expect(await libvirt("uuid-gone")).toBe("partly");
			expect(await libvirt("uuid-other")).toBe("no");
		});

		test("a stack made from a folder elsewhere holds nothing of the stacks folder", async () => {
			repository(true);
			neod(false);
			deployed("web", "aaaaaaaaaaaa");
			db.update(stack)
				.set({
					sourceKind: "directory",
					source: {
						kind: "directory",
						path: "/srv/elsewhere/web",
						composeFile: "compose.yaml",
					},
				})
				.run();
			expect(await held(join(base, "stacks"))).toBe("no");
		});

		/** An app and a machine on folders that the folder backup leaves out by their names. */
		const leftOut = async () => {
			neod(false);
			await addFolderBackup(db, "Home", ["/home/user"], ["appdata", "vms"]);
			seedStack("web", "aaaaaaaaaaaa", "volumes:\n  - /home/user/appdata:/d\n");
			db.update(stack).set({ deployedRev: 1 }).run();
			const read = async () => {
				const folders = await usedFolders(
					deps({
						machines: {
							list: async () => [
								{
									uuid: "uuid-vm1",
									name: "vm1",
									disks: ["/home/user/vms/a.qcow2"],
								},
							],
						},
					}),
				);
				return ["/home/user/appdata", "/home/user/vms"].map(
					(path) => folders.find((f) => f.path === path)?.backedUp,
				);
			};
			return read;
		};

		// The backup of the app or the machine may hold what the folder backup leaves out.
		test("a folder left out by its name is not said to be in no backup while the backup of its app or machine runs", async () => {
			repository(true);
			const read = await leftOut();
			new BackupStore(db).saveSchedule(
				"uuid-vm1",
				{
					enabled: true,
					at: "03:00",
					days: [],
					target: { mount: "nas", folder: "vms" },
					encryptFirmware: false,
					excludeDisks: [],
				} as Parameters<BackupStore["saveSchedule"]>[1],
				DEFAULT_DOCKER_BACKUP.retention,
				1,
			);
			expect(await read()).toEqual(["unknown", "unknown"]);
		});

		test("it is said to be in no backup when the app and the machine have none that runs", async () => {
			repository(false);
			const read = await leftOut();
			expect(await read()).toEqual(["no", "no"]);
		});

		// The backup of the app on the folder around it copies all below, also what another app uses there.
		test("a folder inside one that an app with a backup uses is not said to be in no backup", async () => {
			neod(false);
			await addFolderBackup(db, "Data", ["/srv/data"], ["appdata"]);
			seedStack("web", "aaaaaaaaaaaa", "volumes:\n  - /srv/data/appdata:/d\n");
			db.update(stack).set({ deployedRev: 1 }).run();
			seedStack(
				"off",
				"bbbbbbbbbbbb",
				"volumes:\n  - /srv/data/appdata/sub:/d\n",
			);
			repository(true);
			expect(await held("/srv/data/appdata/sub")).toBe("unknown");
			repository(false);
			expect(await held("/srv/data/appdata/sub")).toBe("no");
		});

		test("a folder backup that leaves something out holds a part", async () => {
			repository();
			connectICloud(db, {
				drive: { place: "home", share: null, folder: "iCloud Drive" },
				photos: { place: "home", share: null, folder: "iCloud Photos" },
			});
			await addFolderBackup(db, "Home", ["/home/user"], ["iCloud Photos"]);
			expect(await held("/home/user")).toBe("partly");
			// left out by its name, with all below it
			expect(await held("/home/user/iCloud Photos")).toBe("no");
			// a pattern may meet anything below
			expect(await held("/home/user/iCloud Drive")).toBe("partly");
			// a second backup without excludes holds it all
			await addFolderBackup(db, "Drive", ["/home/user/iCloud Drive"]);
			expect(await held("/home/user/iCloud Drive")).toBe("yes");
			expect(await held("/home/user")).toBe("partly");
		});

		test("a folder backup never holds the folders it may not read", async () => {
			repository();
			neod(false);
			await addFolderBackup(db, "System", ["/etc", "/var/lib"]);
			// each has a place in it that is left out
			expect(await held("/etc")).toBe("partly");
			expect(await held("/var/lib")).toBe("partly");
			for (const path of [
				"/etc/neo",
				"/var/lib/neo",
				"/var/lib/libvirt",
				// a mount, and a backup stays on one file system
				"/var/lib/neonotesnas",
			])
				expect([path, await held(path)]).toEqual([path, "no"]);
			expect(await held("/var/lib/neo-update")).toBe("yes");
		});

		test("a backup of a folder below holds a part, one that is off holds nothing", async () => {
			repository();
			const id = await addFolderBackup(db, "Folders", ["/home/user/Documents"]);
			expect(await held("/home/user")).toBe("partly");
			expect(await held("/home/user/Documents")).toBe("yes");
			new ItemStore(db).update(id, { enabled: false }, 1);
			expect(await held("/home/user")).toBe("unknown");
			expect(await held("/home/user/Documents")).toBe("no");
		});
	});

	test("a folder only a backup copies is yours in the home folder and the Home share, else neod's", async () => {
		await addFolderBackup(db, "Folders", [
			"/home/user/Documents",
			"/etc",
			"/var/lib",
		]);
		const kinds = Object.fromEntries(
			(await usedFolders(deps())).map((f) => [f.path, f.kind]),
		);
		expect(kinds).toMatchObject({
			"/home/user/Documents": "yours",
			"/etc": "neod",
			"/var/lib": "neod",
		});
	});
});

test("the paths of a machine's definition: disks and what lies behind them, CD images, shared folders", async () => {
	const disk = { pool: null, volume: null, path: "", backing: [] as string[] };
	const cdrom = { image: null, path: null };
	const pools = async () => [
		{ name: "neo-vms", path: "/var/lib/libvirt/images/neo-vms" },
		{ name: "neo-nas", path: "/mnt/neo/media/iso" },
	];
	expect(
		await machinePaths(
			{
				disks: [
					{
						...disk,
						path: "/srv/vms/web.qcow2",
						backing: ["/srv/base/a.qcow2"],
					},
					{ ...disk, pool: "neo-vms", volume: "data.qcow2" },
				] as never,
				cdroms: [
					{ ...cdrom, path: "/home/user/os.iso" },
					{ ...cdrom, image: { pool: "neo-nas", volume: "nas.iso" } },
				] as never,
				filesystems: [
					{ source: "/mnt/neo/media/shared", target: "s", readonly: false },
				],
			},
			pools,
		),
	).toEqual({
		disks: [
			"/srv/vms/web.qcow2",
			"/srv/base/a.qcow2",
			"/var/lib/libvirt/images/neo-vms/data.qcow2",
		],
		paths: [
			"/home/user/os.iso",
			"/mnt/neo/media/iso/nas.iso",
			"/mnt/neo/media/shared",
		],
	});
	// a volume of a pool nobody knows cannot be placed: the answer is said to be short
	expect(
		await machinePaths(
			{
				disks: [{ ...disk, volume: "x.qcow2" }] as never,
				cdroms: [],
				filesystems: [],
			},
			pools,
		),
	).toMatchObject({ disks: [], unread: true });
});
