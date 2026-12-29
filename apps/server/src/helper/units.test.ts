import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { RunChild } from "./limits.js";
import {
	assertAnchored,
	createUnitStore,
	UNIT_MARKER,
	type UnitStore,
} from "./units.js";

let dir: string;
let calls: string[][];
beforeEach(() => {
	dir = realpathSync(mkdtempSync(join(tmpdir(), "neo-helper-units-")));
	calls = [];
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const run: RunChild = async (call) => {
	calls.push(call.args.filter((a) => !a.startsWith("--no-")));
	return { code: 0, stdout: "" };
};

const ALLOW = [/^mnt-neo-[a-z][a-z0-9]{0,30}\.mount$/];
const make = (over: Partial<Parameters<typeof createUnitStore>[0]> = {}) =>
	createUnitStore({ dir, allow: ALLOW, run, ...over });
const GOOD = `${UNIT_MARKER}\n[Mount]\nWhat=a:/b\n`;

describe("unit names", () => {
	test.each([
		"../etc/passwd",
		"mnt-neo-a.service",
		"mnt-neo-a.mount\n",
		"mnt-neo-a.mount/../x",
		"mnt-neo-A.mount",
		"mnt-neo-.mount",
		"mnt-neo-a-b.mount",
		"/etc/systemd/system/mnt-neo-a.mount",
		"xmnt-neo-a.mount",
		`mnt-neo-${"a".repeat(40)}.mount`,
		"",
	])(
		"a unit name outside the module's allow-list is refused: %j",
		async (name) => {
			const store = make();
			await expect(store.writeOwnedUnit(name, GOOD)).rejects.toMatchObject({
				code: "INVALID",
			});
			await expect(store.removeOwnedUnit(name)).rejects.toMatchObject({
				code: "INVALID",
			});
			await expect(store.readOwnedUnit(name)).rejects.toMatchObject({
				code: "INVALID",
			});
			await expect(store.enableNow(name)).rejects.toMatchObject({
				code: "INVALID",
			});
			await expect(store.disableNow(name)).rejects.toMatchObject({
				code: "INVALID",
			});
			await expect(store.start(name)).rejects.toMatchObject({
				code: "INVALID",
			});
			expect(calls).toEqual([]);
			expect(readdirSync(dir)).toEqual([]);
		},
	);

	test("an allow-list pattern that is not anchored is a bug", () => {
		expect(() => assertAnchored([/mnt-neo-.*\.mount$/])).toThrow(/anchored/);
		expect(() => assertAnchored([/^mnt-neo-.*\.mount/])).toThrow(/anchored/);
		expect(() => createUnitStore({ dir, allow: [/mnt/] })).toThrow(/anchored/);
		expect(() => assertAnchored(ALLOW)).not.toThrow();
	});
});

describe("writing", () => {
	test("a unit is written 0644 whole, with no temp file left, and systemd is reloaded", async () => {
		await make().writeOwnedUnit("mnt-neo-a.mount", GOOD);
		const file = join(dir, "mnt-neo-a.mount");
		expect(readFileSync(file, "utf8")).toBe(GOOD);
		expect(statSync(file).mode & 0o777).toBe(0o644);
		expect(readdirSync(dir)).toEqual(["mnt-neo-a.mount"]);
		expect(calls).toEqual([["daemon-reload"]]);
	});

	test("a unit without the neod marker is refused", async () => {
		const store = make();
		for (const text of [
			"[Mount]\nWhat=a:/b\n",
			`\n${UNIT_MARKER}\n`,
			`x${UNIT_MARKER}\n`,
			`${UNIT_MARKER}`,
			`${UNIT_MARKER}\nWhat=a\0b\n`,
		])
			await expect(
				store.writeOwnedUnit("mnt-neo-a.mount", text),
			).rejects.toMatchObject({ code: "INVALID" });
		expect(readdirSync(dir)).toEqual([]);
	});

	test("a unit that neod did not write is not overwritten", async () => {
		writeFileSync(join(dir, "mnt-neo-a.mount"), "[Mount]\nWhat=mine:/x\n");
		await expect(
			make().writeOwnedUnit("mnt-neo-a.mount", GOOD),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(readFileSync(join(dir, "mnt-neo-a.mount"), "utf8")).toBe(
			"[Mount]\nWhat=mine:/x\n",
		);
		expect(calls).toEqual([]);
		expect(readdirSync(dir)).toEqual(["mnt-neo-a.mount"]);
	});

	test("a unit of ours is replaced", async () => {
		const store = make();
		await store.writeOwnedUnit("mnt-neo-a.mount", GOOD);
		const next = `${UNIT_MARKER}\n[Mount]\nWhat=b:/c\n`;
		await store.writeOwnedUnit("mnt-neo-a.mount", next);
		expect(readFileSync(join(dir, "mnt-neo-a.mount"), "utf8")).toBe(next);
	});

	test("a symlink in place of the unit is refused and its target untouched", async () => {
		const target = join(dir, "elsewhere");
		writeFileSync(target, `${UNIT_MARKER}\nkeep\n`);
		symlinkSync(target, join(dir, "mnt-neo-a.mount"));
		const store = make();
		await expect(
			store.writeOwnedUnit("mnt-neo-a.mount", GOOD),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await expect(
			store.removeOwnedUnit("mnt-neo-a.mount"),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(readFileSync(target, "utf8")).toBe(`${UNIT_MARKER}\nkeep\n`);
	});

	test("a failed write leaves no temp file", async () => {
		const missing = join(dir, "nope");
		await expect(
			make({ dir: missing }).writeOwnedUnit("mnt-neo-a.mount", GOOD),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		expect(existsSync(missing)).toBe(false);
	});

	test("a failing daemon-reload is reported", async () => {
		const failing: RunChild = async () => ({ code: 1, stdout: "" });
		await expect(
			make({ run: failing }).writeOwnedUnit("mnt-neo-a.mount", GOOD),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
	});
});

describe("removing and reading", () => {
	test("only a unit of ours is removed", async () => {
		const store = make();
		await store.writeOwnedUnit("mnt-neo-a.mount", GOOD);
		writeFileSync(join(dir, "mnt-neo-b.mount"), "[Mount]\n");
		calls.length = 0;
		expect(await store.removeOwnedUnit("mnt-neo-a.mount")).toBe(true);
		expect(calls).toEqual([["daemon-reload"]]);
		expect(await store.removeOwnedUnit("mnt-neo-a.mount")).toBe(false);
		await expect(
			store.removeOwnedUnit("mnt-neo-b.mount"),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(readdirSync(dir)).toEqual(["mnt-neo-b.mount"]);
	});

	test("a unit we did not write reads as a conflict, an absent one as null", async () => {
		writeFileSync(join(dir, "mnt-neo-b.mount"), "[Mount]\n");
		const store = make();
		expect(await store.readOwnedUnit("mnt-neo-a.mount")).toBeNull();
		await expect(store.readOwnedUnit("mnt-neo-b.mount")).rejects.toMatchObject({
			code: "CONFLICT",
		});
	});

	test("the list holds only names of the module, sorted", async () => {
		mkdirSync(join(dir, "mnt-neo-c.mount.d"));
		for (const n of ["mnt-neo-b.mount", "mnt-neo-a.mount", "other.service"])
			writeFileSync(join(dir, n), "x");
		expect(await make().listUnits()).toEqual([
			"mnt-neo-a.mount",
			"mnt-neo-b.mount",
		]);
	});
});

describe("systemctl calls", () => {
	test("units are passed after -- and as separate argv elements", async () => {
		const store: UnitStore = make();
		await store.enableNow("mnt-neo-a.mount");
		await store.disableNow("mnt-neo-a.mount");
		await store.start("mnt-neo-a.mount");
		await store.stop(["mnt-neo-a.mount"]);
		expect(calls).toEqual([
			["enable", "--now", "--quiet", "--", "mnt-neo-a.mount"],
			["disable", "--now", "--quiet", "--", "mnt-neo-a.mount"],
			["start", "--", "mnt-neo-a.mount"],
			["stop", "--", "mnt-neo-a.mount"],
		]);
	});

	test("show parses properties and ignores lines without a value", async () => {
		const shown: RunChild = async () => ({
			code: 0,
			stdout: "ActiveState=active\nResult=success\njunk\nSubState=mounted\n",
		});
		expect(
			await make({ run: shown }).show("mnt-neo-a.mount", [
				"ActiveState",
				"SubState",
			]),
		).toEqual({
			ActiveState: "active",
			Result: "success",
			SubState: "mounted",
		});
	});
});

describe("with a persistent folder (the state lock)", () => {
	let persist: string;
	let etc: string;
	beforeEach(() => {
		persist = join(dir, "volume-systemd");
		etc = join(dir, "etc-systemd");
		mkdirSync(persist);
		mkdirSync(etc);
	});
	// `dir` is tmpfs (what systemd loads), `persistDir` the volume; /etc/systemd/system (here `etc`) is never touched.
	const lock = () =>
		make({ dir: join(dir, "run-systemd"), persistDir: persist });
	const runDir = () => join(dir, "run-systemd");
	beforeEach(() => mkdirSync(join(dir, "run-systemd")));

	test("a unit is written to the volume and to tmpfs, and never to /etc/systemd/system", async () => {
		await lock().writeOwnedUnit("mnt-neo-a.mount", GOOD);
		expect(readFileSync(join(persist, "mnt-neo-a.mount"), "utf8")).toBe(GOOD);
		expect(readFileSync(join(runDir(), "mnt-neo-a.mount"), "utf8")).toBe(GOOD);
		expect(readdirSync(etc)).toEqual([]);
		expect(statSync(join(persist, "mnt-neo-a.mount")).mode & 0o777).toBe(0o644);
		expect(calls).toEqual([["daemon-reload"]]);
		// no temporary file is left in either folder
		expect(readdirSync(persist)).toEqual(["mnt-neo-a.mount"]);
		expect(readdirSync(runDir())).toEqual(["mnt-neo-a.mount"]);
	});

	test("read and list come from the volume (tmpfs is empty after a reboot until the unlock copies the units)", async () => {
		const store = lock();
		await store.writeOwnedUnit("mnt-neo-a.mount", GOOD);
		rmSync(join(runDir(), "mnt-neo-a.mount"));
		expect(await store.readOwnedUnit("mnt-neo-a.mount")).toBe(GOOD);
		expect(await store.listUnits()).toEqual(["mnt-neo-a.mount"]);
	});

	test("remove takes the unit from both folders, and a unit that is not ours is left in both", async () => {
		const store = lock();
		await store.writeOwnedUnit("mnt-neo-a.mount", GOOD);
		expect(await store.removeOwnedUnit("mnt-neo-a.mount")).toBe(true);
		expect(readdirSync(persist)).toEqual([]);
		expect(readdirSync(runDir())).toEqual([]);
		writeFileSync(join(persist, "mnt-neo-b.mount"), "[Mount]\nWhat=x\n");
		await expect(
			store.removeOwnedUnit("mnt-neo-b.mount"),
		).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(existsSync(join(persist, "mnt-neo-b.mount"))).toBe(true);
	});

	test("nothing is enabled: enableNow only starts, disableNow only stops (an enable would leave a link with the share's name on the root)", async () => {
		const store = lock();
		await store.enableNow("mnt-neo-a.mount");
		await store.disableNow("mnt-neo-a.mount");
		expect(calls).toEqual([
			["start", "--", "mnt-neo-a.mount"],
			["stop", "--", "mnt-neo-a.mount"],
		]);
		expect(calls.flat()).not.toContain("enable");
		expect(calls.flat()).not.toContain("disable");
	});

	test("without persistDir everything is as before: written to dir, enabled and disabled", async () => {
		const store = make();
		await store.writeOwnedUnit("mnt-neo-a.mount", GOOD);
		await store.enableNow("mnt-neo-a.mount");
		await store.disableNow("mnt-neo-a.mount");
		expect(readFileSync(join(dir, "mnt-neo-a.mount"), "utf8")).toBe(GOOD);
		expect(calls.map((c) => c[0])).toEqual([
			"daemon-reload",
			"enable",
			"disable",
		]);
	});

	test("a write that fails in the volume leaves no unit on tmpfs", async () => {
		const store = make({
			dir: runDir(),
			persistDir: join(dir, "no-such-folder"),
		});
		await expect(
			store.writeOwnedUnit("mnt-neo-a.mount", GOOD),
		).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		expect(readdirSync(runDir())).toEqual([]);
	});
});

describe("drop-ins", () => {
	const NAME = "dev-disk-by\\x2duuid-ab.device.d/50-neo-timeout.conf";
	const allow = [/^dev-disk-by\\x2duuid-ab\.device\.d\/50-neo-timeout\.conf$/];

	test("a drop-in gets its folder, and both go again", async () => {
		const store = make({ allow });
		await store.writeOwnedUnit(NAME, GOOD);
		expect(readFileSync(join(dir, NAME), "utf8")).toBe(GOOD);
		expect(statSync(dirname(join(dir, NAME))).mode & 0o777).toBe(0o755);
		expect(await store.removeOwnedUnit(NAME)).toBe(true);
		expect(readdirSync(dir)).toEqual([]);
	});

	test("a link where the folder goes is refused and nothing is written through it", async () => {
		const elsewhere = join(dir, "elsewhere");
		mkdirSync(elsewhere);
		symlinkSync(elsewhere, dirname(join(dir, NAME)));
		await expect(
			make({ allow }).writeOwnedUnit(NAME, GOOD),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(readdirSync(elsewhere)).toEqual([]);
	});

	test("a folder that holds somebody else's drop-in stays", async () => {
		const store = make({ allow });
		await store.writeOwnedUnit(NAME, GOOD);
		writeFileSync(join(dirname(join(dir, NAME)), "90-mine.conf"), "[Unit]\n");
		await store.removeOwnedUnit(NAME);
		expect(readdirSync(dirname(join(dir, NAME)))).toEqual(["90-mine.conf"]);
	});
});

describe("unitDirs", () => {
	test("without the state lock config the helper writes to /etc/systemd/system, as always; with it to tmpfs and the volume", async () => {
		const { unitDirs } = await import("./limits.js");
		expect(unitDirs(() => false)).toEqual({ unitDir: "/etc/systemd/system" });
		expect(unitDirs((p) => p === "/etc/neo/state-lock.conf")).toEqual({
			unitDir: "/run/systemd/system",
			persistDir: "/srv/neo-state/systemd",
		});
	});

	test("the default mount and Notes deps follow it (and agree with each other)", async () => {
		const { defaultMountDeps } = await import("./mounts.js");
		const { defaultNotesBindDeps } = await import("./notes-bind.js");
		// On a development machine there is no /etc/neo/state-lock.conf
		expect(defaultMountDeps().persistDir).toBeUndefined();
		expect(defaultMountDeps().unitDir).toBe(defaultNotesBindDeps().unitDir);
		expect(defaultMountDeps().persistDir).toBe(
			defaultNotesBindDeps().persistDir,
		);
	});
});
