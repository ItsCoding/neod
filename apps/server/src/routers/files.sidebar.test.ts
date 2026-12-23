import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHost } from "@neo/host";
import type { FilesHome, MountName, NfsMountState } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { signIn } from "../../test/signin.js";
import { createAuth } from "../auth/sessions.js";
import { issueSetupToken } from "../auth/setup-token.js";
import type { Context } from "../context.js";
import { createCsrf } from "../csrf.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import {
	backupItem,
	nasMount,
	setting,
	stack,
	stackMount,
} from "../db/schema.js";
import { createLocalExecutor } from "../files/executor.js";
import { FilesService } from "../files/service.js";
import { writeLayout } from "../storage/layout.js";
import type { WhereDeps } from "../storage/where.js";
import { createRefusalAudit } from "../terminal/ws.js";
import { appRouter } from "./index.js";

const T0 = 1_800_000_000_000;
const PASSWORD = "correct horse battery";
const HOME = "/home/user";

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0).reverse()) fn();
});

interface Options {
	/**
	 * The configured shares and their last state (`idle`: not mounted yet, its automount waits); null: no NAS storage on this
	 * host.
	 */
	shares?: Record<string, NfsMountState | "idle"> | null;
	/** Neod's share and the Home share, with display names. */
	layout?: boolean;
	/** A folder of each mounted drive below /media/neo. */
	drives?: string[];
	/** Where the storage service keeps the shares (the mock host keeps them elsewhere than Files shows them). */
	shareRoot?: string;
}

async function setup(options: Options = {}) {
	const {
		shares = { movies: "mounted", nas: "mounted", private: "mounted" },
		layout = true,
		drives = [],
		shareRoot = "/mnt/neo",
	} = options;
	const root = mkdtempSync(join(tmpdir(), "neo-sidebar-"));
	const dir = (path: string) =>
		mkdirSync(join(root, path), { recursive: true });
	for (const path of [
		`${HOME}/Documents`,
		`${HOME}/Downloads`,
		`${HOME}/Pictures`,
		"/mnt/neo",
		"/srv/stacks",
		"/media/neo",
		"/var/lib/libvirt/images",
	])
		dir(path);
	for (const drive of drives) dir(`/media/neo/${drive}`);
	const db = openDb(":memory:");
	runMigrations(db);
	const auth = createAuth(db, { now: () => T0 });
	await auth.setupWithToken(issueSetupToken(db, T0), PASSWORD);
	const login = await signIn(auth, PASSWORD, "127.0.0.1", "test", false);
	if (!("session" in login)) throw new Error("expected a session");
	const { session } = login;
	const csrf = createCsrf(db, T0);

	const service = new FilesService({
		user: "user",
		maxUploadBytes: 1024,
		executor: createLocalExecutor({ root, user: "user" }),
		places: [
			{ id: "shares", label: "Shares", path: "/mnt/neo" },
			{ id: "stacks", label: "Stacks", path: "/srv/stacks" },
			{ id: "images", label: "Images", path: "/var/lib/libvirt/images" },
			{ id: "drives", label: "Drives", path: "/media/neo" },
		],
	});
	// The mock helper's home is `/`; a real host's is the login user's folder.
	const home = service.home.bind(service);
	service.home = async () => {
		const answer = await home();
		return {
			...answer,
			home: HOME,
			places: answer.places.map((p) =>
				p.id === "home" ? { ...p, path: HOME } : p,
			),
		};
	};
	const stats: string[] = [];
	const stat = service.stat.bind(service);
	service.stat = async (path) => {
		stats.push(path);
		return stat(path);
	};

	const names = Object.keys(shares ?? {});
	const share = (name: string) => ({
		spec: { name, server: "192.168.1.10", export: "/x" },
		purposes: [],
		status:
			shares?.[name] === "idle"
				? { name, state: "unmounted", onDemand: true, message: null }
				: { name, state: shares?.[name], message: null },
	});
	// only what reads the last known state: `list` would ask the helper, which a hanging share holds up
	const storage = shares && { known: () => names.map(share) };
	for (const name of names)
		db.insert(nasMount)
			.values({
				name,
				spec: { name },
				purposes: [],
				createdAt: 1,
				updatedAt: 1,
			})
			.run();
	if (layout && shares) {
		writeLayout(
			db,
			{
				v: 1,
				neoShare: "nas" as MountName,
				homeShare: "private" as MountName,
				labels: { nas: "neo", private: "Personal", movies: "Movies" },
				boxFolders: { local: "neo-host" },
			},
			names,
			T0,
		);
	}
	const where = async (): Promise<WhereDeps> => ({
		db,
		storage: {
			list: async () => names.map(share) as never,
			pathOf: (name: MountName, rel = "") =>
				rel === "" ? `${shareRoot}/${name}` : `${shareRoot}/${name}/${rel}`,
		},
		env: {
			stacksRoot: "/srv/stacks",
			stacksState: join(root, "state"),
			loginHome: HOME,
			exists: () => false,
			hostname: () => "neo-host",
		},
		machines: {
			list: async () => [
				{ name: "web", disks: ["/srv/vm-disks/web/disk.qcow2"] },
			],
		},
	});

	const ctx = {
		deps: {
			db,
			auth,
			host: createHost({ NEO_HOST: "mock" }),
			clock: () => T0,
			config: {
				origins: [],
				features: ["home", "terminal"],
				version: "1",
				cookieSecure: "false",
			},
		},
		csrf,
		services: {
			files: service,
			...(storage ? { storage, storageWhere: where } : {}),
		},
		session,
		ip: "127.0.0.1",
		network: "lan",
		peer: "127.0.0.1",
		forwardedProto: undefined,
		policy: { transportMode: () => "interim" },
		refusal: createRefusalAudit(db, () => T0),
		csrfHeader: csrf.token(session.id),
	} as unknown as Context;
	cleanup.push(() => {
		db.$client.close();
		rmSync(root, { recursive: true, force: true });
	});

	const caller = appRouter.createCaller(ctx);
	return {
		db,
		ctx,
		root,
		dir,
		stats,
		caller,
		home: () => caller.files.home(),
		/** `<group>: <label> <path>` of every place, in order. */
		rows: async () =>
			(await caller.files.home()).places.map(
				(p) => `${p.group}: ${p.label} ${p.path}`,
			),
	};
}

const place = (home: FilesHome, path: string, group?: string) => {
	const found = home.places.find(
		(p) => p.path === path && (group === undefined || p.group === group),
	);
	if (!found) throw new Error(`no place ${path}`);
	return found;
};

type T = Awaited<ReturnType<typeof setup>>;

function icloud(t: T, folder = "iCloud Drive") {
	t.dir(`${HOME}/${folder}`);
	t.db
		.insert(backupItem)
		.values({
			id: "icloud-1",
			kind: "icloud",
			name: "iCloud",
			config: { kind: "icloud", drive: { place: "home", share: null, folder } },
			createdAt: 1,
			updatedAt: 1,
		})
		.run();
}

function addStack(t: T, name: string, id: string) {
	t.db
		.insert(stack)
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
			createdAt: 1,
			updatedAt: 1,
		})
		.run();
}

const labels = (list: { label: string }[]) => list.map((f) => f.label);
const favorites = async (t: T) => labels((await t.home()).favorites ?? []);
/** What a page sends when the owner takes a favorite out. */
const without = async (t: T, label: string) => {
	const list = (await t.home()).favorites ?? [];
	return {
		favorites: list.filter((f) => f.label !== label),
		removed: list.filter((f) => f.label === label).map((f) => f.path),
	};
};

describe("files.home: the sidebar", () => {
	test("groups and order with a layout: the Home share first, neod's share under System", async () => {
		const t = await setup({ drives: ["STICK"] });
		expect(await t.rows()).toEqual([
			`favorites: Home ${HOME}`,
			`favorites: Documents ${HOME}/Documents`,
			`favorites: Downloads ${HOME}/Downloads`,
			`favorites: Pictures ${HOME}/Pictures`,
			"locations: Home on the NAS /mnt/neo/private",
			"locations: Movies /mnt/neo/movies",
			"locations: STICK /media/neo/STICK",
			"apps: Stacks /srv/stacks",
			"apps: neo/docker /mnt/neo/nas/neo-host/docker",
			"system: This server (/) /",
			"system: Machine images /var/lib/libvirt/images",
			"system: neod's share /mnt/neo/nas",
		]);
		const home = await t.home();
		expect(home.places.map((p) => p.id)).toEqual([
			"home",
			"fav:1",
			"fav:2",
			"fav:3",
			"home-share",
			"share:movies",
			"drive:0",
			"stacks",
			"neo-docker",
			"host",
			"images",
			"neo-share",
		]);
		expect(home.places.map((p) => `${p.kind} ${p.as}`)).toEqual([
			"yours login",
			"yours login",
			"yours login",
			"yours login",
			"yours neo",
			"yours neo",
			"yours neo",
			"apps neo",
			"apps neo",
			"neod login",
			"neod neo",
			"neod neo",
		]);
		expect(home.places.every((p) => p.available && p.reason === null)).toBe(
			true,
		);
		expect(place(home, "/mnt/neo/movies").detach).toEqual({
			kind: "share",
			name: "movies",
			connected: true,
		});
		expect(place(home, "/media/neo/STICK").detach).toEqual({
			kind: "drive",
			name: "STICK",
			connected: true,
		});
		expect(place(home, "/mnt/neo/nas").detach).toBeNull();
		expect(home.areas).toEqual({
			apps: ["/srv/stacks", "/mnt/neo/nas/neo-host/docker"],
			neoShare: "/mnt/neo/nas",
		});
	});

	test("without a layout every share is a location by its mount name, and there is no neo/docker", async () => {
		const t = await setup({ layout: false });
		expect((await t.rows()).filter((r) => !r.startsWith("favorites"))).toEqual([
			"locations: movies /mnt/neo/movies",
			"locations: nas /mnt/neo/nas",
			"locations: private /mnt/neo/private",
			"apps: Stacks /srv/stacks",
			"system: This server (/) /",
			"system: Machine images /var/lib/libvirt/images",
		]);
	});

	test("a host without NAS storage keeps the Shares place", async () => {
		const t = await setup({ shares: null });
		expect(await t.rows()).toContain("locations: Shares /mnt/neo");
		expect((await t.home()).managed).toEqual([]);
	});

	test.each([
		["stalled", "The NAS does not answer", true],
		["unmounted", "Disconnected", false],
		["failed", "The share could not be mounted", false],
		["missing", "The mount unit is gone", false],
	] as const)(
		"a %s share is unavailable with a reason, and nothing below it is touched",
		async (state, reason, connected) => {
			const t = await setup({
				shares: { movies: state, nas: state, private: "mounted" },
			});
			await t.caller.files.favorites.set({
				favorites: [
					{ path: HOME, label: "Home" },
					{ path: "/mnt/neo/movies/Films", label: "Films" },
				],
				removed: [],
			});
			t.stats.length = 0;
			const home = await t.home();
			for (const path of [
				"/mnt/neo/movies",
				"/mnt/neo/movies/Films",
				"/mnt/neo/nas",
				"/mnt/neo/nas/neo-host/docker",
			])
				expect(place(home, path)).toMatchObject({ available: false, reason });
			expect(place(home, "/mnt/neo/movies").detach?.connected).toBe(connected);
			expect(place(home, "/mnt/neo/private").available).toBe(true);
			expect(t.stats.filter((p) => p.startsWith("/mnt/neo/"))).toEqual([]);
		},
	);

	test("an idle share, which mounts on first use, is available and can be disconnected", async () => {
		const t = await setup({
			shares: { movies: "idle", nas: "idle", private: "mounted" },
		});
		await t.caller.files.favorites.set({
			favorites: [
				{ path: HOME, label: "Home" },
				{ path: "/mnt/neo/movies/Films", label: "Films" },
			],
			removed: [],
		});
		t.stats.length = 0;
		const home = await t.home();
		for (const path of [
			"/mnt/neo/movies",
			"/mnt/neo/movies/Films",
			"/mnt/neo/nas/neo-host/docker",
		])
			expect(place(home, path)).toMatchObject({
				available: true,
				reason: null,
			});
		expect(place(home, "/mnt/neo/movies").detach?.connected).toBe(true);
		// saying so takes no look at the share, which would mount it
		expect(t.stats.filter((p) => p.startsWith("/mnt/neo/"))).toEqual([]);
	});

	test("a favorite on a share that is not configured is not found, without a look over the network", async () => {
		const t = await setup();
		await t.caller.files.favorites.set({
			favorites: [
				{ path: HOME, label: "Home" },
				{ path: "/mnt/neo/gone/x", label: "x" },
			],
			removed: [],
		});
		t.stats.length = 0;
		expect(place(await t.home(), "/mnt/neo/gone/x")).toMatchObject({
			available: false,
			reason: "Folder not found",
		});
		expect(t.stats).not.toContain("/mnt/neo/gone/x");
	});

	test("a favorite whose folder is gone stays, marked as not found", async () => {
		const t = await setup();
		rmSync(join(t.root, HOME, "Downloads"), { recursive: true });
		writeFileSync(join(t.root, HOME, "Downloads"), "a file now");
		rmSync(join(t.root, HOME, "Pictures"), { recursive: true });
		const home = await t.home();
		for (const name of ["Downloads", "Pictures"])
			expect(place(home, `${HOME}/${name}`)).toMatchObject({
				group: "favorites",
				available: false,
				reason: "Folder not found",
			});
		expect(await favorites(t)).toContain("Pictures");
	});

	test("a machine or saved server keeps its own places and gets no favorites", async () => {
		const t = await setup();
		const machine = await t.ctx.services.files?.home();
		(t.ctx.services as { machineFiles: unknown }).machineFiles = {
			forCall: () => ({ home: async () => ({ ...machine, machine: "web" }) }),
		};
		const answer = await t.caller.files.home({
			session: "abcdefghij",
		});
		expect(answer.places.map((p) => p.id)).toContain("shares");
		expect(answer.favorites).toBeUndefined();
		expect(answer.managed).toBeUndefined();
	});

	test("the Assistant gets no favorites and no names of what uses a folder, and changes none", async () => {
		const t = await setup();
		const assistant = appRouter.createCaller({
			...t.ctx,
			assistant: { conversationId: "c" },
		} as unknown as Context);
		const answer = await assistant.files.home();
		expect(answer.favorites).toBeUndefined();
		expect(answer.managed).toBeUndefined();
		expect(answer.places.find((p) => p.id === "stacks")?.available).toBe(true);
		await expect(
			assistant.files.placeInfo({ path: "/srv/stacks" }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			assistant.files.favorites.set({
				favorites: [{ path: HOME, label: "Home" }],
				removed: [],
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
});

describe("files.favorites.set", () => {
	test("the order and the list are kept on the server, for every device", async () => {
		const t = await setup();
		t.dir(`${HOME}/scans`);
		await t.caller.files.favorites.set({
			favorites: [
				{ path: `${HOME}/scans`, label: "Scans" },
				{ path: HOME, label: "Home" },
			],
			removed: [],
		});
		expect(await favorites(t)).toEqual(["Scans", "Home"]);
		expect((await t.home()).places.slice(0, 2).map((p) => p.id)).toEqual([
			"fav:0",
			"home",
		]);
	});

	test("Home can be moved but not removed; at most 50; unknown keys are refused", async () => {
		const t = await setup();
		const home = { path: HOME, label: "Home" };
		await expect(
			t.caller.files.favorites.set({
				favorites: [{ path: `${HOME}/Documents`, label: "Documents" }],
				removed: [],
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		const many = Array.from({ length: 50 }, (_, i) => ({
			path: `${HOME}/f${i}`,
			label: `f${i}`,
		}));
		await expect(
			t.caller.files.favorites.set({
				favorites: [home, ...many],
				removed: [],
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			t.caller.files.favorites.set({
				favorites: [home],
				removed: [],
				server: "s",
			} as never),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(await favorites(t)).toEqual([
			"Home",
			"Documents",
			"Downloads",
			"Pictures",
		]);
	});

	test("iCloud Drive joins by itself when it arrives, also after the favorites were changed", async () => {
		const t = await setup();
		await t.caller.files.favorites.set(await without(t, "Downloads"));
		icloud(t);
		expect(await favorites(t)).toEqual([
			"Home",
			"Documents",
			"Pictures",
			"iCloud Drive",
		]);
	});

	test("iCloud Drive that was removed once stays away", async () => {
		const t = await setup();
		icloud(t);
		expect(await favorites(t)).toContain("iCloud Drive");
		await t.caller.files.favorites.set(await without(t, "iCloud Drive"));
		expect(await favorites(t)).not.toContain("iCloud Drive");
		// and after later changes
		await t.caller.files.favorites.set(await without(t, "Documents"));
		expect(await favorites(t)).not.toContain("iCloud Drive");
	});

	test("a page opened before iCloud Drive was set up removes nothing when it saves", async () => {
		const t = await setup();
		const seen = (await t.home()).favorites ?? [];
		icloud(t);
		await t.caller.files.favorites.set({
			favorites: [...seen].reverse(),
			removed: [],
		});
		expect(await favorites(t)).toEqual([
			"Pictures",
			"Downloads",
			"Documents",
			"Home",
			"iCloud Drive",
		]);
	});

	test("a path named as removed that stays in the list is no removal", async () => {
		const t = await setup();
		icloud(t);
		const list = (await t.home()).favorites ?? [];
		await t.caller.files.favorites.set({
			favorites: list,
			removed: [`${HOME}/iCloud Drive`],
		});
		await t.caller.files.favorites.set({
			favorites: list.filter((f) => f.label !== "iCloud Drive"),
			removed: [],
		});
		expect(await favorites(t)).toContain("iCloud Drive");
	});

	test("a reorder that keeps iCloud Drive is no removal", async () => {
		const t = await setup();
		icloud(t);
		const list = (await t.home()).favorites ?? [];
		await t.caller.files.favorites.set({
			favorites: [...list].reverse(),
			removed: [],
		});
		expect((await favorites(t))[0]).toBe("iCloud Drive");
		expect(
			t.db
				.select()
				.from(setting)
				.all()
				.find((s) => s.key === "files.favorites")?.value,
		).toMatchObject({ icloudRemoved: false });
	});

	test("iCloud Drive on a share is no favorite by itself", async () => {
		const t = await setup();
		t.db
			.insert(backupItem)
			.values({
				id: "icloud-1",
				kind: "icloud",
				name: "iCloud",
				config: {
					kind: "icloud",
					drive: { place: "share", share: "private", folder: "iCloud Drive" },
				},
				createdAt: 1,
				updatedAt: 1,
			})
			.run();
		expect(await favorites(t)).not.toContain("iCloud Drive");
	});
});

describe("marks and placeInfo", () => {
	const seed = (t: T) => {
		icloud(t);
		addStack(t, "immich", "aaaaaaaaaaaa");
		addStack(t, "jellyfin", "bbbbbbbbbbbb");
		t.db
			.insert(setting)
			.values({
				key: "backups.docker",
				value: { target: { mount: "nas", folder: "neo-host/backups/docker" } },
				updatedAt: 1,
			})
			.run();
		// a backup that only reads a folder does not manage it
		t.db
			.insert(backupItem)
			.values({
				id: "folders-1",
				kind: "host-folders",
				name: "Folders",
				config: { kind: "host-folders", paths: [HOME] },
				createdAt: 1,
				updatedAt: 1,
			})
			.run();
		t.db
			.insert(setting)
			.values({
				key: "apps.root",
				value: { path: "/home/other/apps" },
				updatedAt: 1,
			})
			.run();
	};

	test("managed lists the stack folders, iCloud, neod's backups and ~/.neo with the text of the mark", async () => {
		const t = await setup();
		seed(t);
		const managed = (await t.home()).managed ?? [];
		expect(managed.map((m) => `${m.kind} ${m.path}`).sort()).toEqual([
			`apps /srv/stacks/immich`,
			`apps /srv/stacks/jellyfin`,
			`neod ${HOME}/.neo`,
			"neod /mnt/neo/nas/neo-host/backups/docker",
			`yours ${HOME}/iCloud Drive`,
		]);
		const at = (path: string) => managed.find((m) => m.path === path);
		expect(at(`${HOME}/iCloud Drive`)).toMatchObject({
			text: "Copy of iCloud Drive. Changes here do not go to iCloud.",
			users: [{ type: "icloud", name: "iCloud" }],
		});
		expect(at("/srv/stacks/immich")).toMatchObject({
			text: "Folder of the stack “immich”. The app reads and writes here.",
			users: [{ type: "stack", name: "immich" }],
		});
		expect(at("/mnt/neo/nas/neo-host/backups/docker")?.users).toEqual([
			{ type: "backup", name: "Docker backups" },
		]);
	});

	test("a share folder a stack mounts is named by the path Files shows", async () => {
		const t = await setup({ shareRoot: "/tmp/elsewhere" });
		addStack(t, "jellyfin", "bbbbbbbbbbbb");
		t.db
			.insert(stackMount)
			.values({
				stackId: "bbbbbbbbbbbb",
				service: "app",
				target: "/media",
				kind: "nas",
				source: "/tmp/elsewhere/movies/Films",
				readOnly: false,
			})
			.run();
		t.db
			.insert(setting)
			.values({
				key: "notes.storage",
				value: { share: "private" },
				updatedAt: 1,
			})
			.run();
		const managed = (await t.home()).managed ?? [];
		expect(managed.find((m) => m.path === "/mnt/neo/movies/Films")).toEqual({
			path: "/mnt/neo/movies/Films",
			kind: "yours",
			text: "The stack “jellyfin” uses this folder.",
			users: [{ type: "stack", name: "jellyfin" }],
		});
		expect(managed.map((m) => m.path)).toContain("/mnt/neo/private/neo-notes");
	});

	test("placeInfo: a stack folder, and the folder above the stacks", async () => {
		const t = await setup();
		seed(t);
		expect(
			await t.caller.files.placeInfo({ path: "/srv/stacks/immich" }),
		).toEqual({
			kind: "apps",
			label: "Stacks",
			users: [{ type: "stack", name: "immich", path: "/srv/stacks/immich" }],
		});
		expect(
			(await t.caller.files.placeInfo({ path: "/srv/stacks" })).users.map(
				(u) => u.name,
			),
		).toEqual(["immich", "jellyfin"]);
	});

	test("placeInfo: an iCloud target, a system folder, a plain home folder", async () => {
		const t = await setup();
		seed(t);
		expect(
			await t.caller.files.placeInfo({ path: `${HOME}/iCloud Drive/a` }),
		).toEqual({
			kind: "yours",
			label: "iCloud Drive",
			users: [{ type: "icloud", name: "iCloud", path: `${HOME}/iCloud Drive` }],
		});
		expect(await t.caller.files.placeInfo({ path: "/etc" })).toEqual({
			kind: "neod",
			label: "This server (/)",
			users: [],
		});
		expect(
			await t.caller.files.placeInfo({ path: `${HOME}/Documents` }),
		).toEqual({ kind: "yours", label: "Documents", users: [] });
	});

	test("placeInfo names a machine whose disk lies in the folder", async () => {
		const t = await setup();
		expect(
			(await t.caller.files.placeInfo({ path: "/srv/vm-disks" })).users,
		).toEqual([{ type: "machine", name: "web", path: "/srv/vm-disks/web" }]);
	});
});
