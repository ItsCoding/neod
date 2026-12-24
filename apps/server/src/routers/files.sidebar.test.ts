import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { createHost } from "@neo/host";
import type { FilesHome, MountName, NfsMountState } from "@neo/shared";
import { fastifyTRPCPlugin } from "@trpc/server/adapters/fastify";
import fastify from "fastify";
import { afterEach, describe, expect, test, vi } from "vitest";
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
	stackEnv,
	stackMount,
} from "../db/schema.js";
import { createLocalExecutor, type FilesExecutor } from "../files/executor.js";
import { silentFolders } from "../files/places.js";
import { FilesService } from "../files/service.js";
import { writeLayout } from "../storage/layout.js";
import { folderUses, type WhereDeps } from "../storage/where.js";
import { createRefusalAudit } from "../terminal/ws.js";
import { appRouter } from "./index.js";

/**
 * A share whose file system calls never return, as on a hard NFS mount whose server is gone: every call that would reach
 * into `under` (also through a link) is noted in `touched` and left unanswered.
 */
const hang = vi.hoisted(() => ({
	under: undefined as string | undefined,
	touched: [] as string[],
	/** Answer after this long instead of never: a share or a drive that is waking up. */
	wakes: undefined as number | undefined,
}));

vi.mock("node:fs/promises", async (original) => {
	const fs = await original<typeof import("node:fs/promises")>();
	const { lstatSync, readlinkSync } = await import("node:fs");
	const { dirname, join, resolve } = await import("node:path");
	const inHang = (path: string) =>
		path === hang.under || path.startsWith(`${hang.under}/`);
	/** Where the kernel would get to; the last part is followed only with `follow`. */
	const lands = (path: string, follow: boolean): string => {
		let done = "/";
		let rest = resolve(path).split("/").filter(Boolean);
		for (let hops = 0; rest.length > 0; ) {
			const next = join(done, rest[0] as string);
			if (inHang(next)) return next;
			rest = rest.slice(1);
			let link = false;
			try {
				link = lstatSync(next).isSymbolicLink();
			} catch {
				return join(next, ...rest);
			}
			if (link && (rest.length > 0 || follow) && ++hops < 40) {
				const target = resolve(dirname(next), readlinkSync(next));
				rest = [...target.split("/").filter(Boolean), ...rest];
				done = "/";
			} else done = next;
		}
		return done;
	};
	const guard = <F>(call: F, follow: boolean): F =>
		((...args: unknown[]) => {
			const [path] = args;
			if (
				hang.under !== undefined &&
				typeof path === "string" &&
				inHang(lands(path, follow))
			) {
				hang.touched.push(path);
				const { wakes } = hang;
				return new Promise((done) => {
					if (wakes !== undefined)
						setTimeout(
							done,
							wakes,
							(call as (...a: unknown[]) => unknown)(...args),
						);
				});
			}
			return (call as (...a: unknown[]) => unknown)(...args);
		}) as F;
	const wrapped = {
		...fs,
		lstat: guard(fs.lstat, false),
		readlink: guard(fs.readlink, false),
		stat: guard(fs.stat, true),
		realpath: guard(fs.realpath, true),
		opendir: guard(fs.opendir, true),
		readdir: guard(fs.readdir, true),
		open: guard(fs.open, true),
		statfs: guard(fs.statfs, true),
		readFile: guard(fs.readFile, true),
	};
	return { ...wrapped, default: wrapped };
});

const T0 = 1_800_000_000_000;
const PASSWORD = "correct horse battery";
const HOME = "/home/user";

const cleanup: Array<() => void> = [];
afterEach(() => {
	hang.under = undefined;
	hang.wakes = undefined;
	hang.touched.length = 0;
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
	/** The stacks' folders lie on disk below the test's folder, so their compose files can be written and read. */
	diskStacks?: boolean;
	machines?: WhereDeps["machines"];
	containers?: WhereDeps["containers"];
	/** The helper's time limit for one look; null: the one a real host has. */
	stuckMs?: number | null;
	/** The helper stays behind after its answer (caught in a share that hangs): what follows the header never ends. */
	lingering?: boolean;
}

async function setup(options: Options = {}) {
	const {
		shares = { movies: "mounted", nas: "mounted", private: "mounted" },
		layout = true,
		drives = [],
		shareRoot = "/mnt/neo",
		diskStacks = false,
		lingering = false,
		containers,
		stuckMs = 200,
		machines = {
			list: async () => [
				{ name: "web", disks: ["/srv/vm-disks/web/disk.qcow2"] },
			],
		},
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

	const local = createLocalExecutor({
		root,
		user: "user",
		...(stuckMs === null ? {} : { stuckMs }),
	});
	/** The helper calls, one process each on a real host. */
	const starts: string[] = [];
	const executor: FilesExecutor = {
		async start(request) {
			starts.push(request.op);
			const started = await local.start(request);
			const call =
				lingering && (request.op === "list" || request.op === "resolve")
					? { ...started, body: new PassThrough(), abort: () => {} }
					: started;
			// The mock helper's home is `/`; a real host's is the login user's folder.
			if (request.op !== "home") return call;
			return {
				...call,
				header: call.header.then((header) =>
					header.ok
						? { ok: true, result: { ...header.result, home: HOME } }
						: header,
				),
			};
		},
	};
	const service = new FilesService({
		user: "user",
		maxUploadBytes: 1024,
		executor,
		places: [
			{ id: "shares", label: "Shares", path: "/mnt/neo" },
			{ id: "stacks", label: "Stacks", path: "/srv/stacks" },
			{ id: "images", label: "Images", path: "/var/lib/libvirt/images" },
			{ id: "drives", label: "Drives", path: "/media/neo" },
		],
	});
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
	// as app.ts wires it
	if (storage) service.avoidFrom(() => silentFolders(storage.known() as never));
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
			stacksRoot: diskStacks ? join(root, "projects") : "/srv/stacks",
			stacksState: join(root, "state"),
			loginHome: HOME,
			exists: () => false,
			hostname: () => "neo-host",
		},
		machines,
		...(containers ? { containers } : {}),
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
		starts,
		/** The helper itself, for what the router has no call for. */
		local,
		service,
		where,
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

function addStack(
	t: T,
	name: string,
	id: string,
	extra: Partial<typeof stack.$inferInsert> = {},
) {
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
			...extra,
		})
		.run();
}

const labels = (list: { label: string }[]) => list.map((f) => f.label);
const favorites = async (t: T) => labels((await t.home()).favorites ?? []);
/** What a page sends when the owner takes a favorite out. */
const without = async (t: T, label: string) => {
	const list = (await t.home()).favorites ?? [];
	const found = list.find((f) => f.label === label);
	if (!found) throw new Error(`no favorite ${label}`);
	return { op: "remove" as const, path: found.path };
};
const add = (t: T, ...paths: string[]) =>
	t.caller.files.favorites.change({ op: "add", paths, before: null });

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
			await add(t, "/mnt/neo/movies/Films");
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
		await add(t, "/mnt/neo/movies/Films");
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
		await add(t, "/mnt/neo/gone/x");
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
			assistant.files.placeInfo({ paths: ["/srv/stacks"] }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			assistant.files.favorites.change({ op: "remove", path: HOME }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
});

describe("files.favorites.change", () => {
	test("the order and the list are kept on the server, for every device", async () => {
		const t = await setup();
		t.dir(`${HOME}/scans`);
		await t.caller.files.favorites.change({
			op: "add",
			paths: [`${HOME}/scans`],
			before: HOME,
		});
		for (const name of ["Documents", "Downloads", "Pictures"])
			await t.caller.files.favorites.change(await without(t, name));
		expect(await favorites(t)).toEqual(["scans", "Home"]);
		expect((await t.home()).places.slice(0, 2).map((p) => p.id)).toEqual([
			"fav:0",
			"home",
		]);
		await t.caller.files.favorites.change({
			op: "step",
			path: HOME,
			by: -1,
		});
		expect(await favorites(t)).toEqual(["Home", "scans"]);
	});

	test("two devices that change the list do not lose each other's change", async () => {
		const t = await setup();
		t.dir(`${HOME}/a`);
		t.dir(`${HOME}/b`);
		// both looked at the same list; each then says what was done there
		await Promise.all([
			add(t, `${HOME}/a`),
			add(t, `${HOME}/b`),
			t.caller.files.favorites.change({
				op: "remove",
				path: `${HOME}/Documents`,
			}),
		]);
		expect((await favorites(t)).sort()).toEqual([
			"Downloads",
			"Home",
			"Pictures",
			"a",
			"b",
		]);
	});

	test("one change is one helper call", async () => {
		const t = await setup();
		t.starts.length = 0;
		await add(t, `${HOME}/a`);
		expect(t.starts).toEqual(["home"]);
	});

	test("Home can be moved but not removed; at most 50; unknown keys are refused", async () => {
		const t = await setup();
		await expect(
			t.caller.files.favorites.change({ op: "remove", path: HOME }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			add(t, ...Array.from({ length: 47 }, (_, i) => `${HOME}/f${i}`)),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			t.caller.files.favorites.change({
				op: "remove",
				path: HOME,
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

	test("a home folder that moved is in the list again, and the list can be changed", async () => {
		const t = await setup();
		// stored while the login user's home was another one (a restore onto another account)
		t.db
			.insert(setting)
			.values({
				key: "files.favorites",
				value: {
					favorites: [
						{ path: "/home/old", label: "Home" },
						{ path: `${HOME}/Documents`, label: "Documents" },
					],
					icloudRemoved: false,
				},
				updatedAt: 1,
			})
			.run();
		expect(await favorites(t)).toEqual(["Home", "old", "Documents"]);
		expect((await t.home()).places[0]).toMatchObject({
			id: "home",
			path: HOME,
		});
		await t.caller.files.favorites.change({ op: "remove", path: "/home/old" });
		expect(await favorites(t)).toEqual(["Home", "Documents"]);
	});

	test("iCloud Drive joins by itself when it arrives, also after the favorites were changed", async () => {
		const t = await setup();
		await t.caller.files.favorites.change(await without(t, "Downloads"));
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
		await t.caller.files.favorites.change(await without(t, "iCloud Drive"));
		expect(await favorites(t)).not.toContain("iCloud Drive");
		// and after later changes
		await t.caller.files.favorites.change(await without(t, "Documents"));
		expect(await favorites(t)).not.toContain("iCloud Drive");
	});

	test("a change from a page that never saw iCloud Drive removes nothing", async () => {
		const t = await setup();
		await t.home();
		icloud(t);
		await t.caller.files.favorites.change({ op: "step", path: HOME, by: 1 });
		expect(await favorites(t)).toEqual([
			"Documents",
			"Home",
			"Downloads",
			"Pictures",
			"iCloud Drive",
		]);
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

	/** Who is named for these paths, as `type name`. */
	const users = async (t: T, ...paths: string[]) =>
		(await t.caller.files.placeInfo({ paths })).users.map(
			(u) => `${u.type} ${u.name}`,
		);

	test("placeInfo: a stack folder, and the folder above the stacks", async () => {
		const t = await setup();
		seed(t);
		expect(
			await t.caller.files.placeInfo({ paths: ["/srv/stacks/immich"] }),
		).toEqual({
			items: [
				{
					path: "/srv/stacks/immich",
					real: "/srv/stacks/immich",
					kind: "apps",
				},
			],
			users: [{ type: "stack", name: "immich", path: "/srv/stacks/immich" }],
			unchecked: false,
		});
		expect(await users(t, "/srv/stacks")).toEqual([
			"stack immich",
			"stack jellyfin",
		]);
	});

	test("placeInfo: an iCloud target, a system folder, a plain home folder", async () => {
		const t = await setup();
		seed(t);
		expect(await users(t, `${HOME}/iCloud Drive/a`)).toEqual(["icloud iCloud"]);
		expect(await t.caller.files.placeInfo({ paths: ["/etc"] })).toMatchObject({
			items: [{ kind: "neod" }],
			users: [],
		});
		expect(
			await t.caller.files.placeInfo({ paths: [`${HOME}/Documents`] }),
		).toMatchObject({
			items: [{ kind: "yours" }],
			users: [],
			unchecked: false,
		});
	});

	test("placeInfo names a machine whose disk lies in the folder, also among several paths", async () => {
		const t = await setup();
		expect(await users(t, "/srv/vm-disks")).toEqual(["machine web"]);
		expect(await users(t, `${HOME}/Documents`, "/srv/vm-disks")).toEqual([
			"machine web",
		]);
	});

	test("placeInfo follows the links of the folders on the way", async () => {
		const t = await setup();
		addStack(t, "immich", "aaaaaaaaaaaa");
		t.dir("/srv/stacks/immich");
		symlinkSync("../../srv/stacks", join(t.root, HOME, "apps"));
		const answer = await t.caller.files.placeInfo({
			paths: [`${HOME}/apps/immich`],
		});
		expect(answer.items).toEqual([
			{
				path: `${HOME}/apps/immich`,
				real: "/srv/stacks/immich",
				kind: "apps",
			},
		]);
		expect(answer.users.map((u) => u.name)).toEqual(["immich"]);
		// a change of the link itself does not touch what it points at
		expect(await users(t, `${HOME}/apps`)).toEqual([]);
	});

	test("placeInfo follows the links of the folders in use as well", async () => {
		const t = await setup();
		addStack(t, "immich", "aaaaaaaaaaaa");
		t.dir("/mnt/neo/movies/immich");
		symlinkSync(
			"../../mnt/neo/movies/immich",
			join(t.root, "srv/stacks/immich"),
		);
		expect(await users(t, "/mnt/neo/movies/immich")).toEqual(["stack immich"]);
	});

	test("a path with blanks, and a git stack's compose file, are named", async () => {
		const t = await setup({ diskStacks: true });
		addStack(t, "media", "cccccccccccc");
		addStack(t, "site", "dddddddddddd", {
			sourceKind: "git",
			source: {
				kind: "git",
				url: "https://example.com/r.git",
				branch: "main",
				composePath: "compose.yaml",
				auth: "none",
				allowLan: false,
			} as never,
		});
		for (const [name, bind] of [
			["media", "/srv/My Films:/films"],
			["site", "/srv/www:/www"],
		] as const) {
			t.dir(`/projects/${name}`);
			writeFileSync(
				join(t.root, "projects", name, "compose.yaml"),
				`services:\n  app:\n    volumes:\n      - "${bind}"\n`,
			);
		}
		expect(await users(t, "/srv/My Films")).toEqual(["stack media"]);
		expect(await users(t, "/srv/www")).toEqual(["stack site"]);
		// the mock host keeps the stacks elsewhere than Files shows them: the folders are named as Files shows them
		expect(await users(t, "/srv/stacks/media")).toEqual(["stack media"]);
		expect((await t.home()).managed?.map((m) => m.path)).toContain(
			"/srv/stacks/site",
		);
	});

	test("a stack of the second computer is named as one, and only for a share", async () => {
		const t = await setup({ diskStacks: true });
		addStack(t, "far", "eeeeeeeeeeee", { box: "box-0a1b2c3d" });
		t.dir("/projects/far");
		writeFileSync(
			join(t.root, "projects/far/compose.yaml"),
			"services:\n  app:\n    volumes:\n      - /mnt/neo/movies/Films:/films\n      - /srv/far:/far\n",
		);
		const answer = await t.caller.files.placeInfo({
			paths: ["/mnt/neo/movies/Films"],
		});
		expect(answer.users).toEqual([
			{
				type: "stack",
				name: "far",
				path: "/mnt/neo/movies/Films",
				second: true,
			},
		]);
		// a folder of the other computer is not a folder of this one
		expect(await users(t, "/srv/far")).toEqual([]);
		const managed = (await t.home()).managed ?? [];
		expect(managed.find((m) => m.path === "/mnt/neo/movies/Films")?.text).toBe(
			"The stack “far” on the second computer uses this folder.",
		);
	});

	test("a compose file that is not read leaves the answer unchecked", async () => {
		const t = await setup({ diskStacks: true });
		addStack(t, "media", "cccccccccccc");
		t.dir("/projects/media");
		symlinkSync("/etc/hosts", join(t.root, "projects/media/compose.yaml"));
		expect(
			await t.caller.files.placeInfo({ paths: [`${HOME}/Documents`] }),
		).toMatchObject({ unchecked: true });
	});

	test.each([
		["fail", () => Promise.reject(new Error("libvirt is away"))],
		["never answer", () => new Promise<never>(() => {})],
	])(
		"machines that %s leave the answer unchecked",
		async (_how, list) => {
			const t = await setup({ machines: { list } });
			addStack(t, "immich", "aaaaaaaaaaaa");
			const answer = await t.caller.files.placeInfo({
				paths: ["/srv/stacks/immich"],
			});
			expect(answer.unchecked).toBe(true);
			expect(answer.users.map((u) => u.name)).toEqual(["immich"]);
		},
		10_000,
	);
});

test("a listing and `resolve` are answered by their header, also while the helper stays behind", async () => {
	const t = await setup({ lingering: true });
	const home = await t.home();
	expect(place(home, `${HOME}/Documents`, "favorites").available).toBe(true);
	expect(
		(await t.caller.files.list({ path: HOME })).entries.map((e) => e.name),
	).toContain("Documents");
});

test("a share somebody disconnected cannot hang: its empty folder is not refused", async () => {
	const t = await setup({
		shares: { movies: "unmounted", nas: "mounted", private: "mounted" },
	});
	t.dir("/mnt/neo/movies");
	expect(
		(await t.caller.files.list({ path: "/mnt/neo/movies" })).entries,
	).toEqual([]);
});

describe("how many helper calls", () => {
	test("opening looks at every favorite in one, and asks for the home folder once", async () => {
		const t = await setup();
		t.starts.length = 0;
		t.stats.length = 0;
		await t.home();
		// `home()` of the file service: the home folder, its four places, and the drives
		expect(t.starts).toEqual([
			"home",
			"stat",
			"stat",
			"stat",
			"stat",
			"stat",
			"stat",
			"list",
			"resolve",
		]);
		expect(t.stats).toEqual([]);
	});

	test("the question before a change takes two, and looks at no place", async () => {
		const t = await setup();
		addStack(t, "immich", "aaaaaaaaaaaa");
		t.starts.length = 0;
		await t.caller.files.placeInfo({ paths: ["/srv/stacks/immich"] });
		expect(t.starts).toEqual(["home", "resolve"]);
	});
});

describe.each([
	["is reported as not answering", "stalled" as const],
	["stopped answering just now", "mounted" as const],
])("a share that %s, with calls that never return", (_what, state) => {
	const reported = state === "stalled";
	/** `~/Pictures` is a link into the share, as after a move of the pictures to the NAS. */
	async function silent() {
		const t = await setup({
			shares: {
				movies: "mounted",
				nas: "mounted",
				private: "mounted",
				silent: state,
			},
		});
		t.dir("/mnt/neo/movies");
		t.dir("/mnt/neo/nas");
		t.dir("/mnt/neo/silent/Pictures");
		rmSync(join(t.root, HOME, "Pictures"), { recursive: true });
		symlinkSync(
			"../../mnt/neo/silent/Pictures",
			join(t.root, HOME, "Pictures"),
		);
		hang.under = join(realpathSync(t.root), "mnt/neo/silent");
		return t;
	}
	/** While neod knows the share does not answer, nothing of it is asked at all. */
	const untouched = () => {
		if (reported) expect(hang.touched).toEqual([]);
	};

	test("the sidebar answers, and the favorite that leads there says why", async () => {
		const t = await silent();
		const home = await t.home();
		expect(place(home, `${HOME}/Pictures`, "favorites")).toMatchObject({
			available: false,
			reason: reported ? "The NAS does not answer" : "Does not answer",
		});
		expect(place(home, `${HOME}/Documents`, "favorites").available).toBe(true);
		expect(home.shares).toContainEqual({
			path: "/mnt/neo/silent",
			reason: reported ? "The NAS does not answer" : null,
		});
		untouched();
	});

	test("the folder of the shares is listed", async () => {
		const t = await silent();
		const listing = await t.caller.files.list({ path: "/mnt/neo" });
		expect(listing.entries.map((e) => `${e.name} ${e.type}`).sort()).toEqual([
			"movies dir",
			"nas dir",
			"silent dir",
		]);
		untouched();
	});

	test("the home folder, which holds the link, is listed for completion", async () => {
		const t = await silent();
		const listing = await t.caller.files.list({ path: HOME });
		expect(listing.entries.find((e) => e.name === "Pictures")?.link?.kind).toBe(
			"dir",
		);
		untouched();
	});

	test("the question is answered, and says it could not check", async () => {
		const t = await silent();
		for (const path of [`${HOME}/Pictures/holiday`, "/mnt/neo/silent/x/y"])
			expect(await t.caller.files.placeInfo({ paths: [path] })).toMatchObject({
				unchecked: true,
			});
		// the link itself is a thing of the home folder
		expect(
			await t.caller.files.placeInfo({ paths: [`${HOME}/Pictures`] }),
		).toMatchObject({ unchecked: false });
		untouched();
	});

	test.runIf(reported)(
		"an upload over a link into the share is refused",
		async () => {
			const t = await silent();
			symlinkSync(
				"../../mnt/neo/silent/photo.jpg",
				join(t.root, HOME, "photo.jpg"),
			);
			const call = await t.local.start({
				op: "upload",
				dir: HOME,
				name: "photo.jpg",
				size: 0,
				overwrite: true,
				maxBytes: 10,
				avoid: ["/mnt/neo/silent"],
			});
			call.stdin.end();
			expect(await call.header).toMatchObject({
				ok: false,
				message: "The NAS does not answer",
			});
			untouched();
		},
	);

	test.runIf(reported)(
		"a folder behind the link and a walk above the share are refused at once",
		async () => {
			const t = await silent();
			await expect(
				t.caller.files.list({ path: `${HOME}/Pictures` }),
			).rejects.toThrow("The NAS does not answer");
			await expect(
				t.caller.files.list({ path: "/mnt/neo/silent" }),
			).rejects.toThrow("The NAS does not answer");
			await expect(t.caller.files.count({ path: "/mnt" })).rejects.toThrow(
				"A NAS share below this folder does not answer",
			);
			untouched();
		},
	);
});

/** A compose file of a stack below `folder` (a real folder of the test's disk). */
function compose(t: T, folder: string, ...binds: string[]) {
	t.dir(folder);
	writeFileSync(
		join(t.root, folder, "compose.yaml"),
		`services:\n  app:\n    volumes:\n${binds.map((b) => `      - "${b}"\n`).join("")}`,
	);
}

/** A stack of a folder that somebody already had (adopted, or a git stack after "detach"). */
function addDirectoryStack(t: T, name: string, id: string) {
	addStack(t, name, id, {
		sourceKind: "directory",
		source: {
			kind: "directory",
			path: join(t.root, "adopted", name),
			composeFile: "compose.yaml",
		},
	});
}

/** One question as the panel's browser sends it, to a listening server: a request line and a body as large as a real one's. */
async function listening(t: T) {
	const app = fastify({ routerOptions: { maxParamLength: 4096 } });
	await app.register(fastifyTRPCPlugin, {
		prefix: "/trpc",
		trpcOptions: { router: appRouter, createContext: () => t.ctx },
	});
	const url = await app.listen({ host: "127.0.0.1", port: 0 });
	cleanup.push(() => void app.close());
	return (input: unknown) =>
		fetch(`${url}/trpc/files.placeInfo`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(input),
		});
}

/** A container as Docker tells of it: its binds, of this server unless `box` says otherwise. */
const container = (
	name: string,
	sources: string[],
	more: { project?: string; box?: string; type?: "bind" | "volume" } = {},
) => ({
	name,
	project: more.project ?? null,
	box: more.box ?? "local",
	mounts: sources.map((source) => ({
		type: more.type ?? ("bind" as const),
		source,
		target: "/data",
		rw: true,
		volume: null,
	})),
});

describe("who uses a folder: nothing is silently left out", () => {
	const ask = (t: T, path: string) =>
		t.caller.files.placeInfo({ paths: [path] });
	const users = async (t: T, path: string) =>
		(await ask(t, path)).users.map((u) => `${u.type} ${u.name}`);

	test("the binds of a directory stack are read", async () => {
		const t = await setup({ diskStacks: true });
		addDirectoryStack(t, "adopted", "aaaaaaaaaaaa");
		compose(t, "adopted/adopted", "/mnt/neo/movies/upload:/data");
		expect(await users(t, "/mnt/neo/movies/upload")).toEqual(["stack adopted"]);
	});

	test("a bind of a folder of a USB drive is read", async () => {
		const t = await setup({ diskStacks: true });
		addStack(t, "jellyfin", "bbbbbbbbbbbb");
		compose(t, "projects/jellyfin", "/media/neo/STICK/movies:/movies");
		expect(await users(t, "/media/neo/STICK/movies")).toEqual([
			"stack jellyfin",
		]);
	});

	test("a bind of all shares, of all drives or of the homes is read", async () => {
		const t = await setup({ diskStacks: true });
		addStack(t, "arr", "bbbbbbbbbbbb");
		compose(t, "projects/arr", "/mnt/neo:/shares", "/media/neo/:/usb:ro");
		expect(await users(t, "/mnt/neo/movies/Films")).toEqual(["stack arr"]);
		expect(await users(t, "/media/neo/STICK")).toEqual(["stack arr"]);
		expect(await users(t, `${HOME}/Documents`)).toEqual([]);
		compose(t, "projects/arr", "/home:/homes");
		expect(await users(t, `${HOME}/Documents`)).toEqual(["stack arr"]);
	});

	test("a bind made of variables of the .env and of neod's own is read", async () => {
		const t = await setup({ diskStacks: true });
		addStack(t, "media", "cccccccccccc");
		// biome-ignore-start lint/suspicious/noTemplateCurlyInString: Compose variables
		compose(
			t,
			"projects/media",
			"/mnt/neo/${FROM_FILE}:/a",
			"${FROM_NEOD}/music:/b",
		);
		writeFileSync(
			join(t.root, "projects/media/.env"),
			"BASE=movies\nFROM_FILE=${BASE}/Films\n",
		);
		// biome-ignore-end lint/suspicious/noTemplateCurlyInString: Compose variables
		t.db
			.insert(stackEnv)
			.values({
				stackId: "cccccccccccc",
				key: "FROM_NEOD",
				kind: "plain",
				valuePlain: "/mnt/neo/private",
				updatedAt: 1,
			})
			.run();
		expect(await users(t, "/mnt/neo/movies/Films")).toEqual(["stack media"]);
		expect(await users(t, "/mnt/neo/private/music")).toEqual(["stack media"]);
	});

	// biome-ignore-start lint/suspicious/noTemplateCurlyInString: Compose variables
	test.each([
		["a time", "@daily"],
		["a cron line", "*/15 * * * *"],
		["a password", "%Xy7q|>-"],
		["a list mark", "- x"],
	])(
		"%s in the .env that YAML would read as its own does not hide the stack's binds",
		async (_what, value) => {
			const t = await setup({ diskStacks: true });
			addStack(t, "cron", "cccccccccccc");
			t.dir("/projects/cron");
			writeFileSync(
				join(t.root, "projects/cron/compose.yaml"),
				[
					"services:",
					"  app:",
					"    environment:",
					"      SCHEDULE: ${VALUE}",
					"    volumes:",
					"      - ${DATA}/short:/a",
					"      - type: bind",
					"        source: ${LINKED}/long",
					"        target: /b",
					"",
				].join("\n"),
			);
			writeFileSync(
				join(t.root, "projects/cron/.env"),
				`VALUE=${value}\nDATA=/mnt/neo/movies\nLINKED=./linked\n`,
			);
			t.dir("/srv/stacks/cron");
			t.dir("/mnt/neo/private/far/long");
			symlinkSync(
				"../../../mnt/neo/private/far",
				join(t.root, "srv/stacks/cron/linked"),
			);
			const answer = await ask(t, "/mnt/neo/movies/short");
			expect(answer.unchecked).toBe(false);
			expect(answer.users).toContainEqual({
				type: "stack",
				name: "cron",
				path: "/mnt/neo/movies/short",
			});
			// a relative bind is only known from the parsed file
			expect(await users(t, "/mnt/neo/private/far/long")).toEqual([
				"stack cron",
			]);
		},
	);

	test("a compose file that is not YAML leaves the answer unchecked", async () => {
		const t = await setup({ diskStacks: true });
		addStack(t, "media", "cccccccccccc");
		t.dir("/projects/media");
		writeFileSync(
			join(t.root, "projects/media/compose.yaml"),
			"services: [unclosed\n",
		);
		expect((await ask(t, `${HOME}/Documents`)).unchecked).toBe(true);
	});

	test("a value that grows with every line of the .env is not followed to its end", async () => {
		const t = await setup({ diskStacks: true });
		addStack(t, "grows", "cccccccccccc");
		compose(t, "projects/grows", "$V10:/v", "/srv/www:/www");
		const lines = ["V0=0123456789"];
		for (let i = 1; i <= 10; i++)
			lines.push(`V${i}=${`$V${i - 1}`.repeat(10)}`);
		writeFileSync(join(t.root, "projects/grows/.env"), lines.join("\n"));
		expect(await ask(t, "/srv/www")).toMatchObject({
			users: [{ type: "stack", name: "grows" }],
			unchecked: false,
		});
	});

	test("a file with more variables than can be filled in leaves the answer unchecked", async () => {
		const t = await setup({ diskStacks: true });
		addStack(t, "wide", "cccccccccccc");
		compose(t, "projects/wide", "/srv/www:/www");
		writeFileSync(
			join(t.root, "projects/wide/.env"),
			`A=${"x".repeat(4000)}\n${"B=$A\n".repeat(1000)}`,
		);
		expect((await ask(t, "/srv/www")).unchecked).toBe(true);
	});
	// biome-ignore-end lint/suspicious/noTemplateCurlyInString: Compose variables

	test("a relative bind that is a link into a share is read", async () => {
		const t = await setup({ diskStacks: true });
		addStack(t, "media", "cccccccccccc");
		compose(t, "projects/media", "./photos:/photos");
		// the folder as Files shows it
		t.dir("/srv/stacks/media");
		t.dir("/mnt/neo/movies/linked");
		symlinkSync(
			"../../../mnt/neo/movies/linked",
			join(t.root, "srv/stacks/media/photos"),
		);
		expect(await users(t, "/mnt/neo/movies/linked")).toEqual(["stack media"]);
	});

	test("a container neod did not start is named; its system binds and volumes are not", async () => {
		const t = await setup({
			containers: {
				list: async () => [
					container("watchtower", ["/var/run/docker.sock", "/"]),
					container("postgres", ["/srv/pg"], { type: "volume" }),
					container("plex", ["/mnt/neo/movies/Films"]),
				],
			},
		});
		expect(await ask(t, "/mnt/neo/movies")).toMatchObject({
			users: [
				{ type: "container", name: "plex", path: "/mnt/neo/movies/Films" },
			],
			unchecked: false,
		});
		expect(await users(t, "/srv/pg")).toEqual([]);
		expect(await users(t, `${HOME}/Documents`)).toEqual([]);
	});

	test("a container of one of neod's stacks is named as the stack", async () => {
		const t = await setup({
			containers: {
				list: async () => [
					container("immich-server-1", ["/mnt/neo/private/photos"], {
						project: "immich",
					}),
				],
			},
		});
		addStack(t, "immich", "aaaaaaaaaaaa");
		expect(await users(t, "/mnt/neo/private/photos")).toEqual(["stack immich"]);
	});

	test("of a container of the second computer only what it binds of a share counts", async () => {
		const t = await setup({
			containers: {
				list: async () => [
					container("far", ["/mnt/neo/movies/Films", "/srv/far"], {
						box: "box-0a1b2c3d",
					}),
				],
			},
		});
		expect((await ask(t, "/mnt/neo/movies")).users).toEqual([
			{
				type: "container",
				name: "far",
				path: "/mnt/neo/movies/Films",
				second: true,
			},
		]);
		expect(await users(t, "/srv/far")).toEqual([]);
	});

	test("a container started here whose project is called as a stack of the second computer is one of this server", async () => {
		const t = await setup({
			containers: {
				list: async () => [
					container("far-app-1", ["/srv/films"], { project: "far" }),
				],
			},
		});
		addStack(t, "far", "eeeeeeeeeeee", { box: "box-0a1b2c3d" });
		expect(await users(t, "/srv/films")).toEqual(["container far-app-1"]);
	});

	test("a container of the second computer whose project is called as a stack of this server is one of that computer", async () => {
		const t = await setup({
			containers: {
				list: async () => [
					container(
						"immich-server-1",
						["/srv/photos", "/mnt/neo/private/photos"],
						{ project: "immich", box: "box-0a1b2c3d" },
					),
				],
			},
		});
		addStack(t, "immich", "aaaaaaaaaaaa");
		expect(await users(t, "/srv/photos")).toEqual([]);
		expect((await ask(t, "/mnt/neo/private/photos")).users).toEqual([
			{
				type: "container",
				name: "immich-server-1",
				path: "/mnt/neo/private/photos",
				second: true,
			},
		]);
	});

	test("a second computer that takes a few seconds to list its containers is waited for", async () => {
		const t = await setup({
			containers: {
				list: async () => {
					await new Promise((done) => setTimeout(done, 3500));
					return [container("plex", ["/srv/films"])];
				},
			},
		});
		expect(await ask(t, "/srv/films")).toMatchObject({
			users: [{ type: "container", name: "plex" }],
			unchecked: false,
		});
	}, 10_000);

	test("a use that is no path of a file does not spoil the answer for the others", async () => {
		const t = await setup({
			machines: {
				list: async () => [
					{ name: "web", disks: [], paths: ["host-share", "/srv/odd\nname"] },
				],
			},
		});
		expect((await ask(t, `${HOME}/Documents`)).unchecked).toBe(false);
	});

	test("a folder of a folder backup is named when it, or a folder that holds it, is chosen", async () => {
		const t = await setup();
		t.dir("/mnt/neo/movies/Photos");
		symlinkSync("../../mnt/neo/movies/Photos", join(t.root, HOME, "Photos"));
		const letters = `${HOME}/Documents/Letters`;
		t.db
			.insert(backupItem)
			.values({
				id: "folders-1",
				kind: "host-folders",
				name: "My files",
				config: { kind: "host-folders", paths: [letters, `${HOME}/Photos`] },
				createdAt: 1,
				updatedAt: 1,
			})
			.run();
		const named = async (path: string) => (await ask(t, path)).users;
		const use = {
			type: "backup",
			name: "My files",
			path: letters,
			copied: true,
		};
		expect(await named(letters)).toEqual([use]);
		expect(await named(`${HOME}/Documents`)).toEqual([use]);
		// the backup goes on when something inside its folder changes
		expect(await named(`${letters}/2026`)).toEqual([]);
		// where the folder really lies
		expect(await named("/mnt/neo/movies/Photos")).toMatchObject([
			{ name: "My files", copied: true },
		]);
		// the marks stay without it
		expect((await t.home()).managed?.map((m) => m.path)).not.toContain(letters);
	});

	test.each([
		["fails", () => Promise.reject(new Error("docker is away"))],
		["never answers", () => new Promise<never>(() => {})],
	])(
		"a Docker that %s leaves the answer unchecked",
		async (_how, list) => {
			const t = await setup({ containers: { list } });
			expect((await ask(t, `${HOME}/Documents`)).unchecked).toBe(true);
		},
		10_000,
	);

	test("a shared folder or a CD image of a machine is in use itself", async () => {
		const t = await setup({
			machines: {
				list: async () => [
					{
						name: "web",
						disks: [],
						paths: ["/mnt/neo/movies/shared", `${HOME}/Downloads/os.iso`],
					},
				],
			},
		});
		expect(await users(t, "/mnt/neo/movies/shared")).toEqual(["machine web"]);
		expect(await users(t, `${HOME}/Downloads/os.iso`)).toEqual(["machine web"]);
		// not the folder the image lies in: what is beside it is nobody's
		expect(await users(t, `${HOME}/Downloads/other.iso`)).toEqual([]);
	});

	test("a disk of a machine that cannot be placed leaves the answer unchecked", async () => {
		const t = await setup({
			machines: {
				list: async () => [{ name: "web", disks: [], unread: true }],
			},
		});
		expect((await ask(t, `${HOME}/Documents`)).unchecked).toBe(true);
	});

	test("a stack file that is a link inside the stack's folder is read", async () => {
		const t = await setup({ diskStacks: true });
		addStack(t, "site", "dddddddddddd");
		compose(t, "projects/site/deploy", "/srv/www:/www");
		symlinkSync(
			"deploy/compose.yaml",
			join(t.root, "projects/site/compose.yaml"),
		);
		writeFileSync(join(t.root, "projects/site/deploy/env"), "D=/srv/data\n");
		symlinkSync("deploy/env", join(t.root, "projects/site/.env"));
		expect(await ask(t, "/srv/www")).toMatchObject({
			users: [{ type: "stack", name: "site" }],
			unchecked: false,
		});
		expect(await users(t, "/srv/data")).toEqual(["stack site"]);
	});

	test("a folder in use on a share that is off leaves only questions about that share unchecked", async () => {
		const t = await setup({
			shares: { silent: "stalled", movies: "mounted" },
			layout: false,
			containers: {
				list: async () => [container("plex", ["/mnt/neo/silent/films"])],
			},
		});
		const unchecked = async (path: string) => (await ask(t, path)).unchecked;
		for (const path of ["/mnt/neo/silent", "/mnt/neo/silent/x", "/mnt/neo"])
			expect(await unchecked(path), path).toBe(true);
		for (const path of [
			`${HOME}/Documents`,
			"/mnt/neo/movies/Films",
			"/srv/stacks/web",
		])
			expect(await unchecked(path), path).toBe(false);
	});

	test("a share that just stopped answering counts as a whole, also where a folder of it still answers", async () => {
		const t = await setup({
			shares: { movies: "mounted" },
			layout: false,
			containers: {
				list: async () => [container("plex", ["/mnt/neo/movies/films/new"])],
			},
		});
		t.dir("/mnt/neo/movies/films/new");
		t.dir("/mnt/neo/movies/other");
		hang.under = join(realpathSync(t.root), "mnt/neo/movies/films");
		expect((await ask(t, "/mnt/neo/movies/other/x")).unchecked).toBe(true);
		expect((await ask(t, `${HOME}/Documents`)).unchecked).toBe(false);
	});

	test("a folder in use the login user may not look into counts only where it can lie", async () => {
		const t = await setup({
			containers: {
				list: async () => [container("db", [`${HOME}/apps/db/data`])],
			},
		});
		t.dir(`${HOME}/apps/db/data`);
		const closed = join(t.root, HOME, "apps/db");
		chmodSync(closed, 0o000);
		cleanup.push(() => chmodSync(closed, 0o700));
		const unchecked = async (path: string) => (await ask(t, path)).unchecked;
		expect(await unchecked(`${HOME}/apps`)).toBe(true);
		expect(await unchecked(`${HOME}/apps/db/data`)).toBe(true);
		expect(await unchecked(`${HOME}/apps/db/other/x`)).toBe(true);
		expect(await unchecked(`${HOME}/apps/web`)).toBe(false);
		expect(await unchecked(`${HOME}/Documents`)).toBe(false);
	});

	test("a stored backup target that cannot be read leaves the answer unchecked; a share that is gone does not", async () => {
		const t = await setup();
		const target = (value: unknown) =>
			t.db
				.insert(setting)
				.values({ key: "backups.docker", value, updatedAt: 1 })
				.onConflictDoUpdate({ target: setting.key, set: { value } })
				.run();
		t.db
			.insert(nasMount)
			.values({
				name: "kept",
				spec: { name: "kept" },
				purposes: [],
				createdAt: 1,
				updatedAt: 1,
			})
			.run();
		target({ target: "what" });
		expect((await ask(t, `${HOME}/Documents`)).unchecked).toBe(true);
		// the storage service of this test has a path for every name, so the gone share is one `pathOf` refuses
		const deps = await t.where();
		let short = false;
		target({ target: { mount: "removed", folder: "backups" } });
		await folderUses(
			{
				...deps,
				machines: undefined,
				storage: {
					...deps.storage,
					pathOf: (name, rel) => {
						if (name === "removed") throw new Error("no such share");
						return deps.storage.pathOf(name, rel);
					},
				},
			},
			() => {
				short = true;
			},
		);
		expect(short).toBe(false);
	});

	test("no stack file is read from a share that does not answer", async () => {
		const t = await setup({
			shares: { silent: "stalled" },
			layout: false,
			diskStacks: true,
		});
		addStack(t, "media", "cccccccccccc");
		t.dir("/mnt/neo/silent");
		t.dir("/projects/media");
		const share = join(realpathSync(t.root), "mnt/neo/silent");
		writeFileSync(join(share, "compose.yaml"), "services: {}\n");
		symlinkSync(
			join(share, "compose.yaml"),
			join(t.root, "projects/media/compose.yaml"),
		);
		hang.under = share;
		// the test's folder stands for `/`, so the share to be left alone is named by its place below it
		t.service.avoidFrom(() => [share]);
		expect((await ask(t, `${HOME}/Documents`)).unchecked).toBe(true);
		expect(hang.touched).toEqual([]);
	});

	test("a share that is only waking up is waited for", async () => {
		const t = await setup({ stuckMs: null });
		t.dir("/mnt/neo/movies/Films");
		hang.under = join(realpathSync(t.root), "mnt/neo/movies/Films");
		hang.wakes = 2500;
		expect(await t.service.resolve(["/mnt/neo/movies/Films"])).toEqual([
			{ real: "/mnt/neo/movies/Films", type: "dir" },
		]);
		// the look did wait for the mock
		expect(hang.touched).toHaveLength(1);
	}, 10_000);

	test("a thousand chosen files are asked about in one question", async () => {
		const t = await setup();
		const send = await listening(t);
		const paths = Array.from(
			{ length: 1000 },
			(_, i) => `${HOME}/Pictures/IMG_${i}.jpg`,
		);
		const response = await send({ paths });
		expect(response.status).toBe(200);
		const answer = (await response.json()) as {
			result: { data: { items: unknown[] } };
		};
		expect(answer.result.data.items).toHaveLength(1000);
	});
});
