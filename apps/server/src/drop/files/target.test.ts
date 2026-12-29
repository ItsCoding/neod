import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	DEFAULT_DROP_SETTINGS,
	type DropSettings,
	NeoError,
} from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { FilesServer } from "./server.js";
import { checkStartupIds, ROOT_ID_FILE, STAGING_ID_FILE } from "./startup.js";
import {
	InProcessPlacement,
	runPaths,
	SystemdPlacement,
	TargetResolver,
} from "./target.js";

let dir: string;
let runDir: string;
let settings: DropSettings;
let unit: FakeUnit;
let restarts: number;

/**
 * The unit as systemd runs it: on start it follows the two links, runs the start-up id check against the id folder and serves
 * what the links point at. (It cannot show the namespace; the bind order is checked on a real host, see the report.)
 */
class FakeUnit {
	server?: FilesServer;
	/** When set, a start does nothing (a unit that does not come up). */
	broken = false;
	async start() {
		await this.stop();
		if (this.broken) return;
		const paths = runPaths(runDir);
		const root = readlinkSync(paths.rootLink);
		const staging = readlinkSync(paths.stagingLink);
		await checkStartupIds({ root, staging, idDir: paths.idDir });
		this.server = new FilesServer({ root, staging });
		await this.server.listen(paths.socket);
	}
	async stop() {
		await this.server?.close();
		this.server = undefined;
	}
}

beforeEach(() => {
	dir = realpathSync(mkdtempSync(join(tmpdir(), "neo-tg-")));
	runDir = join(dir, "run");
	mkdirSync(runDir);
	settings = structuredClone(DEFAULT_DROP_SETTINGS);
	unit = new FakeUnit();
	restarts = 0;
});
afterEach(async () => {
	await unit.stop();
	rmSync(dir, { recursive: true, force: true });
});

const resolver = () =>
	new TargetResolver({
		settings: () => settings,
		storage: {
			ensureMounted: async () => {},
			pathOf: (share: string, sub = "") => join(dir, "nas", share, sub),
		},
		localRoot: join(dir, "local"),
		stagingRoot: join(dir, "staging"),
		stateRoot: dir,
		stateLockConf: join(dir, "no-lock"),
		prebootConf: join(dir, "no-preboot"),
	});

const fakeClock = () => {
	const t = { now: 0 };
	return {
		clock: () => t.now,
		sleep: async (ms: number) => {
			t.now += ms;
		},
	};
};

const placement = (
	extra: Partial<ConstructorParameters<typeof SystemdPlacement>[0]> = {},
) =>
	new SystemdPlacement({
		resolver: resolver(),
		runDir,
		restart: async () => {
			restarts++;
			await unit.start();
		},
		...fakeClock(),
		...extra,
	});

const idOf = (path: string) => {
	const info = statSync(path);
	return `${info.dev}:${info.ino}`;
};

describe("SystemdPlacement", () => {
	test("points the unit at the folders, records their ids and restarts it", async () => {
		const placed = await placement().ensure();
		const paths = runPaths(runDir);
		const local = realpathSync(join(dir, "local"));
		const staging = realpathSync(join(dir, "staging"));
		expect(readlinkSync(paths.rootLink)).toBe(local);
		expect(readlinkSync(paths.stagingLink)).toBe(staging);
		expect(lstatSync(paths.rootLink).isSymbolicLink()).toBe(true);
		expect(readFileSync(join(paths.idDir, ROOT_ID_FILE), "utf8")).toBe(
			`${idOf(local)}\n`,
		);
		expect(readFileSync(join(paths.idDir, STAGING_ID_FILE), "utf8")).toBe(
			`${idOf(staging)}\n`,
		);
		expect(statSync(join(paths.idDir, ROOT_ID_FILE)).mode & 0o777).toBe(0o600);
		expect(statSync(paths.socketDir).mode & 0o777).toBe(0o700);
		expect(statSync(paths.idDir).mode & 0o777).toBe(0o700);
		expect(restarts).toBe(1);
		expect(placed.root).toMatchObject({
			kind: "local",
			path: join(dir, "local"),
		});
		// the client reaches the folders the links name
		await placed.client.mkdir("root", "hello");
		expect(existsSync(join(local, "hello"))).toBe(true);
	});

	test("a second call finds it ready and does not restart", async () => {
		const p = placement();
		await p.ensure();
		await p.ensure();
		await Promise.all([p.ensure(), p.ensure(), p.ensure()]);
		expect(restarts).toBe(1);
	});

	test("calls that arrive together provision once", async () => {
		const p = placement();
		await Promise.all([p.ensure(), p.ensure(), p.ensure()]);
		expect(restarts).toBe(1);
	});

	test("a unit that already serves exactly these folders is left alone", async () => {
		const first = placement();
		await first.ensure();
		restarts = 0;
		// neo restarts: a new placement, the same folders, the unit still running
		await placement().ensure();
		expect(restarts).toBe(0);
	});

	test("a new target repoints the links, rewrites the ids and restarts the unit", async () => {
		const p = placement();
		await p.ensure();
		mkdirSync(join(dir, "nas", "media"), { recursive: true });
		settings.target = { kind: "nas", share: "media", subdir: "drop" };
		const placed = await p.ensure();
		const nas = realpathSync(join(dir, "nas", "media", "drop"));
		const paths = runPaths(runDir);
		expect(restarts).toBe(2);
		expect(readlinkSync(paths.rootLink)).toBe(nas);
		expect(readFileSync(join(paths.idDir, ROOT_ID_FILE), "utf8")).toBe(
			`${idOf(nas)}\n`,
		);
		expect(placed.root.kind).toBe("nas");
		await placed.client.mkdir("root", "on-the-nas");
		expect(existsSync(join(nas, "on-the-nas"))).toBe(true);
		expect(existsSync(join(dir, "local", "on-the-nas"))).toBe(false);
	});

	test("a unit that does not come up is 'storage starting', and is not restarted over and over", async () => {
		unit.broken = true;
		const p = placement({ waitMs: 15_000, restartGapMs: 3_000 });
		await expect(p.ensure()).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: "Drop storage is starting",
		});
		expect(restarts).toBeGreaterThanOrEqual(1);
		expect(restarts).toBeLessThanOrEqual(6);
		// when it comes up, the next call works
		unit.broken = false;
		await p.ensure();
		expect(restarts).toBeLessThanOrEqual(7);
	});

	test("a unit that serves other folders than the ones neod expects is restarted", async () => {
		const paths = runPaths(runDir);
		mkdirSync(paths.socketDir, { recursive: true });
		mkdirSync(join(dir, "other-root"));
		mkdirSync(join(dir, "other-staging"));
		unit.server = new FilesServer({
			root: join(dir, "other-root"),
			staging: join(dir, "other-staging"),
		});
		await unit.server.listen(paths.socket);
		await placement().ensure();
		expect(restarts).toBe(1);
	});

	test("a unit that stops is started again by the next call", async () => {
		const p = placement();
		await p.ensure();
		await unit.stop();
		await expect(p.client.stat("root", "")).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		restarts = 0;
		await p.ensure();
		expect(restarts).toBe(1);
		expect(await p.client.exists("root", "")).toBe(true);
	});

	test("a restart that fails is UNAVAILABLE", async () => {
		const p = placement({
			restart: async () => {
				throw new NeoError("UNAVAILABLE", "Could not restart the unit");
			},
		});
		await expect(p.ensure()).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: "Could not restart the unit",
		});
	});

	test("a share that does not answer fails before anything is changed", async () => {
		settings.target = { kind: "nas", share: "media", subdir: "" };
		const refusing = new SystemdPlacement({
			resolver: new TargetResolver({
				settings: () => settings,
				storage: {
					ensureMounted: vi.fn(async () => {
						throw new NeoError(
							"UNAVAILABLE",
							"The NAS share media is not mounted",
						);
					}),
					pathOf: () => "/nowhere",
				},
				localRoot: join(dir, "local"),
				stagingRoot: join(dir, "staging"),
			}),
			runDir,
			restart: async () => {
				restarts++;
			},
		});
		await expect(refusing.ensure()).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		expect(restarts).toBe(0);
		expect(existsSync(runPaths(runDir).rootLink)).toBe(false);
	});
});

describe("InProcessPlacement", () => {
	test("serves the target's folders and follows a target change without a restart", async () => {
		const p = new InProcessPlacement(resolver());
		try {
			const first = await p.ensure();
			await first.client.mkdir("root", "one");
			expect(existsSync(join(dir, "local", "one"))).toBe(true);
			mkdirSync(join(dir, "nas", "media"), { recursive: true });
			settings.target = { kind: "nas", share: "media", subdir: "" };
			const second = await p.ensure();
			expect(second.client).toBe(first.client);
			await second.client.mkdir("root", "two");
			expect(existsSync(join(dir, "nas", "media", "two"))).toBe(true);
		} finally {
			await p.close();
		}
	});

	test("close removes its socket folder and a new call starts again", async () => {
		const p = new InProcessPlacement(resolver());
		await p.ensure();
		await p.close();
		const again = await p.ensure();
		expect(await again.client.exists("root", "")).toBe(true);
		await p.close();
	});
});

describe("the encrypted flag of a local Drop root", () => {
	const PREBOOT = {
		version: 1,
		partUuid: "0f1e2d3c-4b5a-4968-8777-6655443322ff",
		mapper: "neo-root",
		layout: "fresh",
		sshPort: 2222,
		tailscale: "host",
		createdAt: 1766300000000,
	};
	const make = (over: { conf?: string; dev?: (p: string) => number }) =>
		new TargetResolver({
			settings: () => settings,
			storage: {
				ensureMounted: async () => {},
				pathOf: (share: string, sub = "") => join(dir, "nas", share, sub),
			},
			localRoot: join(dir, "local"),
			stagingRoot: join(dir, "staging"),
			// not under the state lock's /var/lib/neo
			stateRoot: join(dir, "elsewhere"),
			stateLockConf: join(dir, "no-lock"),
			prebootConf: over.conf ?? join(dir, "no-preboot"),
			...(over.dev
				? {
						deviceOf: async (p: string) =>
							(over.dev as (p: string) => number)(p),
					}
				: {}),
		});
	const conf = () => {
		const p = join(dir, "preboot.conf");
		writeFileSync(p, JSON.stringify(PREBOOT));
		return p;
	};

	test("on a preboot host a folder on the root file system's device is encrypted", async () => {
		const t = await make({ conf: conf(), dev: () => 7 }).resolve();
		expect(t.root.encrypted).toBe(true);
	});
	test("a folder on another disk is not", async () => {
		const t = await make({
			conf: conf(),
			dev: (p) => (p === "/" ? 7 : 8),
		}).resolve();
		expect(t.root.encrypted).toBe(false);
	});
	test("without preboot.conf the same device means nothing", async () => {
		const t = await make({ dev: () => 7 }).resolve();
		expect(t.root.encrypted).toBe(false);
	});
	test("a broken preboot.conf never claims encryption", async () => {
		const p = join(dir, "broken.conf");
		writeFileSync(p, "{");
		const t = await make({ conf: p, dev: () => 7 }).resolve();
		expect(t.root.encrypted).toBe(false);
	});
	test("a NAS root is never encrypted, preboot or not", async () => {
		mkdirSync(join(dir, "nas", "media"), { recursive: true });
		settings = {
			...settings,
			target: { kind: "nas", share: "media", subdir: "drop" },
		};
		const t = await make({ conf: conf(), dev: () => 7 }).resolve();
		expect(t.root.encrypted).toBe(false);
	});
});

describe("a data disk", () => {
	const mount = () => join(dir, "disk1");
	let away: string | null;
	let since: string;
	const onDisk = () =>
		new TargetResolver({
			settings: () => settings,
			storage: { ensureMounted: async () => {}, pathOf: () => dir },
			disks: {
				async ready() {
					if (away) throw new NeoError("UNAVAILABLE", away);
					return {
						name: "Photos",
						mount: mount(),
						folder: join(mount(), "neod", "drop"),
						encrypted: true,
						since,
					};
				},
			},
			localRoot: join(dir, "local"),
			stagingRoot: join(dir, "staging"),
			stateRoot: dir,
			stateLockConf: join(dir, "no-lock"),
			prebootConf: join(dir, "no-preboot"),
		});
	beforeEach(() => {
		away = null;
		since = "disk1:1";
		mkdirSync(join(mount(), "neod", "drop"), { recursive: true });
		settings = {
			...settings,
			target: { kind: "disk", disk: "disk1", diskId: "a".repeat(32) },
		};
	});

	test("Drop has its own folder there, says whether the disk is encrypted, and stages uploads on the system disk", async () => {
		const found = await onDisk().resolve();
		expect(found).toEqual({
			root: {
				path: join(mount(), "neod", "drop"),
				encrypted: true,
				kind: "disk",
			},
			realRoot: join(mount(), "neod", "drop"),
			staging: join(dir, "staging"),
			since: "disk1:1",
		});
	});

	test("a link in the place of one of its folders is refused, wherever it leads", async () => {
		// UNAVAILABLE is what a guest is told nothing about
		const refused = {
			code: "UNAVAILABLE",
			message: expect.stringContaining("A link is in the way"),
		};
		mkdirSync(join(dir, "elsewhere", "drop"), { recursive: true });
		rmSync(join(mount(), "neod"), { recursive: true });
		symlinkSync(join(dir, "elsewhere"), join(mount(), "neod"));
		await expect(onDisk().resolve()).rejects.toMatchObject(refused);
		rmSync(join(mount(), "neod"));
		mkdirSync(join(mount(), "neod"));
		symlinkSync(join(dir, "elsewhere", "drop"), join(mount(), "neod", "drop"));
		await expect(onDisk().resolve()).rejects.toMatchObject(refused);
	});

	test("a disk that is away is one sentence, and nothing is made in its place", async () => {
		away = "The disk Photos is not connected";
		await expect(onDisk().resolve()).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: away,
		});
		away = null;
		rmSync(mount(), { recursive: true });
		await expect(onDisk().resolve()).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: "Drop cannot get into its folder on the disk Photos",
		});
		expect(existsSync(mount())).toBe(false);
	});

	test("a disk that was away is opened anew, although its folder looks the same", async () => {
		const p = placement({ resolver: onDisk() });
		await p.ensure();
		await p.ensure();
		expect(restarts).toBe(1);
		since = "disk1:2";
		await p.ensure();
		expect(restarts).toBe(2);
	});

	test("lets go also after a restart of neod, when it has not asked for the disk itself yet", async () => {
		const disksRoot = dir;
		await placement({ resolver: onDisk() }).ensure();
		const { rootLink } = runPaths(runDir);
		restarts = 0;
		// neod is new; the process started again with it and has the disk's folder open by the link that is still there
		await unit.start();
		away = "The disk Photos is not connected";
		await placement({ resolver: onDisk(), disksRoot }).letGo();
		expect(readlinkSync(rootLink)).toBe(join(dir, "local"));
		expect(restarts).toBe(1);
	});

	test("a process that has no disk open is left alone, also after a restart of neod", async () => {
		settings.target = { kind: "local" };
		await placement().ensure();
		restarts = 0;
		await placement({ disksRoot: join(dir, "disk1") }).letGo();
		expect(restarts).toBe(0);
	});

	test("a call that was told of the disk before it left does not take it back", async () => {
		const target = onDisk();
		const p = placement({ resolver: target });
		await p.ensure();
		const { rootLink } = runPaths(runDir);
		// the answer comes, and only then the disk leaves
		const resolve = target.resolve.bind(target);
		let known!: () => void;
		const answered = new Promise<void>((r) => {
			known = r;
		});
		let go!: () => void;
		const told = new Promise<void>((r) => {
			go = r;
		});
		vi.spyOn(target, "resolve").mockImplementationOnce(async () => {
			const found = await resolve();
			known();
			await told;
			return { ...found, since: "disk1:2" };
		});
		const late = p.ensure().catch((e: Error) => e.message);
		await answered;
		away = "The disk Photos is not connected";
		const gone = p.letGo();
		go();
		await gone;
		expect(await late).toBe(away);
		expect(readlinkSync(rootLink)).toBe(join(dir, "local"));
	});

	test("nor one that asks while the process is pointed elsewhere", async () => {
		const target = onDisk();
		let asked: Promise<unknown> | undefined;
		const p = placement({
			resolver: target,
			restart: async () => {
				if (away) asked ??= p.ensure().catch((e: Error) => e.message);
				await unit.start();
			},
		});
		await p.ensure();
		away = "The disk Photos is not connected";
		await p.letGo();
		expect(await asked).toBe(away);
		expect(readlinkSync(runPaths(runDir).rootLink)).toBe(join(dir, "local"));
	});

	test("lets go of the disk: the file process looks at the local folder until the disk is back", async () => {
		const p = placement({ resolver: onDisk() });
		await p.letGo();
		expect(restarts).toBe(0);
		await p.ensure();
		const { rootLink } = runPaths(runDir);
		expect(readlinkSync(rootLink)).toBe(join(mount(), "neod", "drop"));
		away = "The disk Photos is not connected";
		await p.letGo();
		expect(readlinkSync(rootLink)).toBe(join(dir, "local"));
		await p.letGo();
		expect(restarts).toBe(2);
		await expect(p.ensure()).rejects.toThrow(away);
		away = null;
		await p.ensure();
		expect(readlinkSync(rootLink)).toBe(join(mount(), "neod", "drop"));
	});
});
