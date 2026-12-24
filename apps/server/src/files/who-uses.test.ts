import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	createMockHelperHandle,
	createMockVm,
	parseDomainXml,
	parseInspectContainers,
} from "@neo/host";
import {
	DEFAULT_BACKUP_DEFAULTS,
	DEFAULT_DROP_SETTINGS,
	type MountPurpose,
} from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { addFolderBackup, connectICloud } from "../../test/backup-items.js";
import { createAppsSettings } from "../apps/settings.js";
import {
	DEFAULT_DOCKER_BACKUP,
	writeDockerBackup,
} from "../backups/docker/settings.js";
import { BackupStore } from "../backups/store.js";
import { TakeoutStore } from "../backups/takeout/store.js";
import { finished, makeRig } from "../backups/test-rig.js";
import type { Db } from "../db/open.js";
import {
	type ImageHarness,
	imageHarness,
} from "../docker/image-projects/test-support.js";
import { folderVolumes } from "../docker/volume-places.js";
import { VolumeService } from "../docker/volumes.js";
import { NasService } from "../iso/nas.js";
import { chooseNotesShare } from "../notes/storage.js";
import { writeDropSettings } from "../settings/drop.js";
import { boxHarness, boxInput } from "../stacks/box-test-support.js";
import { StackMounts } from "../stacks/mounts.js";
import { nfsVolumeSpec } from "../stacks/nas.js";
import { inlineInput, opId, shownBy, waitFor } from "../stacks/test-support.js";
import { StorageService } from "../storage/service.js";
import { machinePaths, type WhereDeps } from "../storage/where.js";
import { createLocalExecutor } from "./executor.js";
import { placeInfo } from "./place-info.js";
import { FilesService } from "./service.js";

// One test for each kind of user a folder can have: it is set up by the code that does so in the app, and then the question
// before a change is asked about its folder. A row written by hand can have a shape the app never writes.

const cleanup: (() => unknown)[] = [];
let h: ImageHarness;
let storage: StorageService;
let home: string;

/** The root helper of each database, which knows what is mounted. */
const helpers = new WeakMap<Db, ReturnType<typeof createMockHelperHandle>>();

/** A storage service of `db`; its shares are in /mnt/neo as on a real server, or in `mountRoot` where a test needs their folders. */
function storageOf(db: Db, base: string, mountRoot?: string) {
	const mounted = join(base, "mnt");
	mkdirSync(mounted, { recursive: true });
	const helper =
		helpers.get(db) ??
		createMockHelperHandle({ now: () => 1, mountRoot: mounted });
	helpers.set(db, helper);
	const service = new StorageService({
		db,
		helper,
		clock: () => 1,
		...(mountRoot ? { mountRoot } : {}),
		statusMaxAgeMs: 0,
	});
	cleanup.push(() => service.stop());
	return service;
}

/** Shares added the way the panel adds them. */
async function shares(
	db: Db,
	base: string,
	names: Record<string, MountPurpose[]>,
) {
	const service = storageOf(db, base);
	for (const [name, purposes] of Object.entries(names))
		await service.add(
			{
				name: name as never,
				server: "192.168.1.10",
				export: `/volume1/${name}`,
				version: "3",
				readOnly: false,
			},
			purposes,
		);
	return service;
}

beforeEach(async () => {
	h = imageHarness();
	cleanup.push(() => h.close());
	home = join(h.dirs.base, "home/user");
	mkdirSync(home, { recursive: true });
	storage = await shares(h.db, h.dirs.base, {
		nas: ["docker", "iso", "backups"],
		media: ["docker"],
	});
});
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

type More = Partial<Pick<WhereDeps, "machines" | "containers" | "volumes">> & {
	db?: Db;
	storage?: StorageService;
	projects?: string;
};

function ask(path: string, more: More = {}) {
	const service = new FilesService({
		user: "user",
		maxUploadBytes: 1024,
		executor: createLocalExecutor({ user: "user" }),
	});
	service.homePath = async () => home;
	return placeInfo([path], {
		service,
		areas: { apps: [], neoShare: null },
		where: async () => ({
			db: more.db ?? h.db,
			storage: more.storage ?? storage,
			env: {
				stacksRoot: more.projects ?? h.dirs.projects,
				stacksState: h.dirs.state,
				loginHome: home,
				hostname: () => "neo-host",
			},
			machines: more.machines,
			containers: more.containers,
			volumes: more.volumes,
		}),
	});
}

/** The whole answer, as `type name`, with nothing left unchecked. */
async function users(path: string, more?: More) {
	const answer = await ask(path, more);
	expect(answer.unchecked).toBe(false);
	return answer.users.map(
		(u) =>
			`${u.type} ${u.name}${u.copied ? " (copies it)" : ""}${u.second ? " (second)" : ""}`,
	);
}

const binds = (...sources: string[]) =>
	`services:\n  web:\n    image: busybox:1.36\n    volumes:\n${sources.map((s, i) => `      - ${s}:/d${i}\n`).join("")}`;

describe("backups", () => {
	test("iCloud: a folder for Drive and one for Photos", async () => {
		connectICloud(h.db, {
			drive: { place: "home", share: null, folder: "iCloud Drive" },
			photos: {
				place: "share",
				share: "media" as never,
				folder: "Pictures/iCloud",
			},
		});
		expect(await users(join(home, "iCloud Drive"))).toEqual(["icloud iCloud"]);
		expect(await users("/mnt/neo/media/Pictures")).toEqual(["icloud iCloud"]);
	});

	test("iCloud: the one folder of an older account", async () => {
		connectICloud(h.db, {
			legacy: { share: "media" as never, folder: "iCloud" },
		});
		expect(await users("/mnt/neo/media/iCloud")).toEqual(["icloud iCloud"]);
	});

	test("a folder backup, but not for a folder that another of its folders covers", async () => {
		// not below the home of the test: on Linux that is in /tmp, which a backup refuses
		const docs = "/srv/documents";
		await addFolderBackup(h.db, "My files", [docs, join(docs, "Letters")]);
		expect(await users(docs)).toEqual(["backup My files (copies it)"]);
		expect(await users(join(docs, "Letters"))).toEqual([]);
	});

	test("Google Takeout: the folder it comes from and the copy", async () => {
		new TakeoutStore(h.db, () => 1).patch({
			settings: {
				source: { place: "home", share: null, folder: "Downloads/Takeout" },
				archive: {
					place: "share",
					share: "media" as never,
					folder: "Pictures/Google Photos",
				},
				archiveId: null,
				immich: null,
			},
		});
		expect(await users(join(home, "Downloads"))).toEqual([
			"takeout Google Takeout",
		]);
		expect(await users("/mnt/neo/media/Pictures")).toEqual([
			"takeout Google Takeout",
		]);
	});

	test("the target of the Docker backups", async () => {
		writeDockerBackup(
			h.db,
			{
				...DEFAULT_DOCKER_BACKUP,
				target: { mount: "nas" as never, folder: "neo-host/backups/docker" },
			},
			1,
		);
		expect(await users("/mnt/neo/nas/neo-host")).toEqual([
			"backup Docker backups",
		]);
	});

	test("the target of the machines' backups: the defaults, a machine's own schedule, one that follows", async () => {
		const store = new BackupStore(h.db);
		const target = (folder: string) => ({ mount: "nas" as never, folder });
		store.setDefaults(
			{ ...DEFAULT_BACKUP_DEFAULTS, target: target("defaults") },
			1,
		);
		const uuid = "11111111-2222-4333-8444-555555555555";
		store.saveSchedule(
			uuid,
			{
				enabled: true,
				at: "03:30",
				days: [],
				target: target("own"),
				encryptFirmware: false,
				excludeDisks: [],
			},
			DEFAULT_BACKUP_DEFAULTS.retention,
			1,
		);
		store.setFollows(uuid, "web", true, 1);
		expect(await users("/mnt/neo/nas/defaults")).toEqual([
			"backup VM backup defaults",
		]);
		expect(await users("/mnt/neo/nas/own")).toEqual(["backup VM backups"]);
	});

	test.each([
		["as folders", false, "kept/vms"],
		["in the repository", true, "neo-backups/repo"],
	])("a kept backup of a machine, %s", async (_how, restic, folder) => {
		const rig = await makeRig({ restic });
		cleanup.push(() => rig.dispose());
		const name = rig.machines.list()[0]?.name as never;
		const { jobId } = await rig.backups.run({
			name,
			target: { mount: "nas" as never, folder: "kept/vms" },
		});
		expect((await finished(rig.jobs, jobId)).state).toBe("succeeded");
		expect(
			await users(`/mnt/neo/nas/${folder}`, {
				db: rig.db,
				storage: rig.storage,
			}),
		).toContain(`backup Backups of ${name}`);
	});
});

describe("folders neod keeps", () => {
	test("Notes, the installation images, neo Drop and ~/.neo", async () => {
		await chooseNotesShare({ db: h.db, nas: storage }, "media", 1);
		const mounted = join(h.dirs.base, "mnt");
		mkdirSync(join(mounted, "nas/isos"), { recursive: true });
		const iso = storageOf(h.db, h.dirs.base, mounted);
		await iso.list();
		await new NasService({
			db: h.db,
			driver: createMockVm(),
			clock: () => 1,
			machines: () => [],
			storage: iso,
		}).set({ mount: "nas" as never, folder: "isos", includeSubfolders: false });
		writeDropSettings(
			h.db,
			{
				...DEFAULT_DROP_SETTINGS,
				target: { kind: "nas", share: "nas" as never, subdir: "drop" },
			},
			1,
		);
		expect(await users("/mnt/neo/media/neo-notes")).toEqual(["notes Notes"]);
		expect(await users("/mnt/neo/nas/isos")).toEqual(["iso ISO folder"]);
		expect(await users("/mnt/neo/nas/drop")).toEqual(["drop neo Drop"]);
		expect(await users(join(home, ".neo"))).toEqual(["neod neod"]);
	});

	test("apps and image projects: the folder of new apps, a project in the usual place, an app elsewhere, the archives", async () => {
		const root = join(h.dirs.projects, "apps");
		await createAppsSettings({
			db: h.db,
			clock: () => 1,
			stacksRoot: h.dirs.projects,
			mountRoot: join(h.dirs.base, "mnt"),
			shares: async () => ["nas"],
			isStackFolder: () => false,
			probe: async () => {},
		}).set({ root, offload: { share: "nas", days: 7 } });
		await h.images.create("site");
		await h.images.create("shop", {
			template: "static",
			folder: join(root, "shop"),
		});
		expect(await users(join(h.dirs.projects, ".images/site"))).toEqual([
			"apps site",
		]);
		expect(await users(join(root, "shop"))).toEqual([
			"apps App builder",
			"apps shop",
		]);
		expect(await users("/mnt/neo/nas/neo-apps")).toEqual(["apps App builder"]);
	});
});

describe("stacks", () => {
	const FILMS = "/mnt/neo/media/Films";

	test("made in the panel: its folder, its binds, a variable, a folder added in neod", async () => {
		await h.service.create(
			inlineInput("web", {
				compose: binds(FILMS, "$DATA/books"),
				env: [{ key: "DATA", value: "/srv/library", kind: "plain" }],
			}),
		);
		await new StackMounts({
			db: h.db,
			store: h.service.store,
			docker: h.host.docker,
			storage,
			volumes: async () => [],
			composeView: async () => ({ services: ["web"], mounts: [] }),
			composeText: (row: never) => h.service.composeText(row),
			overrideText: () => null,
			projectsRoot: h.dirs.projects,
		} as never).add({
			name: "web",
			service: "web",
			kind: "bind",
			source: "/srv/added",
			target: "/added",
			readOnly: false,
		} as never);
		for (const path of [
			join(h.dirs.projects, "web"),
			FILMS,
			"/srv/library/books",
			"/srv/added",
		])
			expect(new Set(await users(path)), path).toEqual(new Set(["stack web"]));
	});

	test("a compose file of two documents: the binds of both", async () => {
		const more = "/mnt/neo/media/more films";
		const dir = join(h.dirs.base, "both");
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "compose.yaml"),
			`${binds(FILMS)}---\n${binds(more)}`,
		);
		await h.service.create(
			inlineInput("both", {
				source: { kind: "directory", path: dir, composeFile: "compose.yaml" },
			}),
		);
		expect(await users(FILMS)).toEqual(["stack both"]);
		expect(await users(more)).toEqual(["stack both"]);
		expect(await users(join(home, "Documents"))).toEqual([]);
	});

	/** A stack made from a folder; returns the folder. */
	async function adopt(compose: string) {
		const path = join(h.dirs.base, "adopted");
		mkdirSync(path);
		writeFileSync(join(path, "compose.yaml"), compose);
		await h.service.create(
			inlineInput("old", {
				source: { kind: "directory", path, composeFile: "compose.yaml" },
			}),
		);
		return path;
	}

	test("a compose file larger than one neod deploys is still read, up to 1 MiB", async () => {
		const path = await adopt(binds(FILMS));
		const filled = (size: number) =>
			writeFileSync(
				join(path, "compose.yaml"),
				`${binds(FILMS)}${`# ${"x".repeat(97)}\n`.repeat(size / 100)}`,
			);
		filled(700_000);
		expect(await users(FILMS)).toEqual(["stack old"]);
		filled(1_100_000);
		expect((await ask(FILMS)).unchecked).toBe(true);
	});

	test("a .env that is a link into the home folder counts only when the compose file needs it", async () => {
		writeFileSync(join(home, "stack.env"), "DIR=/mnt/neo/media/Films\n");
		const path = await adopt(
			binds(FILMS).replace(
				"    volumes",
				"    command: echo $$$$HOME\n    volumes",
			),
		);
		symlinkSync(join(home, "stack.env"), join(path, ".env"));
		expect(await users(FILMS)).toEqual(["stack old"]);
		writeFileSync(join(path, "compose.yaml"), binds("$DIR"));
		expect((await ask(FILMS)).unchecked).toBe(true);
	});

	test("a folder that was adopted", async () => {
		const path = join(h.dirs.base, "adopted");
		mkdirSync(path);
		writeFileSync(join(path, "docker-compose.yml"), binds(FILMS));
		await h.service.create(
			inlineInput("old", {
				source: { kind: "directory", path, composeFile: "docker-compose.yml" },
			}),
		);
		expect(await users(FILMS)).toEqual(["stack old"]);
		expect(await users(path)).toEqual(["stack old"]);
	});

	test("from git, with the compose file in a folder of the repository", async () => {
		await h.service.create(
			inlineInput("site", {
				source: {
					kind: "git",
					url: "https://example.com/site.git",
					branch: "main",
					composePath: "deploy/compose.yaml",
					auth: "none",
					allowLan: false,
				} as never,
			}),
		);
		// the checkout, which the first deploy makes
		const row = h.service.store.byName("site");
		if (!row) throw new Error("no stack");
		const { composeFile, projectDir } = h.service.layoutOf(row);
		mkdirSync(join(composeFile, ".."), { recursive: true });
		writeFileSync(composeFile, binds(FILMS, "../data"));
		expect(await users(FILMS)).toEqual(["stack site"]);
		expect(await users(join(projectDir, "data"))).toContain("stack site");
	});

	test("of the second computer: what it uses of a share, though this server has no folder of it", async () => {
		const two = await boxHarness();
		cleanup.push(() => two.close());
		const own = await shares(two.h.db, two.h.dirs.base, { media: ["docker"] });
		await two.h.service.create(
			boxInput("far", {
				compose: binds(FILMS, "/srv/far"),
			}),
		);
		const more = {
			db: two.h.db,
			storage: own,
			projects: two.h.dirs.projects,
		};
		expect(await users(FILMS, more)).toEqual(["stack far (second)"]);
		expect(await users("/srv/far", more)).toEqual([]);
	});

	test("an adopted folder on a share that is disconnected may bind anything: neod says it could not check", async () => {
		const path = join(h.dirs.base, "mnt/media/compose");
		mkdirSync(path, { recursive: true });
		writeFileSync(join(path, "compose.yaml"), binds("/srv/library"));
		await h.service.create(
			inlineInput("old", {
				source: { kind: "directory", path, composeFile: "compose.yaml" },
			}),
		);
		const more = {
			storage: storageOf(h.db, h.dirs.base, join(h.dirs.base, "mnt")),
		};
		expect(await users("/srv/library", more)).toEqual(["stack old"]);
		rmSync(path, { recursive: true });
		expect((await ask("/srv/library", more)).unchecked).toBe(true);
	});
});

test("a container, from what `docker inspect` prints", async () => {
	const inspect = (name: string, project?: string) => ({
		Id: name.padEnd(64, "0"),
		Name: `/${name}`,
		Config: {
			Image: "example:1",
			Labels: project ? { "com.docker.compose.project": project } : {},
		},
		State: { Status: "exited", Running: false, ExitCode: 0 },
		Mounts: [
			{ Type: "bind", Source: "/srv/films", Destination: "/films", RW: true },
			{
				Type: "volume",
				Name: "cache",
				Source: "/var/lib/docker/volumes/cache/_data",
				Destination: "/cache",
				RW: true,
			},
		],
	});
	await h.service.create(inlineInput("web"));
	const list = async () =>
		parseInspectContainers(
			JSON.stringify([inspect("plex"), inspect("web-web-1", "web")]),
		).map((c) => ({ ...c, box: "local" }));
	expect(await users("/srv/films", { containers: { list } })).toEqual([
		"stack web",
		"container plex",
	]);
});

test("a machine, from its definition in libvirt: its disk, a volume of a pool, a shared folder", async () => {
	const vm = createMockVm();
	const [found] = await vm.list();
	const name = found?.name as never;
	const list = async () => [
		{
			name,
			...(await machinePaths(
				parseDomainXml(
					(
						await vm.dumpXml(name)
					).replace(
						"</devices>",
						"<filesystem type='mount'><source dir='/srv/guest'/><target dir='g'/></filesystem></devices>",
					),
				),
				() => vm.pools(),
			)),
		},
	];
	const more = { machines: { list } };
	expect(await users("/srv/guest", more)).toEqual([`machine ${name}`]);
	const disks = (await list())[0]?.disks ?? [];
	expect(disks.length).toBeGreaterThan(0);
	for (const disk of disks)
		expect(await users(join(disk, ".."), more)).toContain(`machine ${name}`);
});

// A named volume with a folder behind it: Docker says of a container's mount only the volume's `_data`. The volume is made
// by the code that makes it in the app (or by Compose from the stack's file), the containers are the driver's own.
describe("a folder behind a volume", () => {
	const FILMS = "/mnt/neo/media/Films";
	const volumes = () =>
		new VolumeService({
			docker: h.host.docker,
			clock: () => 1,
			nfsVolume: (name, nfs) => nfsVolumeSpec(name, nfs, storage),
		});
	const nasVolume = (name = "films") =>
		volumes().create({
			name,
			driver: "nfs",
			nfs: { mount: "media", subdir: "Films" },
		});
	const running = () => ({
		containers: {
			list: async () =>
				(await h.host.docker.containers({ all: true })).map((c) => ({
					...c,
					box: "local",
				})),
		},
		volumes: folderVolumes(h.host.docker, () =>
			storage.known().map(({ spec }) => spec),
		),
	});
	const compose = (volume: string, top: string) =>
		`services:\n  web:\n    image: busybox:1.36\n    volumes:\n      - ${volume}:/films\nvolumes:\n  ${volume}:\n${top}`;
	const run = async (name: string, action: "up" | "down") => {
		const { jobId } = await h.service.action({ name, action, opId: opId() });
		await h.jobs.ended(jobId);
		await waitFor(
			() => !h.service.busyByName().has(name),
			"the stack to be idle",
		);
	};
	const stackWith = async (name: string, text: string) => {
		await h.service.create(inlineInput(name, { compose: text }));
		const { jobId } = await h.service.deploy({
			name,
			opId: opId(),
			acknowledge: ["volume_mount", "unreviewed_option"],
			shown: await shownBy(h.service, name),
		});
		await h.jobs.ended(jobId);
		await waitFor(
			() => !h.service.busyByName().has(name),
			"the stack to be idle",
		);
		expect(h.jobs.get(jobId)?.state).toBe("succeeded");
	};

	test("a NAS volume of a stack: the stack is named for the folder, one above it and one below", async () => {
		await nasVolume();
		await stackWith("cinema", compose("films", "    external: true\n"));
		for (const path of ["/mnt/neo/media", FILMS, `${FILMS}/old`])
			expect(await users(path, running()), path).toEqual(["stack cinema"]);
		expect(await users("/mnt/neo/media/Series", running())).toEqual([]);
	});

	test("a stopped stack has no container and is still named for its own volume", async () => {
		await stackWith(
			"shelf",
			compose(
				"books",
				'    driver_opts:\n      type: nfs\n      o: "addr=192.168.1.10"\n      device: ":/volume1/media/Books"\n    labels:\n      dev.neo.nas: media\n',
			),
		);
		await run("shelf", "down");
		expect(
			await h.host.docker.containers({ all: true, project: "shelf" }),
		).toEqual([]);
		expect(await users("/mnt/neo/media/Books", running())).toEqual([
			"stack shelf",
		]);
	});

	test("a single container", async () => {
		await nasVolume();
		const answer = await users(FILMS, {
			...running(),
			containers: {
				list: async () =>
					parseInspectContainers(
						JSON.stringify([
							{
								Id: "c".repeat(64),
								Name: "/kodi",
								Config: { Image: "kodi:21", Labels: {} },
								State: { Status: "running", Running: true },
								// what `docker inspect` says of a named volume, a NAS one too
								Mounts: [
									{
										Type: "volume",
										Name: "films",
										Source: "/var/lib/docker/volumes/films/_data",
										Destination: "/films",
										Driver: "local",
										RW: true,
									},
								],
							},
						]),
					).map((c) => ({ ...c, box: "local" })),
			},
		});
		expect(answer).toEqual(["container kodi"]);
	});

	test("volumes that cannot be listed: could not check, never nobody", async () => {
		await nasVolume();
		const answer = await ask(FILMS, {
			...running(),
			volumes: {
				helper: () => false,
				list: async () => {
					throw new Error("Docker does not answer");
				},
			},
		});
		expect(answer.unchecked).toBe(true);
	});

	test("a plain volume names no folder", async () => {
		await volumes().create({ name: "plain", driver: "local" });
		await stackWith("app", compose("plain", "    external: true\n"));
		expect(await users(FILMS, running())).toEqual([]);
		// where Docker is installed the login user may not look in there, so only the names are asked
		const inDocker = await ask(
			"/var/lib/docker/volumes/plain/_data",
			running(),
		);
		expect(inDocker.users).toEqual([]);
	});
});
