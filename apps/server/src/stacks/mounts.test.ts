import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	AddMountInput,
	DockerVolume,
	MountView,
	UpdateMountInput,
} from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createLocalExecutor } from "../files/executor.js";
import { FilesService } from "../files/service.js";
import { HomeTargets } from "../storage/home-targets.js";
import { HomeBinds } from "./home-binds.js";
import {
	composeViewOf,
	nasMountError,
	panelSourceProblem,
	readNeoMounts,
	StackMounts,
} from "./mounts.js";
import { createNasGate } from "./nas.js";
import { type FakeNas, fakeNas } from "./nas-test-support.js";
import { StorageGates } from "./storage-gate.js";
import type { StackRow } from "./store.js";
import {
	inlineInput,
	type StackHarness,
	stackHarness,
} from "./test-support.js";

let h: StackHarness;
let nas: FakeNas;
let share = "";
let volumes: DockerVolume[];
let mounts: StackMounts;
let composeMounts: MountView[];
let composeServices: string[];

// No link can be made below /srv, /mnt or /media in a test: these paths are answered as links.
const links = vi.hoisted(() => new Map<string, string>());
vi.mock("./risk.js", async (original) => {
	const risk = await original<typeof import("./risk.js")>();
	return {
		...risk,
		realPath: (path: string, base?: string) =>
			links.get(path) ?? risk.realPath(path, base),
	};
});

const volume = (name: string, mount: string | null): DockerVolume =>
	({
		name,
		driver: "local",
		nfs: mount ? { mount, subdir: "x" } : null,
		stack: null,
		mountpoint: "/v",
		sizeBytes: null,
		createdAt: 0,
		inUse: false,
		backup: null,
	}) as DockerVolume;

beforeEach(async () => {
	h = stackHarness();
	share = realpathSync(mkdtempSync(join(tmpdir(), "neo-mounts-")));
	mkdirSync(join(share, "nas", "media"), { recursive: true });
	nas = fakeNas(
		[
			{ name: "nas" },
			{ name: "ro", readOnly: true },
			{ name: "iso", purposes: ["iso"] },
		],
		share,
	);
	volumes = [];
	composeMounts = [];
	composeServices = ["web"];
	links.clear();
	mounts = new StackMounts({
		db: h.db,
		store: h.service.store,
		docker: h.host.docker,
		storage: nas,
		volumes: async () => volumes,
		composeView: async () => ({
			services: composeServices,
			mounts: composeMounts,
		}),
		composeText: (row) => h.service.composeText(row),
		overrideText: () => null,
		projectsRoot: "/srv/stacks",
	});
	await h.service.create(inlineInput("blog"));
});
afterEach(async () => {
	await h.close();
	rmSync(share, { recursive: true, force: true });
});

const add = (over: Partial<AddMountInput>) =>
	mounts.add({
		name: "blog",
		service: "web",
		kind: "bind",
		source: "/srv/data",
		target: "/data",
		readOnly: false,
		...over,
	} as AddMountInput);
const code = (p: Promise<unknown>) =>
	p.then(
		() => null,
		(e: { code?: string }) => e.code ?? "?",
	);
const idOf = () => h.service.store.byName("blog")?.id ?? "";

describe("StackMounts.add", () => {
	test("a bind below /srv is stored for the next deploy and listed with origin neod", async () => {
		await add({});
		expect(readNeoMounts(h.db, idOf())).toEqual([
			{
				service: "web",
				kind: "bind",
				source: "/srv/data",
				target: "/data",
				readOnly: false,
			},
		]);
		const list = await mounts.list("blog");
		expect(list.mounts).toMatchObject([
			{
				kind: "bind",
				source: "/srv/data",
				target: "/data",
				origin: "neo",
				service: "web",
			},
		]);
	});

	test("G1-7 m-23: a trailing slash is dropped, not read as a link", async () => {
		await add({ source: "/srv/data/" });
		expect(readNeoMounts(h.db, idOf())[0]?.source).toBe("/srv/data");
	});

	test("a folder of a data disk is taken; the whole disk and neod's own folder on it are not", async () => {
		await add({ source: "/srv/disks/disk1/films", target: "/films" });
		for (const [source, why] of [
			["/srv/disks", "not the whole disk"],
			["/srv/disks/disk1/", "not the whole disk"],
			["/srv/disks/disk1/films/../neod/apps/blog", "keeps its own things"],
			["/srv/disks/disk1/.neod-disk", "keeps its own things"],
		] as const) {
			await expect(add({ source }), source).rejects.toThrow(why);
			await expect(
				mounts.update({
					name: "blog",
					service: "web",
					target: "/films",
					source,
					newTarget: "/films",
					readOnly: false,
				}),
				source,
			).rejects.toThrow(why);
			expect(panelSourceProblem(source), source).toContain(why);
		}
		expect(readNeoMounts(h.db, idOf()).map((m) => m.source)).toEqual([
			"/srv/disks/disk1/films",
		]);
	});

	test("a NAS folder is stored with the path the storage checked", async () => {
		await add({ kind: "nas", source: "/mnt/neo/nas/media", target: "/media" });
		// the fake storage keeps its shares in a temp folder; the real one answers /mnt/neo/<share>/...
		expect(readNeoMounts(h.db, idOf())).toMatchObject([
			{ kind: "nas", source: `${share}/nas/media`, readOnly: false },
		]);
	});

	test("a read-only share gives a read-only mount", async () => {
		mkdirSync(join(share, "ro", "d"), { recursive: true });
		await add({ kind: "nas", source: "/mnt/neo/ro/d", target: "/d" });
		expect(readNeoMounts(h.db, idOf())[0]?.readOnly).toBe(true);
	});

	test("NG: the root of a read-only share is stored read-only; only with readOnly on", async () => {
		mkdirSync(join(share, "ro"), { recursive: true });
		await add({
			kind: "nas",
			source: "/mnt/neo/ro",
			target: "/media",
			readOnly: true,
		});
		await add({
			kind: "nas",
			source: "/mnt/neo/ro/",
			target: "/media2",
			readOnly: true,
		});
		expect(readNeoMounts(h.db, idOf())).toMatchObject([
			{ kind: "nas", source: `${share}/ro`, target: "/media", readOnly: true },
			{ kind: "nas", source: `${share}/ro`, target: "/media2", readOnly: true },
		]);
		// read-write by default or explicitly: refused, and nothing more is stored
		expect(
			await code(
				add({
					kind: "nas",
					source: "/mnt/neo/ro",
					target: "/rw",
					readOnly: false,
				}),
			),
		).toBe("INVALID");
		// a read-write share root is refused whatever the flag, an unmounted read-only one is nas-down, a prefix is no share
		for (const source of ["/mnt/neo/nas", "/mnt/neo/iso", "/mnt/neo/r"])
			expect(
				await code(add({ kind: "nas", source, target: "/x", readOnly: true })),
				source,
			).toMatch(/INVALID|NOT_FOUND/);
		nas.set("ro", "unmounted");
		expect(
			await code(
				add({
					kind: "nas",
					source: "/mnt/neo/ro",
					target: "/down",
					readOnly: true,
				}),
			),
		).toBe("CONFLICT");
		expect(readNeoMounts(h.db, idOf())).toHaveLength(2);
	});

	test("the share root, a share for iso, a share that is down, an unknown share and a path outside /mnt/neo are refused", async () => {
		nas.set("nas", "unmounted");
		const refused = async (source: string) =>
			code(add({ kind: "nas", source, target: "/x" }));
		expect(await refused("/mnt/neo/nas/media")).toBe("CONFLICT");
		nas.set("nas", "mounted");
		for (const source of [
			"/mnt/neo/nas",
			"/mnt/neo/nas/",
			"/mnt/neo/nas/..",
			"/mnt/neo/nas/../ro/x",
			"/mnt/neo/iso/x",
			"/srv/x",
			"/mnt/other/x",
		])
			expect(await refused(source), source).toMatch(/INVALID/);
		expect(await refused("/mnt/neo/gone/x")).toBe("NOT_FOUND");
		expect(readNeoMounts(h.db, idOf())).toEqual([]);
	});

	test("hostile sources and targets are refused", async () => {
		for (const [over, label] of [
			[{ source: "/etc" }, "bind outside the roots"],
			[{ source: "/srv/../etc" }, "bind with .."],
			[{ source: "/var/run/docker.sock" }, "the docker socket"],
			[{ source: "/mnt/neo/nas/x" }, "a NAS folder added as a bind"],
			[{ source: "/mnt/neo" }, "the NAS root"],
			[{ source: "/srv/stacks" }, "the projects root"],
			[{ source: "/srv/stacks/other/app" }, "inside a project folder (G1-6)"],
			[{ source: "relative" }, "relative source"],
			[{ target: "/" }, "target /"],
			[{ target: "/proc/x" }, "target in /proc"],
			[{ target: "/sys" }, "target /sys"],
			[{ target: "/dev/x" }, "target in /dev"],
			[{ target: "rel" }, "relative target"],
			[{ service: "nope" }, "unknown service"],
			[{ kind: "volume", source: "../x" }, "hostile volume name"],
		] as [Partial<AddMountInput>, string][])
			expect(await code(add(over)), label).toBe("INVALID");
		expect(readNeoMounts(h.db, idOf())).toEqual([]);
	});

	test("G1-6 m-14: a NAS folder that is a link is refused with the folder to add instead", async () => {
		symlinkSync(join(share, "nas", "media"), join(share, "nas", "linked"));
		const refused = add({
			kind: "nas",
			source: "/mnt/neo/nas/linked",
			target: "/m",
		});
		await expect(refused).rejects.toMatchObject({
			code: "INVALID",
			message: expect.stringMatching(
				new RegExp(`a link to ${join(share, "nas", "media")}; add .* instead`),
			),
		});
		expect(readNeoMounts(h.db, idOf())).toEqual([]);
	});

	test("a symlink in /srv that points at a refused place is refused", async () => {
		const link = join(share, "link");
		symlinkSync("/etc", link);
		// not below the bind roots, so refused before the link is looked at
		expect(await code(add({ source: link }))).toBe("INVALID");
	});

	test("the same target twice, or a target the compose file mounts, is CONFLICT", async () => {
		await add({});
		expect(await code(add({ source: "/srv/other" }))).toBe("CONFLICT");
		composeMounts = [
			{
				kind: "bind",
				source: "/srv/x",
				target: "/logs",
				readOnly: false,
				origin: "compose",
				exists: true,
				nas: null,
				service: "web",
			},
		];
		expect(await code(add({ target: "/logs" }))).toBe("CONFLICT");
	});

	test("an NFS volume must be a volume neod made on a share Docker may use", async () => {
		volumes = [
			volume("mine", "nas"),
			volume("local", null),
			volume("other", "iso"),
			volume("rov", "ro"),
		];
		expect(await code(add({ kind: "nfs-volume", source: "local" }))).toBe(
			"NOT_FOUND",
		);
		expect(await code(add({ kind: "nfs-volume", source: "gone" }))).toBe(
			"NOT_FOUND",
		);
		expect(
			await code(add({ kind: "nfs-volume", source: "other", target: "/o" })),
		).toBe("INVALID");
		await add({ kind: "nfs-volume", source: "mine", target: "/m" });
		await add({ kind: "nfs-volume", source: "rov", target: "/r" });
		const rows = readNeoMounts(h.db, idOf());
		expect(rows.find((r) => r.target === "/m")?.readOnly).toBe(false);
		expect(rows.find((r) => r.target === "/r")?.readOnly).toBe(true);
	});
});

const composeBind = (service: string, target: string): MountView => ({
	kind: "bind",
	source: "/srv/x",
	target,
	readOnly: false,
	origin: "compose",
	exists: true,
	nas: null,
	service,
});
const update = (over: Partial<UpdateMountInput> = {}) =>
	mounts.update({
		name: "blog",
		service: "web",
		target: "/data",
		source: "/srv/data",
		newTarget: "/data",
		readOnly: false,
		...over,
	});
const rows = () =>
	readNeoMounts(h.db, idOf())
		.map(
			(m) => `${m.service} ${m.source} ${m.target} ${m.readOnly ? "ro" : "rw"}`,
		)
		.sort();

describe("StackMounts.update", () => {
	test("saving unchanged values succeeds and leaves the one row as it was", async () => {
		await add({});
		await update();
		expect(rows()).toEqual(["web /srv/data /data rw"]);
	});

	test("a new host folder and read-only replace the row", async () => {
		await add({});
		await update({ source: "/srv/other/", readOnly: true });
		expect(rows()).toEqual(["web /srv/other /data ro"]);
	});

	test("a new container path moves the row", async () => {
		await add({});
		await update({ newTarget: "/files" });
		expect(rows()).toEqual(["web /srv/data /files rw"]);
	});

	test("every rule of adding refuses, and the row stays", async () => {
		await add({});
		symlinkSync("/etc", join(share, "link"));
		links.set("/srv/linked", "/srv/real");
		links.set("/srv/escape", "/etc");
		for (const [over, label] of [
			[{ source: "/etc" }, "outside the roots"],
			[{ source: "/srv/../etc" }, "with .."],
			[{ source: "/var/run/docker.sock" }, "the docker socket"],
			[{ source: "/mnt/neo/nas/x" }, "a NAS folder"],
			[{ source: "/mnt/neo" }, "the NAS root"],
			[{ source: "/srv/stacks" }, "the projects root"],
			[{ source: "/srv/stacks/other/app" }, "inside a project folder"],
			[{ source: "relative" }, "relative source"],
			[{ source: "/srv/a\nb" }, "newline in the source"],
			[{ source: join(share, "link") }, "a link outside the roots"],
			[{ source: "/srv/linked" }, "a link"],
			[{ source: "/srv/escape" }, "a link out of the roots"],
			[{ newTarget: "/" }, "target /"],
			[{ newTarget: "//" }, "target //"],
			[{ newTarget: "/x/../proc" }, "target /proc by .."],
			[{ newTarget: "/proc/x" }, "target in /proc"],
			[{ newTarget: "/sys" }, "target /sys"],
			[{ newTarget: "/dev/x" }, "target in /dev"],
			[{ newTarget: "rel" }, "relative target"],
			[{ newTarget: "/a\0b" }, "NUL in the target"],
		] as [Partial<UpdateMountInput>, string][]) {
			expect(await code(update(over)), label).toBe("INVALID");
			expect(rows(), label).toEqual(["web /srv/data /data rw"]);
		}
	});

	test("a container path another row or the compose file has on this service is CONFLICT", async () => {
		await add({});
		await add({ source: "/srv/logs", target: "/logs" });
		composeMounts = [composeBind("web", "/cfg")];
		for (const newTarget of ["/logs", "/logs/", "/cfg", "/cfg/"])
			expect(await code(update({ newTarget })), newTarget).toBe("CONFLICT");
		expect(rows()).toEqual([
			"web /srv/data /data rw",
			"web /srv/logs /logs rw",
		]);
		expect(await code(add({ target: "/logs/" }))).toBe("CONFLICT");
		expect(rows()).toHaveLength(2);
	});

	test("the same container path in two services: only the named row changes", async () => {
		composeServices = ["web", "worker"];
		await add({});
		await add({ service: "worker", source: "/srv/w" });
		await update({ service: "worker", source: "/srv/w2" });
		expect(rows()).toEqual([
			"web /srv/data /data rw",
			"worker /srv/w2 /data rw",
		]);
		// what worker mounts in the compose file does not stop web
		composeMounts = [composeBind("worker", "/x"), composeBind("worker", "/y")];
		await update({ newTarget: "/x" });
		await add({ source: "/srv/y", target: "/y" });
		expect(rows()).toEqual([
			"web /srv/data /x rw",
			"web /srv/y /y rw",
			"worker /srv/w2 /data rw",
		]);
	});

	test("only a folder added in neod can be edited; an unknown row or stack is NOT_FOUND", async () => {
		volumes = [volume("mine", "nas")];
		await add({ kind: "nas", source: "/mnt/neo/nas/media", target: "/media" });
		await add({ kind: "volume", source: "cache", target: "/cache" });
		await add({ kind: "nfs-volume", source: "mine", target: "/m" });
		const before = rows();
		for (const target of ["/media", "/cache", "/m"])
			await expect(update({ target, newTarget: target })).rejects.toMatchObject(
				{
					code: "INVALID",
					message: "Only folders added in neod can be edited",
				},
			);
		expect(await code(update({ target: "/nope" }))).toBe("NOT_FOUND");
		expect(await code(update({ service: "nope", target: "/media" }))).toBe(
			"NOT_FOUND",
		);
		expect(await code(update({ name: "gone" }))).toBe("NOT_FOUND");
		expect(rows()).toEqual(before);
	});
});

describe("a compose file that cannot be read", () => {
	test("a mount is not added with 'no such service': that the file cannot be read is said", async () => {
		const { sha256 } = await h.service.composeGet("blog");
		await h.service.composeSave({
			name: "blog" as never,
			text: "services: [",
			baseSha256: sha256,
		});
		const m = new StackMounts({
			db: h.db,
			store: h.service.store,
			docker: h.host.docker,
			storage: nas,
			volumes: async () => [],
			composeView: composeViewOf(h.service),
			composeText: (row) => h.service.composeText(row),
			overrideText: () => null,
		});
		await expect(
			m.add({
				name: "blog",
				service: "web",
				kind: "bind",
				source: "/srv/data",
				target: "/data",
				readOnly: false,
			}),
		).rejects.toThrow(/saved compose file of the stack cannot be read/);
	});
});

describe("re-pointing a folder while the compose file cannot be read", () => {
	test("the same place takes another folder; another place is refused", async () => {
		mounts = new StackMounts({
			db: h.db,
			store: h.service.store,
			docker: h.host.docker,
			storage: nas,
			volumes: async () => [],
			composeView: composeViewOf(h.service),
			composeText: (row) => h.service.composeText(row),
			overrideText: () => null,
		});
		await add({});
		const { sha256 } = await h.service.composeGet("blog");
		await h.service.composeSave({
			name: "blog" as never,
			text: "services: [",
			baseSha256: sha256,
		});
		const change = (newTarget: string) =>
			mounts.update({
				name: "blog",
				service: "web",
				target: "/data",
				newTarget,
				source: "/srv/other",
				readOnly: true,
			} as never);
		await expect(change("/elsewhere")).rejects.toThrow(
			/saved compose file of the stack cannot be read/,
		);
		await change("/data");
		expect(readNeoMounts(h.db, idOf())).toMatchObject([
			{ source: "/srv/other", target: "/data", readOnly: true },
		]);
	});
});

describe("StackMounts.remove, pathsOf and usersOf", () => {
	test("remove deletes the mount; an unknown one is NOT_FOUND", async () => {
		await add({});
		await mounts.remove({ name: "blog", service: "web", target: "/data" });
		expect(readNeoMounts(h.db, idOf())).toEqual([]);
		expect(
			await code(
				mounts.remove({ name: "blog", service: "web", target: "/data" }),
			),
		).toBe("NOT_FOUND");
	});

	test("pathsOf finds NAS paths in the compose text, the override, the panel mounts and the volumes of the stack", async () => {
		const row = h.service.store.byName("blog");
		if (!row) throw new Error("no stack");
		const compose = [
			"services:",
			"  web:",
			"    image: busybox",
			"    volumes:",
			"      - /mnt/neo/nas/media:/media",
			'      - "/mnt/neo/other/db:/db:ro"',
		].join("\n");
		const m = new StackMounts({
			db: h.db,
			store: h.service.store,
			docker: h.host.docker,
			storage: nas,
			volumes: async () => [
				{ ...volume("blog_data", "nas"), stack: "blog" } as DockerVolume,
			],
			composeView: async () => ({ services: ["web"], mounts: [] }),
			composeText: async () => compose,
			overrideText: () => "source: /mnt/neo/third/x\n",
		});
		expect((await m.pathsOf(row)).sort()).toEqual([
			"/mnt/neo/nas/",
			"/mnt/neo/nas/media",
			"/mnt/neo/other/db",
			"/mnt/neo/third/x",
		]);
	});

	test("pathsOf finds folders on data disks, also those only the model that runs names", async () => {
		const row = h.service.store.byName("blog");
		if (!row) throw new Error("no stack");
		const m = new StackMounts({
			db: h.db,
			store: h.service.store,
			docker: h.host.docker,
			storage: nas,
			volumes: async () => [],
			composeView: async () => null,
			composeText: async () => null,
			overrideText: () => "source: /srv/disks/disk2\n",
			// what Compose resolved: every source written out, also one the file names through a variable
			modelText: () =>
				JSON.stringify({
					services: {
						web: {
							volumes: [
								{ type: "bind", source: "/srv/disks/disk1/apps/blog" },
								{ type: "bind", source: "/srv/disks/disk4/films" },
							],
						},
					},
					volumes: {
						db: {
							driver_opts: { o: "bind", device: "/srv/disks/disk3/db" },
						},
					},
				}),
		});
		expect((await m.pathsOf({ ...row, deployedRev: 1 })).sort()).toEqual([
			"/srv/disks/disk1/apps/blog",
			"/srv/disks/disk2",
			"/srv/disks/disk3/db",
			"/srv/disks/disk4/films",
		]);
	});

	test("what runs is the model of the last deploy and its override: a saved draft and a mount not deployed yet are not in it", async () => {
		await add({ source: "/srv/disks/disk5/new", target: "/new" });
		const row = h.service.store.byName("blog");
		if (!row) throw new Error("no stack");
		const deployed: StackRow = { ...row, deployedRev: 1 };
		const m = new StackMounts({
			db: h.db,
			store: h.service.store,
			docker: h.host.docker,
			storage: nas,
			volumes: async () => [volume("archive", "old")],
			composeView: async () => null,
			composeText: async () => "x: /srv/disks/disk2/draft /mnt/neo/draft/x\n",
			overrideText: () =>
				"volumes:\n  archive:\n    external: true\n# /srv/disks/disk3/added\n",
			modelText: () =>
				'{"services":{"web":{"volumes":[{"type":"bind","source":"/mnt/neo/nas/live"}]}}}',
		});
		expect((await m.pathsOf(deployed)).sort()).toEqual([
			"/mnt/neo/nas/live",
			"/mnt/neo/old/",
			"/srv/disks/disk3/added",
		]);
		// what a deploy of the saved text would mount: the text, with its variables, and the panel mounts
		expect(
			(
				await m.nextPathsOf(deployed, {
					composeText:
						"a: ${FILMS}/a\nb: $MUSIC\nc: ${NONE:-/srv/disks/disk4/c}\nd: $${FILMS}\n",
					env: { FILMS: "/srv/disks/disk6", MUSIC: "/mnt/neo/nas/music" },
				})
			).sort(),
		).toEqual([
			"/mnt/neo/nas/music",
			"/srv/disks/disk4/c",
			"/srv/disks/disk5/new",
			"/srv/disks/disk6/a",
		]);
	});

	test("pathsOf names a stack's folder on a share also while its compose file cannot be read", async () => {
		const row = h.service.store.byName("blog");
		if (!row) throw new Error("no stack");
		const m = new StackMounts({
			db: h.db,
			store: h.service.store,
			docker: h.host.docker,
			storage: nas,
			volumes: async () => [],
			composeView: async () => null,
			composeText: async () => {
				throw new Error("its folder did not answer");
			},
			overrideText: () => null,
		});
		const onShare: StackRow = {
			...row,
			source: {
				kind: "directory",
				path: "/mnt/neo/nas/apps/blog",
				composeFile: "compose.yaml",
			},
		};
		expect(await m.pathsOf(onShare)).toContain(
			"/mnt/neo/nas/apps/blog/compose.yaml",
		);
	});

	test("a share that only the stack's own folder is on has to be mounted, not set up for Docker", async () => {
		const row = h.service.store.byName("blog");
		if (!row) throw new Error("no stack");
		const gates = new StorageGates();
		gates.register("nas", createNasGate(nas));
		const onShare: StackRow = {
			...row,
			source: {
				kind: "directory",
				path: "/mnt/neo/iso/apps/blog",
				composeFile: "compose.yaml",
			},
		};
		let compose = "services:\n  web:\n    image: busybox\n";
		const m = new StackMounts({
			db: h.db,
			store: { ...h.service.store, list: () => [onShare] } as never,
			docker: { containers: async () => [{ project: "blog" }] } as never,
			storage: nas,
			volumes: async () => [],
			composeView: async () => null,
			composeText: async () => compose,
			overrideText: () => null,
		});
		const deps = await m.depsOf(onShare, gates);
		expect(await gates.firstNotReady(deps)).toBeNull();
		expect(await m.usersOf("iso")).toEqual(["stack blog"]);
		nas.set("iso", "unmounted");
		expect((await gates.firstNotReady(deps))?.message).toMatch(/not mounted/);
		// what the file itself binds there is judged as before
		nas.set("iso", "mounted");
		compose = "    - /mnt/neo/iso/apps/blog/data:/data\n";
		expect(
			(await gates.firstNotReady(await m.depsOf(onShare, gates)))?.message,
		).toMatch(/not set up for Docker/);
	});

	test("usersOf lists a running stack that uses the share, and not a stopped one or another share", async () => {
		const row = h.service.store.byName("blog");
		if (!row) throw new Error("no stack");
		const compose =
			"services:\n  web:\n    volumes:\n      - /mnt/neo/nas/m:/m\n";
		const running = [{ project: "blog" }];
		const m = new StackMounts({
			db: h.db,
			store: h.service.store,
			docker: {
				containers: async () => running,
			} as unknown as typeof h.host.docker,
			storage: nas,
			volumes: async () => [],
			composeView: async () => null,
			composeText: async () => compose,
			overrideText: () => null,
		});
		expect(await m.usersOf("nas")).toEqual(["stack blog"]);
		expect(await m.usersOf("ro")).toEqual([]);
		running.pop();
		expect(await m.usersOf("nas")).toEqual([]);
		// registered with the storage, as 2c's inUse asks
		nas.registerUser((name) => m.usersOf(name));
		running.push({ project: "blog" });
		expect(await nas.inUse("nas")).toEqual(["stack blog"]);
	});
});

describe("nasMountError", () => {
	const mount = (source: string) => ({
		service: "web",
		kind: "nas" as const,
		source,
		target: "/m",
		readOnly: false,
	});
	test("NG: a stored whole-share mount needs a share that is still read-only and a read-only mount", () => {
		const root = { ...mount("/mnt/neo/movies"), readOnly: true };
		const ro = [{ name: "movies", mounted: true, readOnly: true }];
		expect(nasMountError([root], ro)).toBeNull();
		// the share became read-write since the mount was added; the flag may also be absent (older job)
		for (const shares of [
			[{ name: "movies", mounted: true, readOnly: false }],
			[{ name: "movies", mounted: true }],
		])
			expect(nasMountError([root], shares)).toMatch(
				/^nas-path: the whole share/,
			);
		// a mount that is not read-only
		expect(nasMountError([{ ...root, readOnly: false }], ro)).toMatch(
			/^nas-path/,
		);
		// folders of a read-write share are untouched by the rule
		expect(
			nasMountError(
				[mount("/mnt/neo/movies/x")],
				[{ name: "movies", mounted: true, readOnly: false }],
			),
		).toBeNull();
	});

	test("a NAS mount whose share is down, or not one Docker may use, is an error; other mounts are not looked at", () => {
		const shares = [
			{ name: "nas", mounted: true },
			{ name: "down", mounted: false },
		];
		expect(nasMountError([mount("/mnt/neo/nas/x")], shares)).toBeNull();
		expect(nasMountError([mount("/mnt/neo/down/x")], shares)).toBe(
			"nas-down: down is not mounted; the stack starts when it is back",
		);
		expect(nasMountError([mount("/mnt/neo/gone/x")], shares)).toMatch(
			/not a NAS share Docker may use/,
		);
		expect(
			nasMountError([{ ...mount("/srv/x"), kind: "bind" as const }], shares),
		).toBeNull();
	});
});

describe("panelSourceProblem (G1-5 I-14)", () => {
	test("a folder, a missing folder, a link and a refused folder", () => {
		const base = realpathSync(mkdtempSync(join(tmpdir(), "neo-panel-")));
		try {
			mkdirSync(join(base, "real"));
			symlinkSync(join(base, "real"), join(base, "link"));
			expect(panelSourceProblem(join(base, "real"))).toBeNull();
			expect(panelSourceProblem(join(base, "later"))).toBeNull();
			expect(panelSourceProblem(join(base, "link"))).toMatch(/now points to/);
			expect(panelSourceProblem(join(base, "link", "deeper"))).toMatch(
				/now points to/,
			);
			expect(panelSourceProblem("/var/lib/neo/x")).toMatch(/any more/);
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
	});
});

describe("a bind in the login user's home folder", () => {
	const HOME = "/home/user";
	let root = "";
	let homeMounts: StackMounts;
	const inRoot = (path: string) => join(root, path);

	beforeEach(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "neo-mounts-home-")));
		for (const dir of [
			"home/user/Pictures",
			"home/user/Pictures/.thumbs",
			"home/user/.ssh",
			"home/other/Pictures",
			"etc",
		])
			mkdirSync(inRoot(dir), { recursive: true });
		symlinkSync(inRoot("etc"), inRoot("home/user/Pictures/x"));
		const service = new FilesService({
			user: "tester",
			maxUploadBytes: 1024,
			executor: createLocalExecutor({ root, user: "tester" }),
		});
		const files = {
			home: async () => ({
				home: HOME,
				user: "tester",
				uid: 1000,
				gid: 1001,
				maxUploadBytes: 1,
				places: [],
			}),
			stat: service.stat.bind(service),
			create: service.create.bind(service),
			statfs: service.statfs.bind(service),
			list: service.list.bind(service),
		};
		homeMounts = new StackMounts({
			db: h.db,
			store: h.service.store,
			docker: h.host.docker,
			storage: nas,
			volumes: async () => volumes,
			composeView: async () => ({
				services: composeServices,
				mounts: composeMounts,
			}),
			composeText: (row) => h.service.composeText(row),
			overrideText: () => null,
			projectsRoot: "/srv/stacks",
			homeBinds: new HomeBinds({ targets: new HomeTargets({ files }) }),
		});
	});
	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	const addHome = (source: string, over: Partial<AddMountInput> = {}) =>
		homeMounts.add({
			name: "blog",
			service: "web",
			kind: "bind",
			source,
			target: "/pictures",
			readOnly: false,
			...over,
		} as AddMountInput);

	test("a subfolder is stored as written (after `..`) and listed as there", async () => {
		await addHome(`${HOME}/Pictures`);
		await addHome(`${HOME}/Pictures/../Pictures/`, { target: "/again" });
		expect(readNeoMounts(h.db, idOf()).map((m) => m.source)).toEqual([
			`${HOME}/Pictures`,
			`${HOME}/Pictures`,
		]);
		const list = await homeMounts.list("blog");
		expect(list.mounts).toMatchObject([
			{ source: `${HOME}/Pictures`, exists: true },
			{ source: `${HOME}/Pictures`, exists: true },
		]);
	});

	test("a folder that is not there yet is stored and listed as missing", async () => {
		await addHome(`${HOME}/Music`);
		expect((await homeMounts.list("blog")).mounts).toMatchObject([
			{ source: `${HOME}/Music`, exists: false },
		]);
	});

	test.each([
		["the home folder itself", HOME],
		["the home folder with a slash", `${HOME}/`],
		["a dot folder", `${HOME}/.ssh`],
		["a dot folder below an allowed one", `${HOME}/Pictures/.thumbs`],
		["a dot folder through `..`", `${HOME}/Pictures/../.ssh`],
		["neod's own dot folder", `${HOME}/.neo/uploads`],
		["a link to another folder", `${HOME}/Pictures/x`],
		["a path below a link", `${HOME}/Pictures/x/passwd`],
		[
			"a link inside an allowed path, written with `..`",
			`${HOME}/Pictures/../Pictures/x`,
		],
		["another user's home", "/home/other/Pictures"],
		["/home", "/home"],
		["another home reached through `..`", `${HOME}/../other/Pictures`],
	])("is refused: %s", async (_why, source) => {
		expect(await code(addHome(source))).toBe("INVALID");
		expect(readNeoMounts(h.db, idOf())).toEqual([]);
	});

	test("without a home folder to judge by, /home stays outside the allowed roots", async () => {
		expect(await code(add({ source: `${HOME}/Pictures` }))).toBe("INVALID");
	});

	test("the mock host's `/` is no home folder: /srv binds keep their rules", async () => {
		const mock = new StackMounts({
			db: h.db,
			store: h.service.store,
			docker: h.host.docker,
			storage: nas,
			volumes: async () => volumes,
			composeView: async () => ({ services: composeServices, mounts: [] }),
			composeText: (row) => h.service.composeText(row),
			overrideText: () => null,
			projectsRoot: "/srv/stacks",
			homeBinds: new HomeBinds({
				targets: {
					home: async () => ({ path: "/", uid: 1, gid: 1 }),
					check: async () => {
						throw new Error("must not be asked");
					},
				},
			}),
		});
		await mock.add({
			name: "blog",
			service: "web",
			kind: "bind",
			source: "/srv/data",
			target: "/data",
			readOnly: false,
		} as AddMountInput);
		expect(
			await code(
				mock.add({
					name: "blog",
					service: "web",
					kind: "bind",
					source: "/home/user/Pictures",
					target: "/p",
					readOnly: false,
				} as AddMountInput),
			),
		).toBe("INVALID");
	});

	test("an edit to a home folder is checked the same way, and a refusal leaves the row as it was", async () => {
		await add({});
		await homeMounts.update({
			name: "blog",
			service: "web",
			target: "/data",
			newTarget: "/data",
			source: `${HOME}/Pictures`,
			readOnly: true,
		} as UpdateMountInput);
		expect(readNeoMounts(h.db, idOf())).toMatchObject([
			{ source: `${HOME}/Pictures`, readOnly: true },
		]);
		for (const source of [HOME, `${HOME}/.ssh`, `${HOME}/Pictures/x`]) {
			expect(
				await code(
					homeMounts.update({
						name: "blog",
						service: "web",
						target: "/data",
						newTarget: "/data",
						source,
						readOnly: false,
					} as UpdateMountInput),
				),
			).toBe("INVALID");
		}
		expect(readNeoMounts(h.db, idOf())).toMatchObject([
			{ source: `${HOME}/Pictures`, readOnly: true },
		]);
	});
});
