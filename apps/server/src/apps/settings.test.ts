import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import {
	type AppsSettingsDeps,
	assertLocalFolder,
	createAppsSettings,
	DEFAULT_OFFLOAD_DAYS,
	NOT_LOCAL_MESSAGE,
	probeAppFolder,
	readAppsSettings,
} from "./settings.js";

let db: Db;
let probed: string[];
let probeFails: string | null;
let shares: string[];
let stackNames: Set<string>;
beforeEach(() => {
	db = openDb(":memory:");
	runMigrations(db);
	probed = [];
	probeFails = null;
	shares = ["nas", "backup"];
	stackNames = new Set(["jellyfin"]);
});
afterEach(() => db.$client.close());

function make(extra: Partial<AppsSettingsDeps> = {}) {
	return createAppsSettings({
		db,
		clock: () => 1_800_000_000_000,
		stacksRoot: "/opt/stacks",
		mountRoot: "/mnt/neo",
		shares: async () => shares,
		isStackFolder: (name) => stackNames.has(name),
		probe: async (dir) => {
			probed.push(dir);
			if (probeFails) throw new Error(probeFails);
		},
		...extra,
	});
}

describe("apps settings", () => {
	test("the defaults: the default place, no offload share, 7 days", () => {
		expect(readAppsSettings(db)).toEqual({
			root: null,
			offload: { share: null, days: DEFAULT_OFFLOAD_DAYS },
		});
		expect(DEFAULT_OFFLOAD_DAYS).toBe(7);
		expect(make().appsRoot()).toBeNull();
	});

	test("an app folder below the Stacks folder is saved, after the probe", async () => {
		const s = make();
		for (const root of ["/opt/stacks/apps"]) {
			probed.length = 0;
			expect((await s.set({ root })).root).toBe(root);
			expect(probed).toEqual([root]);
			expect(s.appsRoot()).toBe(root);
			expect(readAppsSettings(db).root).toBe(root);
		}
		// back to the default place
		expect((await s.set({ root: null })).root).toBeNull();
		expect(s.appsRoot()).toBeNull();
	});

	test("the default place itself is the default, not a folder of its own", async () => {
		const s = make();
		expect((await s.set({ root: "/opt/stacks/.images" })).root).toBeNull();
	});

	test("refuses a folder that is not allowed, with the reason", async () => {
		const s = make();
		const refused = async (root: string, message: RegExp) =>
			expect(s.set({ root }), root).rejects.toThrow(message);
		await refused("relative/path", /absolute/);
		await refused("/opt/stacks/../etc", /absolute|plain/);
		await refused("/opt/stacks", /below the Stacks folder/);
		await refused("/etc/apps", /below the Stacks folder/);
		// neo's own dot folders (also the default place of the projects: an app there would sit in another build context)
		await refused("/opt/stacks/.images/shop", /neod keeps for itself/);
		await refused("/opt/stacks/.hidden/apps", /neod keeps for itself/);
		// a character the archive jobs' units cannot take
		await refused("/opt/stacks/my apps", /letters, digits/);
		await refused("/opt/stacks/apps#1", /letters, digits/);
		// the NAS is never where an app lives, whatever the share or the depth
		for (const root of [
			"/mnt/neo",
			"/mnt/neo/nas",
			"/mnt/neo/nas/apps",
			"/mnt/neo/backup/x/y",
			"/mnt/neo/unknown/apps",
		])
			await refused(
				root,
				/own disk, not on a NAS share or a network file system/,
			);
		await refused("/opt/stacks/jellyfin/apps", /folder of the stack jellyfin/);
		await refused("/opt/stacks/jellyfin", /folder of the stack jellyfin/);
		expect(probed).toEqual([]);
		expect(readAppsSettings(db).root).toBeNull();
	});

	test("a folder that does not exist or cannot be written is refused with what the probe says, and nothing is saved", async () => {
		const s = make();
		probeFails = "The folder does not exist";
		await expect(s.set({ root: "/opt/stacks/apps" })).rejects.toThrow(
			"The folder does not exist",
		);
		expect(readAppsSettings(db).root).toBeNull();
	});

	test("the offload share must be a configured share, the days 0 to 365 (0 is never)", async () => {
		const s = make();
		expect(
			(await s.set({ offload: { share: "nas", days: 14 } })).offload,
		).toEqual({ share: "nas", days: 14 });
		expect(
			(await s.set({ offload: { share: "nas", days: 0 } })).offload.days,
		).toBe(0);
		expect(
			(await s.set({ offload: { share: "nas", days: 365 } })).offload.days,
		).toBe(365);
		await expect(
			s.set({ offload: { share: "nope", days: 7 } }),
		).rejects.toThrow(/not a NAS share of neo/);
		for (const days of [-1, 366, 1.5, Number.NaN])
			await expect(s.set({ offload: { share: "nas", days } })).rejects.toThrow(
				/days/,
			);
		// off
		expect(
			(await s.set({ offload: { share: null, days: 7 } })).offload.share,
		).toBeNull();
		expect(readAppsSettings(db).offload).toEqual({ share: null, days: 7 });
	});

	test("one setting does not touch the other, and a stored value that no longer validates falls back", async () => {
		const s = make();
		await s.set({ offload: { share: "nas", days: 3 } });
		await s.set({ root: "/opt/stacks/apps" });
		expect(readAppsSettings(db)).toEqual({
			root: "/opt/stacks/apps",
			offload: { share: "nas", days: 3 },
		});
		db.$client
			.prepare("update setting set value = ? where key = 'apps.offload'")
			.run(JSON.stringify({ share: 5, days: "x" }));
		expect(readAppsSettings(db).offload).toEqual({ share: null, days: 7 });
	});
});

describe("probeAppFolder", () => {
	test("takes a real, writable folder; refuses a missing one, a file's parent that is a link and a folder it cannot write", async () => {
		const base = realpathSync(mkdtempSync(join(tmpdir(), "neo-probe-")));
		try {
			const real = join(base, "real");
			mkdirSync(real);
			await expect(probeAppFolder(real)).resolves.toBeUndefined();
			await expect(probeAppFolder(join(base, "missing"))).rejects.toThrow(
				/is not a folder/,
			);
			symlinkSync(real, join(base, "link"));
			await expect(probeAppFolder(join(base, "link"))).rejects.toThrow(
				/is not a folder/,
			);
			const sub = join(base, "sub");
			mkdirSync(sub, { mode: 0o500 });
			// root can write anywhere; skip the last case there
			if (process.getuid?.() !== 0)
				await expect(probeAppFolder(sub)).rejects.toThrow(/cannot write/);
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
	});
});

describe("assertLocalFolder (A2-I5)", () => {
	let base: string;
	let mounts: string;
	beforeEach(() => {
		base = realpathSync(mkdtempSync(join(tmpdir(), "neo-local-")));
		mounts = join(base, "mnt", "neo");
		mkdirSync(join(mounts, "nas", "apps"), { recursive: true });
		mkdirSync(join(base, "stacks", "apps"), { recursive: true });
	});
	afterEach(() => rmSync(base, { recursive: true, force: true }));

	test("a folder of the machine's own disk passes, also one that does not exist yet", async () => {
		await assertLocalFolder(join(base, "stacks", "apps"), mounts);
		await assertLocalFolder(join(base, "stacks", "new", "deeper"), mounts);
	});

	test("the NAS mount root and anything below it is refused, with the reason", async () => {
		for (const dir of [
			mounts,
			join(mounts, "nas"),
			join(mounts, "nas", "apps"),
		])
			await expect(assertLocalFolder(dir, mounts), dir).rejects.toThrow(
				NOT_LOCAL_MESSAGE,
			);
	});

	test("a folder that only looks local, a link into the share, is refused", async () => {
		symlinkSync(join(mounts, "nas", "apps"), join(base, "stacks", "linked"));
		await expect(
			assertLocalFolder(join(base, "stacks", "linked"), mounts),
		).rejects.toThrow(/own disk/);
		await expect(
			assertLocalFolder(join(base, "stacks", "linked", "deeper"), mounts),
		).rejects.toThrow(/own disk/);
	});
});
