import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NEO_SELF_RESULT_FILE, NeoSelfSwapResult } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { NeoSelfPaths } from "./paths.js";
import {
	checkStaged,
	preflightSwap,
	type SwapDeps,
	SwapRefused,
	swapIn,
} from "./swap.js";

const ID = "20261215-0230";
let base: string;
let paths: NeoSelfPaths;
let calls: string[][];
let healthy: () => boolean;
let clock: { value: number };
let stopCode: number;

const write = (path: string, text: string, mode = 0o600) => {
	mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
	writeFileSync(path, text, { mode });
};

const staged = (...rest: string[]) =>
	join(paths.stagingRoot, "neo-self", ID, ...rest);

/** The live host: a database with its write-ahead files, the key and its blob, folders with content. */
function live() {
	write(paths.db, "old database");
	write(`${paths.db}-wal`, "old wal");
	write(`${paths.db}-shm`, "old shm");
	write(paths.secretKey, "old key");
	write(`${paths.secretKey}.recovery`, "old blob");
	write(join(paths.stacksRoot, "app", "compose.yaml"), "old compose");
	write(join(paths.stacksState, "app.env"), "old env");
	write(join(paths.wallpaperDir, "old.webp"), "old wallpaper");
}

/** What a restore leaves in the staging folder: the snapshot's tree below `neo-self/`. */
function stage(opts: { recovery?: boolean; config?: boolean } = {}) {
	for (const dir of [
		join(paths.stagingRoot, "neo-self"),
		staged(),
		staged("neo-self"),
	])
		mkdirSync(dir, { recursive: true, mode: 0o700 });
	write(staged("neo-self", "database", "neo.db"), "restored database");
	write(staged("neo-self", "vault-key", "secret.key"), "restored key", 0o644);
	if (opts.recovery !== false)
		write(
			staged("neo-self", "vault-key", "secret.key.recovery"),
			"restored blob",
		);
	if (opts.config !== false)
		write(staged("neo-self", "config", "neo.env"), "NEO_PORT=9999\n");
	write(
		staged("neo-self", "stack-files", "projects", "app", "compose.yaml"),
		"restored compose",
	);
	write(
		staged("neo-self", "stack-files", "projects", "other", "compose.yaml"),
		"restored other",
	);
	write(
		staged("neo-self", "stack-files", "generated", "app.env"),
		"restored env",
	);
	write(
		staged("meta.json"),
		JSON.stringify({
			runId: "run-1",
			startedAt: 5,
			snapshotId: "ab".repeat(8),
			preRestoreCopy: null,
		}),
	);
}

const text = (path: string) => readFileSync(path, "utf8");
const resultFile = () =>
	NeoSelfSwapResult.parse(
		JSON.parse(text(join(paths.restoredRoot, NEO_SELF_RESULT_FILE))),
	);
const before = (...rest: string[]) =>
	join(paths.restoredRoot, `neo-before-${ID}`, ...rest);
/** The folder of root's own that the staged restore is moved into (after neo has stopped), next to the staging folder. */
const swapFolder = () => join(paths.stagingRoot, `.self-restore-${ID}`);

function deps(over: Partial<SwapDeps> = {}): SwapDeps {
	return {
		paths,
		neoUid: process.getuid?.() ?? 0,
		neoGid: process.getgid?.() ?? 0,
		rootUid: process.getuid?.() ?? 0,
		systemctl: async (args) => {
			calls.push(args);
			return { code: args[0] === "stop" ? stopCode : 0 };
		},
		healthy: async () => healthy(),
		sleep: async (ms) => {
			clock.value += ms;
		},
		now: () => clock.value,
		log: () => {},
		settleMs: 0,
		healthWaitMs: 1000,
		healthEveryMs: 100,
		...over,
	};
}

beforeEach(() => {
	base = mkdtempSync(join(tmpdir(), "neo-swap-"));
	const at = (...p: string[]) => join(base, ...p);
	paths = {
		db: at("var", "neo.db"),
		secretKey: at("var", "secret.key"),
		stagingRoot: at("var", "staging"),
		restoredRoot: at("var", "restored"),
		stacksRoot: at("srv", "stacks"),
		stacksState: at("var", "stacks"),
		wallpaperDir: at("var", "desktop", "wallpaper"),
		iconsDir: at("var", "desktop", "icons"),
		notesDir: at("var", "notes"),
		memoryRestoredDir: at("var", "memory-restored"),
		envFile: at("etc", "neo.env"),
	};
	calls = [];
	healthy = () => true;
	clock = { value: 1_000 };
	stopCode = 0;
	live();
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

describe("the swap", () => {
	test("stops neod, puts the restored data in place, keeps what it replaced, starts neod and says so", async () => {
		stage();
		const result = await swapIn(ID, deps());
		expect(result).toMatchObject({ ok: true, healthy: true, stagingId: ID });
		expect(result.meta).toMatchObject({ runId: "run-1" });
		// in place
		expect(text(paths.db)).toBe("restored database");
		expect(text(paths.secretKey)).toBe("restored key");
		expect(text(`${paths.secretKey}.recovery`)).toBe("restored blob");
		expect(statSync(paths.db).mode & 0o777).toBe(0o600);
		expect(statSync(paths.secretKey).mode & 0o777).toBe(0o600);
		expect(text(join(paths.stacksRoot, "app", "compose.yaml"))).toBe(
			"restored compose",
		);
		expect(text(join(paths.stacksRoot, "other", "compose.yaml"))).toBe(
			"restored other",
		);
		expect(text(join(paths.stacksState, "app.env"))).toBe("restored env");
		// the old write-ahead files do not outlive their database
		expect(existsSync(`${paths.db}-wal`)).toBe(false);
		expect(existsSync(`${paths.db}-shm`)).toBe(false);
		// the replaced ones are kept
		expect(text(before("database", "neo.db"))).toBe("old database");
		expect(text(before("database", "neo.db-wal"))).toBe("old wal");
		expect(text(before("vault-key", "secret.key"))).toBe("old key");
		expect(text(before("vault-key", "secret.key.recovery"))).toBe("old blob");
		expect(text(before("stack-projects", "app", "compose.yaml"))).toBe(
			"old compose",
		);
		expect(text(before("stack-generated", "app.env"))).toBe("old env");
		// the host's own configuration is kept to compare, never put in place
		expect(text(before("restored-config", "neo.env"))).toBe("NEO_PORT=9999\n");
		expect(existsSync(paths.envFile)).toBe(false);
		// the folder that held the wallpaper is not in the backup: untouched
		expect(text(join(paths.wallpaperDir, "old.webp"))).toBe("old wallpaper");
		// the result is on disk for the next neo, the staged folder is gone
		expect(resultFile()).toEqual(result);
		expect(existsSync(staged())).toBe(false);
		expect(calls.map((c) => c.join(" "))).toEqual([
			"stop neo.service",
			"start neo.service",
			"start --no-block neo-drop-files.service neo-drop-public.socket neo-power.service",
		]);
		expect(
			statSync(join(paths.restoredRoot, NEO_SELF_RESULT_FILE)).mode & 0o777,
		).toBe(0o644);
	});

	test("a backup without a recovery blob moves the old blob aside, so that no blob is paired with a key it does not belong to", async () => {
		stage({ recovery: false });
		await swapIn(ID, deps());
		expect(existsSync(`${paths.secretKey}.recovery`)).toBe(false);
		expect(text(before("vault-key", "secret.key.recovery"))).toBe("old blob");
	});

	test("the copy of the database taken before the restore stays where it is", async () => {
		stage();
		mkdirSync(before(), { recursive: true, mode: 0o700 });
		writeFileSync(before("pre-restore.db"), "copy");
		const result = await swapIn(ID, deps());
		expect(result.ok).toBe(true);
		expect(text(before("pre-restore.db"))).toBe("copy");
	});

	test("when neod does not answer, every move is undone and the old data is back", async () => {
		stage();
		let started = 0;
		healthy = () => started > 1; // only the second start (after the undo) answers
		const result = await swapIn(
			ID,
			deps({
				systemctl: async (args) => {
					calls.push(args);
					if (args[0] === "start" && args[1] === "neo.service") started += 1;
					return { code: 0 };
				},
			}),
		);
		expect(result).toMatchObject({ ok: false, healthy: true });
		expect(result.message).toContain("previous data is back");
		expect(text(paths.db)).toBe("old database");
		expect(text(`${paths.db}-wal`)).toBe("old wal");
		expect(text(paths.secretKey)).toBe("old key");
		expect(text(`${paths.secretKey}.recovery`)).toBe("old blob");
		expect(text(join(paths.stacksRoot, "app", "compose.yaml"))).toBe(
			"old compose",
		);
		expect(existsSync(join(paths.stacksRoot, "other"))).toBe(false);
		expect(text(join(paths.stacksState, "app.env"))).toBe("old env");
		// the staged copy is no use any more: it went with the swap's own folder, and nothing of it is left for neo to touch
		expect(existsSync(staged())).toBe(false);
		expect(existsSync(swapFolder())).toBe(false);
		expect(resultFile().ok).toBe(false);
		expect(calls.filter((c) => c[0] === "stop")).toHaveLength(2);
	});

	test("when neod does not answer and cannot be stopped again, nothing is removed and nothing is started (RB1-4 m1)", async () => {
		stage();
		let started = 0;
		let stops = 0;
		healthy = () => false;
		const result = await swapIn(
			ID,
			deps({
				systemctl: async (args) => {
					calls.push(args);
					if (args[0] === "start" && args[1] === "neo.service") started += 1;
					if (args[0] === "stop") {
						stops += 1;
						// the first stop works, the second one does not
						return { code: stops === 1 ? 0 : 1 };
					}
					return { code: 0 };
				},
			}),
		);
		expect(result).toMatchObject({ ok: false, healthy: false });
		expect(result.message).toContain("could not be stopped again");
		// the restored data stays where it is: no recursive removal by path beside a neo that may still run
		expect(text(paths.db)).toBe("restored database");
		expect(result.keptAside).not.toBeNull();
		expect(existsSync(before("database"))).toBe(true);
		// the one start was the first one, with the restored data
		expect(started).toBe(1);
		expect(stops).toBe(2);
		expect(resultFile().ok).toBe(false);
	});

	test("a move that fails half way is undone as well", async () => {
		stage();
		let moves = 0;
		const result = await swapIn(
			ID,
			deps({
				rename: (async (from: string, to: string) => {
					moves += 1;
					if (moves === 8) throw new Error("disk is full");
					return rename(from, to);
				}) as typeof rename,
			}),
		);
		expect(result).toMatchObject({ ok: false });
		expect(result.message).toContain("disk is full");
		expect(text(paths.db)).toBe("old database");
		expect(text(paths.secretKey)).toBe("old key");
		expect(text(join(paths.stacksRoot, "app", "compose.yaml"))).toBe(
			"old compose",
		);
	});

	test("moves across file systems copy with owners, modes and links, then delete", async () => {
		stage();
		symlinkSync("compose.yaml", join(paths.stacksRoot, "app", "link"));
		const exdev = (async (_from: string, _to: string) => {
			throw Object.assign(new Error("cross-device"), { code: "EXDEV" });
		}) as unknown as typeof rename;
		const result = await swapIn(ID, deps({ rename: exdev }));
		expect(result.ok).toBe(true);
		expect(text(paths.db)).toBe("restored database");
		expect(text(before("stack-projects", "app", "compose.yaml"))).toBe(
			"old compose",
		);
		expect(readdirSync(before("stack-projects", "app")).sort()).toEqual([
			"compose.yaml",
			"link",
		]);
	});

	test("neod that cannot be stopped changes nothing and is started again", async () => {
		stage();
		stopCode = 1;
		const result = await swapIn(ID, deps());
		expect(result).toMatchObject({ ok: false });
		expect(result.message).toContain("could not be stopped");
		expect(text(paths.db)).toBe("old database");
		expect(calls.map((c) => c[0])).toEqual(["stop", "start", "start"]);
	});

	test("a staged folder that is not neod's is refused before neod is stopped", async () => {
		stage();
		const result = await swapIn(
			ID,
			deps({ neoUid: (process.getuid?.() ?? 0) + 1 }),
		);
		expect(result).toMatchObject({ ok: false, healthy: true, keptAside: null });
		expect(result.message).toContain("nothing was changed");
		expect(result.meta).toMatchObject({ runId: "run-1" });
		expect(calls).toEqual([]);
		expect(text(paths.db)).toBe("old database");
	});

	test("the folder that keeps the replaced data must be free", async () => {
		stage();
		mkdirSync(before(), { recursive: true, mode: 0o700 });
		writeFileSync(before("something"), "x");
		const result = await swapIn(ID, deps());
		expect(result).toMatchObject({ ok: false });
		expect(result.message).toContain("in use");
		expect(calls).toEqual([]);
	});
});

describe("checkStaged refuses what a restore does not leave", () => {
	const d = () => ({
		paths: { stagingRoot: paths.stagingRoot },
		neoUid: process.getuid?.() ?? 0,
	});

	test("a good staged restore passes", async () => {
		stage();
		const ok = await checkStaged(ID, d());
		expect(ok.present.has("database")).toBe(true);
		expect(ok.hasRecovery).toBe(true);
	});

	test.each([
		["a name that is not a staging id", "../../etc"],
		["a name with a slash", "20261215-0230/x"],
		["a name in the wrong shape", "latest"],
	])("%s", async (_what, id) => {
		stage();
		await expect(checkStaged(id, d())).rejects.toBeInstanceOf(SwapRefused);
	});

	test("a staged folder that is a link", async () => {
		stage();
		const elsewhere = join(base, "elsewhere");
		mkdirSync(elsewhere, { recursive: true });
		rmSync(staged(), { recursive: true });
		symlinkSync(elsewhere, staged());
		await expect(checkStaged(ID, d())).rejects.toThrow("not a plain folder");
	});

	test("the restored tree inside it being a link", async () => {
		stage();
		const elsewhere = join(base, "elsewhere");
		mkdirSync(join(elsewhere, "database"), { recursive: true });
		writeFileSync(join(elsewhere, "database", "neo.db"), "x");
		rmSync(staged("neo-self"), { recursive: true });
		symlinkSync(elsewhere, staged("neo-self"));
		await expect(checkStaged(ID, d())).rejects.toThrow("not a plain folder");
	});

	test("a database that is a link", async () => {
		stage();
		rmSync(staged("neo-self", "database", "neo.db"));
		symlinkSync(paths.db, staged("neo-self", "database", "neo.db"));
		await expect(checkStaged(ID, d())).rejects.toThrow("database");
	});

	test("a part that is a link to a folder", async () => {
		stage();
		rmSync(staged("neo-self", "stack-files", "projects"), { recursive: true });
		symlinkSync("/etc", staged("neo-self", "stack-files", "projects"));
		await expect(checkStaged(ID, d())).rejects.toThrow("not a folder");
	});

	test("a folder owned by somebody else", async () => {
		stage();
		await expect(
			checkStaged(ID, { ...d(), neoUid: d().neoUid + 1 }),
		).rejects.toThrow("not neod's");
	});

	test("a folder others can write", async () => {
		stage();
		const { chmodSync } = await import("node:fs");
		chmodSync(staged(), 0o770);
		await expect(checkStaged(ID, d())).rejects.toThrow("not owned by neod");
	});

	test("a restore without a database or without the vault key", async () => {
		stage();
		rmSync(staged("neo-self", "database"), { recursive: true });
		await expect(checkStaged(ID, d())).rejects.toThrow("no database");
		stage();
		rmSync(staged("neo-self", "vault-key"), { recursive: true });
		await expect(checkStaged(ID, d())).rejects.toThrow("no vault key");
	});
});

describe("the swap never follows a link that neod can plant", () => {
	// neo owns /var/lib/neo, so it can put a link where root will look: the restored folder, the result's partial file, a staged
	// folder during the pause. Root must neither write nor change anything outside the places of the swap because of one.
	const victim = () => join(base, "victim");
	const precious = () => join(victim(), "precious.txt");
	beforeEach(() => {
		mkdirSync(victim(), { recursive: true, mode: 0o750 });
		writeFileSync(precious(), "precious", { mode: 0o600 });
	});
	const untouched = () => {
		expect(readdirSync(victim())).toEqual(["precious.txt"]);
		expect(text(precious())).toBe("precious");
		expect(statSync(precious()).mode & 0o777).toBe(0o600);
		expect(statSync(victim()).mode & 0o777).toBe(0o750);
	};

	test("a restored folder that is a link is refused: nothing is made, changed or written behind it", async () => {
		stage();
		symlinkSync(victim(), paths.restoredRoot);
		const result = await swapIn(ID, deps());
		expect(result).toMatchObject({ ok: false });
		expect(result.message).toMatch(/not a plain folder/);
		untouched();
		expect(calls).toEqual([]);
		expect(text(paths.db)).toBe("old database");
	});

	test("a link planted as the result's partial file is not written through", async () => {
		stage();
		mkdirSync(paths.restoredRoot, { recursive: true, mode: 0o700 });
		symlinkSync(
			precious(),
			join(paths.restoredRoot, `${NEO_SELF_RESULT_FILE}.partial`),
		);
		const result = await swapIn(ID, deps());
		expect(result.ok).toBe(true);
		untouched();
		expect(resultFile()).toEqual(result);
		expect(
			lstatSync(join(paths.restoredRoot, NEO_SELF_RESULT_FILE)).isFile(),
		).toBe(true);
	});

	test("a staged tree that neod swaps for a link during the pause is refused once neod is stopped, and neod is started again", async () => {
		stage();
		let swapped = false;
		const result = await swapIn(
			ID,
			deps({
				settleMs: 3000,
				sleep: async (ms) => {
					clock.value += ms;
					if (swapped) return;
					swapped = true;
					rmSync(staged("neo-self", "stack-files", "projects"), {
						recursive: true,
					});
					symlinkSync(victim(), staged("neo-self", "stack-files", "projects"));
				},
			}),
		);
		expect(result).toMatchObject({ ok: false, healthy: true });
		expect(result.message).toContain("nothing was changed");
		untouched();
		expect(text(join(paths.stacksRoot, "app", "compose.yaml"))).toBe(
			"old compose",
		);
		expect(text(paths.db)).toBe("old database");
		expect(calls.map((c) => c[0])).toEqual(["stop", "start", "start"]);
		expect(existsSync(swapFolder())).toBe(false);
	});

	test("the folder that keeps the replaced data swapped for a link during the pause stops the swap before a thing moves, and neod starts again", async () => {
		stage();
		let swapped = false;
		const result = await swapIn(
			ID,
			deps({
				settleMs: 3000,
				sleep: async (ms) => {
					clock.value += ms;
					if (swapped) return;
					swapped = true;
					mkdirSync(paths.restoredRoot, { recursive: true });
					symlinkSync(victim(), before());
				},
			}),
		);
		expect(result).toMatchObject({ ok: false });
		untouched();
		expect(text(paths.db)).toBe("old database");
		expect(text(paths.secretKey)).toBe("old key");
		// neo was stopped and is started again
		expect(calls.map((c) => c.join(" "))).toContain("start neo.service");
	});

	test("a swap folder that does not come out root's is refused, nothing moves and neod is started again", async () => {
		stage();
		const result = await swapIn(
			ID,
			deps({ rootUid: (process.getuid?.() ?? 0) + 1 }),
		);
		expect(result).toMatchObject({ ok: false, healthy: true });
		expect(result.message).toContain("nothing was changed");
		expect(calls.map((c) => c[0])).toEqual(["stop", "start", "start"]);
		expect(text(paths.db)).toBe("old database");
		expect(existsSync(swapFolder())).toBe(false);
	});

	test("the staged folder is moved, once neod is stopped, into a folder only root can enter", async () => {
		stage();
		let mode = 0;
		let stagedThere = true;
		let stopped = false;
		await swapIn(
			ID,
			deps({
				systemctl: async (args) => {
					calls.push(args);
					if (args[0] === "stop") {
						stopped = true;
						// while neo still ran nothing was claimed
						stagedThere = existsSync(staged());
					}
					return { code: 0 };
				},
				rename: (async (from: string, to: string) => {
					if (!mode) mode = statSync(swapFolder()).mode & 0o777;
					return rename(from, to);
				}) as typeof rename,
			}),
		);
		expect(stopped).toBe(true);
		expect(stagedThere).toBe(true);
		expect(mode).toBe(0o700);
		expect(existsSync(swapFolder())).toBe(false);
	});

	test("an old swap folder that a cut-off swap left is cleared before the new one is made", async () => {
		stage();
		mkdirSync(join(swapFolder(), "old"), { recursive: true });
		const result = await swapIn(ID, deps());
		expect(result.ok).toBe(true);
		expect(existsSync(swapFolder())).toBe(false);
	});

	test("a refused claim leaves no copy of the database and the vault key behind", async () => {
		stage();
		// the rename of the claim fails (an exotic layout with a mount point inside the staging folder)
		const result = await swapIn(
			ID,
			deps({
				claimRename: (async () => {
					throw Object.assign(new Error("cross-device"), { code: "EXDEV" });
				}) as unknown as typeof rename,
			}),
		);
		expect(result).toMatchObject({ ok: false, healthy: true, keptAside: null });
		expect(result.message).toContain("nothing was changed");
		expect(result.meta).toMatchObject({ runId: "run-1" });
		expect(existsSync(swapFolder())).toBe(false);
		expect(text(paths.db)).toBe("old database");
		expect(calls.map((c) => c[0])).toEqual(["stop", "start", "start"]);
	});
});

describe("the swap's own folder is gone before neod runs again (neod owns the staging folder and could swap its name)", () => {
	const victim = () => join(base, "victim");
	const precious = () => join(victim(), "precious.txt");
	beforeEach(() => {
		mkdirSync(victim(), { recursive: true, mode: 0o750 });
		writeFileSync(precious(), "precious", { mode: 0o600 });
	});
	const untouched = () => {
		expect(readdirSync(victim())).toEqual(["precious.txt"]);
		expect(text(precious())).toBe("precious");
	};
	const there = (path: string): boolean => {
		try {
			lstatSync(path);
			return true;
		} catch {
			return false;
		}
	};
	/** At every `systemctl start neo.service`: whether anything is at the swap folder's name. */
	let atStart: boolean[];
	/** Whether the swap folder was there while the swap worked (so that "gone" means removed, not never made). */
	let madeIt: boolean;
	let started: number;
	beforeEach(() => {
		atStart = [];
		madeIt = false;
		started = 0;
	});
	const watch = (over: Partial<SwapDeps> = {}): SwapDeps =>
		deps({
			systemctl: async (args) => {
				calls.push(args);
				if (args[0] === "start" && args[1] === "neo.service") {
					started += 1;
					atStart.push(there(swapFolder()));
				}
				return { code: 0 };
			},
			rename: (async (from: string, to: string) => {
				if (there(swapFolder())) madeIt = true;
				return rename(from, to);
			}) as typeof rename,
			...over,
		});

	test("a swap that goes through", async () => {
		stage();
		const result = await swapIn(ID, watch());
		expect(result).toMatchObject({ ok: true, healthy: true });
		expect(madeIt).toBe(true);
		expect(atStart).toEqual([false]);
	});

	test("a swap whose moves fail half way (undone first)", async () => {
		stage();
		let moves = 0;
		const result = await swapIn(
			ID,
			watch({
				rename: (async (from: string, to: string) => {
					if (there(swapFolder())) madeIt = true;
					moves += 1;
					if (moves === 8) throw new Error("disk is full");
					return rename(from, to);
				}) as typeof rename,
			}),
		);
		expect(result).toMatchObject({ ok: false, healthy: true });
		expect(result.message).toContain("previous data is back");
		expect(text(paths.db)).toBe("old database");
		expect(madeIt).toBe(true);
		expect(atStart).toEqual([false]);
	});

	test("a neod that does not answer with the restored data (stopped, undone, started again)", async () => {
		stage();
		healthy = () => started > 1;
		const result = await swapIn(ID, watch());
		expect(result).toMatchObject({ ok: false, healthy: true });
		// the restored data is taken out again although its staged copy is gone already: the undo is clean
		expect(result.message).toContain("previous data is back");
		expect(text(paths.db)).toBe("old database");
		expect(text(paths.secretKey)).toBe("old key");
		expect(existsSync(join(paths.stacksRoot, "other"))).toBe(false);
		expect(madeIt).toBe(true);
		expect(atStart).toEqual([false, false]);
	});

	test("a claim that is refused after the stop", async () => {
		stage();
		const result = await swapIn(
			ID,
			watch({
				claimRename: (async () => {
					if (there(swapFolder())) madeIt = true;
					throw Object.assign(new Error("cross-device"), { code: "EXDEV" });
				}) as unknown as typeof rename,
			}),
		);
		expect(result).toMatchObject({ ok: false, healthy: true });
		expect(madeIt).toBe(true);
		expect(atStart).toEqual([false]);
	});

	test("a link put in the folder's place is not followed: what it leads to stays as it was", async () => {
		stage();
		const away = join(base, "var", "moved-away");
		const result = await swapIn(
			ID,
			watch({
				log: (line) => {
					// the last moment before the folder is removed
					if (line !== "starting neod with the restored data") return;
					renameSync(swapFolder(), away);
					symlinkSync(victim(), swapFolder());
				},
			}),
		);
		expect(result).toMatchObject({ ok: true, healthy: true });
		untouched();
		expect(lstatSync(swapFolder()).isSymbolicLink()).toBe(true);
	});

	test("another folder put in its place is not the swap's: it is left as it is", async () => {
		stage();
		const away = join(base, "var", "moved-away");
		const result = await swapIn(
			ID,
			watch({
				log: (line) => {
					if (line !== "starting neod with the restored data") return;
					renameSync(swapFolder(), away);
					mkdirSync(swapFolder(), { mode: 0o700 });
					writeFileSync(join(swapFolder(), "keep.txt"), "keep");
				},
			}),
		);
		expect(result).toMatchObject({ ok: true, healthy: true });
		expect(text(join(swapFolder(), "keep.txt"))).toBe("keep");
	});

	test("a link that waits at the folder's name before the swap is removed itself, never followed", async () => {
		stage();
		symlinkSync(victim(), swapFolder());
		const result = await swapIn(ID, watch());
		expect(result).toMatchObject({ ok: true, healthy: true });
		untouched();
		expect(there(swapFolder())).toBe(false);
	});
});

describe("a host whose neod folder is a bind mount (state encryption)", () => {
	// /var/lib/neo (with the staging and restored folders, the database and the key) is a bind mount of the encrypted volume and
	// /srv/stacks another one: a rename between two mounts fails with EXDEV even on one file system. Here `var` is the first mount
	// and `srv` the second; a folder anywhere else (the old default, /var/lib/neo-self-restore) is a third one.
	const mountOf = (path: string): string => {
		for (const mount of ["var", "srv"])
			if (path.startsWith(join(base, mount, "")) || path === join(base, mount))
				return mount;
		return "root";
	};
	const perMount = (async (from: string, to: string) => {
		if (mountOf(from) !== mountOf(to))
			throw Object.assign(new Error("cross-device"), { code: "EXDEV" });
		return rename(from, to);
	}) as unknown as typeof rename;

	test("the restore goes through: the private folder is on the staging folder's own mount", async () => {
		stage();
		const result = await swapIn(
			ID,
			deps({ rename: perMount, claimRename: perMount }),
		);
		expect(result).toMatchObject({ ok: true, healthy: true });
		expect(text(paths.db)).toBe("restored database");
		// the stack folders are on the other mount: copied, then deleted
		expect(text(join(paths.stacksRoot, "app", "compose.yaml"))).toBe(
			"restored compose",
		);
		expect(text(before("stack-projects", "app", "compose.yaml"))).toBe(
			"old compose",
		);
		expect(existsSync(swapFolder())).toBe(false);
	});
});

describe("the checks that come before neod is stopped", () => {
	const d = () => ({
		paths: { stagingRoot: paths.stagingRoot, restoredRoot: paths.restoredRoot },
		neoUid: process.getuid?.() ?? 0,
		rootUid: process.getuid?.() ?? 0,
	});

	test("a good staged restore passes and nothing is made", async () => {
		stage();
		const ok = await preflightSwap(ID, d());
		expect(ok.present.has("database")).toBe(true);
		expect(existsSync(swapFolder())).toBe(false);
		expect(existsSync(before())).toBe(false);
	});

	test("a staged restore that is not neod's, a folder in use and a restored folder that is a link are refused", async () => {
		stage();
		await expect(
			preflightSwap(ID, { ...d(), neoUid: d().neoUid + 1 }),
		).rejects.toBeInstanceOf(SwapRefused);
		mkdirSync(before(), { recursive: true, mode: 0o700 });
		writeFileSync(before("something"), "x");
		await expect(preflightSwap(ID, d())).rejects.toThrow("in use");
		rmSync(paths.restoredRoot, { recursive: true });
		symlinkSync(join(base, "var"), paths.restoredRoot);
		await expect(preflightSwap(ID, d())).rejects.toThrow("not a plain folder");
	});
});
