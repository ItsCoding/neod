import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	readlinkSync,
	writeFileSync,
} from "node:fs";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	calls,
	KEY_ID,
	NEW,
	OLD,
	p,
	RUN,
	releases,
	setup,
	sh,
	staged,
	status,
	teardown,
} from "./neo-update-harness.js";

// install/update/recover.sh: at boot, before neo.service, it finishes or undoes a run that a restart of the host cut off.
// It never runs an installer and never starts or waits for neo.service (it is ordered before it).

beforeEach(setup);
afterEach(teardown);

function interrupted(fields: Record<string, unknown>, mode = 0o644) {
	writeFileSync(
		p("root/status.json"),
		`${JSON.stringify({
			runId: RUN,
			kind: "update",
			state: "running",
			exitCode: null,
			version: NEW,
			message: null,
			at: 1_700_000_000_000,
			from: OLD,
			fromMigrations: 28,
			toMigrations: 30,
			channel: "release",
			keyId: KEY_ID,
			...fields,
		})}\n`,
	);
	chmodSync(p("root/status.json"), mode);
}

function oldCopy() {
	mkdirSync(p(`state/backup-pre-upgrade/20270101T000000Z-${OLD}`), {
		recursive: true,
	});
	writeFileSync(
		p(`state/backup-pre-upgrade/20270101T000000Z-${OLD}/neo.db`),
		"old data",
	);
	writeFileSync(p("state/neo.db"), "new data");
}

describe("recover.sh", () => {
	test("an update whose release was already switched to is undone, before neod starts", () => {
		releases(NEW);
		oldCopy();
		interrupted({});
		const r = sh("recover.sh", []);
		expect(r.status, r.stderr + r.stdout).toBe(0);
		expect(readlinkSync(p("opt/current"))).toBe(`releases/${OLD}`);
		// migrations 28 -> 30: the database goes back too
		expect(readFileSync(p("state/neo.db"), "utf8")).toBe("old data");
		expect(status()).toMatchObject({
			kind: "update",
			state: "rolled-back",
			version: NEW,
			from: OLD,
			reason: "interrupted by a restart of the host",
		});
		// neo.service is ordered after this unit: nothing here starts, stops or waits for it
		expect(calls().filter((c) => /neo\.service/.test(c))).toEqual([]);
		expect(calls().filter((c) => c.startsWith("curl"))).toEqual([]);
	});

	test("without new migrations the database is left alone", () => {
		releases(NEW);
		writeFileSync(p("state/neo.db"), "data");
		interrupted({ fromMigrations: 30 });
		sh("recover.sh", []);
		expect(readFileSync(p("state/neo.db"), "utf8")).toBe("data");
		expect(status().state).toBe("rolled-back");
	});

	test("an update that did not reach the switch is failed, nothing was changed", () => {
		releases(OLD, [OLD]);
		interrupted({ state: "starting" });
		const r = sh("recover.sh", []);
		expect(r.status).toBe(0);
		expect(readlinkSync(p("opt/current"))).toBe(`releases/${OLD}`);
		expect(status()).toMatchObject({
			state: "failed",
			reason: "interrupted before the switch; nothing was changed",
		});
	});

	test("a restart in the middle of the automatic undo, after the switch back: rolled back, not 'nothing was changed' (N3a)", () => {
		releases(OLD, [OLD, NEW]);
		writeFileSync(p("state/neo.db"), "restored");
		// the marker update_undo writes before it calls rollback.sh; the status still says `running`
		writeFileSync(p("root/undoing"), `${RUN}\n`);
		interrupted({});
		const r = sh("recover.sh", []);
		expect(r.status, r.stderr + r.stdout).toBe(0);
		expect(readlinkSync(p("opt/current"))).toBe(`releases/${OLD}`);
		expect(status()).toMatchObject({
			state: "rolled-back",
			version: NEW,
			from: OLD,
			reason: "interrupted by a restart during the undo",
			message: `The update was undone and ${OLD} is running again`,
		});
		expect(readFileSync(p("state/neo.db"), "utf8")).toBe("restored");
		expect(existsSync(p("root/undoing"))).toBe(false);
		expect(calls()).toEqual([]);
	});

	test("the old release is current but no undo had started (or the marker is another run's, or not root's): nothing was changed", () => {
		releases(OLD, [OLD, NEW]);
		interrupted({});
		sh("recover.sh", []);
		expect(status()).toMatchObject({
			state: "failed",
			reason: "interrupted before the switch; nothing was changed",
		});
		writeFileSync(p("root/undoing"), "ffffffffffffffff\n");
		interrupted({});
		sh("recover.sh", []);
		expect(status().state).toBe("failed");
		writeFileSync(p("root/undoing"), `${RUN}\n`);
		chmodSync(p("root/undoing"), 0o666);
		interrupted({});
		sh("recover.sh", []);
		expect(status().state).toBe("failed");
	});

	test("a restart during a manual rollback after the switch: the run succeeded, nothing is run again (N3b)", () => {
		releases(OLD, [OLD, NEW]);
		writeFileSync(p("state/neo.db"), "kept");
		interrupted({ kind: "rollback", version: OLD, restoreDatabase: true });
		const r = sh("recover.sh", []);
		expect(r.status, r.stderr + r.stdout).toBe(0);
		expect(readlinkSync(p("opt/current"))).toBe(`releases/${OLD}`);
		expect(status()).toMatchObject({
			kind: "rollback",
			state: "succeeded",
			version: OLD,
		});
		expect(readFileSync(p("state/neo.db"), "utf8")).toBe("kept");
		expect(calls()).toEqual([]);
	});

	test.each([
		["before the switch", "starting"],
		["after the switch (undone)", "running"],
	])(
		"an interrupted update, %s, leaves no staged tree behind",
		(_label, state) => {
			releases(NEW);
			oldCopy();
			staged("exit 0");
			interrupted({ state });
			sh("recover.sh", []);
			for (const name of ["staged", "staged.json", "staged-files"])
				expect(existsSync(p(`root/${name}`)), name).toBe(false);
		},
	);

	test("an undo that fails is a failed run that names the command", () => {
		releases(NEW);
		// no Node in the old release: rollback.sh refuses it
		interrupted({});
		const r = sh("recover.sh", []);
		expect(r.status).toBe(0);
		const last = status();
		expect(last.state).toBe("failed");
		expect(last.reason).toContain(`sudo neo update rollback ${OLD}`);
	});

	test("an interrupted rollback is run again, with the database when it asked for it", () => {
		releases(NEW);
		writeFileSync(p("state/neo.db"), "new data");
		writeFileSync(p(`state/backups/pre-update-${OLD}.db`), "copy");
		interrupted({ kind: "rollback", version: OLD, restoreDatabase: true });
		const r = sh("recover.sh", []);
		expect(r.status, r.stderr + r.stdout).toBe(0);
		expect(readlinkSync(p("opt/current"))).toBe(`releases/${OLD}`);
		expect(readFileSync(p("state/neo.db"), "utf8")).toBe("copy");
		expect(status()).toMatchObject({
			kind: "rollback",
			state: "succeeded",
			version: OLD,
		});
		expect(calls().filter((c) => /neo\.service/.test(c))).toEqual([]);
	});

	test("an interrupted rollback without the database leaves the database alone", () => {
		releases(NEW);
		writeFileSync(p("state/neo.db"), "new data");
		interrupted({ kind: "rollback", version: OLD, restoreDatabase: false });
		sh("recover.sh", []);
		expect(readFileSync(p("state/neo.db"), "utf8")).toBe("new data");
		expect(status().state).toBe("succeeded");
	});

	// review of n1 to n7, m7: the database copy is in place when the switch fails, and both runs that end here have to say it
	test.each([
		[
			"an update that is being undone",
			{},
			`${NEW} still runs, on the database from before the update`,
		],
		[
			"a rollback that is run again",
			{ kind: "rollback", version: OLD, restoreDatabase: true },
			"the database is already the older copy, the release was not switched",
		],
	])(
		"%s and cannot switch the release says that the database is the older one",
		(_name, fields, message) => {
			releases(NEW);
			writeFileSync(p("state/neo.db"), "new data");
			writeFileSync(p(`state/backups/pre-update-${OLD}.db`), "old data");
			writeFileSync(
				p("bin/mv"),
				'#!/bin/bash\nfor a in "$@"; do case "$a" in */current.new) exit 1 ;; esac; done\nexec /bin/mv "$@"\n',
				{ mode: 0o755 },
			);
			interrupted(fields);
			const r = sh("recover.sh", []);
			expect(r.status, r.stderr + r.stdout).toBe(0);
			expect(readFileSync(p("state/neo.db"), "utf8")).toBe("old data");
			expect(readlinkSync(p("opt/current"))).toBe(`releases/${NEW}`);
			expect(status().state).toBe("failed");
			expect(status().message).toContain(message);
			expect(JSON.stringify(status())).toContain(
				`sudo neo update rollback ${OLD} --with-db`,
			);
		},
	);

	test.each(["succeeded", "failed", "rolled-back"])(
		"a run that ended (%s) is left alone",
		(state) => {
			releases(NEW);
			interrupted({ state });
			const before = readFileSync(p("root/status.json"), "utf8");
			expect(sh("recover.sh", []).status).toBe(0);
			expect(readFileSync(p("root/status.json"), "utf8")).toBe(before);
			expect(readlinkSync(p("opt/current"))).toBe(`releases/${NEW}`);
		},
	);

	test("no status file, a status file anybody can write, or one of the wrong form: nothing happens", () => {
		releases(NEW);
		expect(sh("recover.sh", []).status).toBe(0);
		expect(existsSync(p("root/status.json"))).toBe(false);
		interrupted({}, 0o666);
		sh("recover.sh", []);
		expect(readlinkSync(p("opt/current"))).toBe(`releases/${NEW}`);
		interrupted({ runId: "not a run id" });
		sh("recover.sh", []);
		expect(readlinkSync(p("opt/current"))).toBe(`releases/${NEW}`);
		expect(calls()).toEqual([]);
	});

	test("it never starts an installer", () => {
		releases(NEW);
		oldCopy();
		mkdirSync(p("root/staged/neo/install"), { recursive: true });
		writeFileSync(
			p("root/staged/neo/install/install.sh"),
			`#!/bin/sh\n: > '${p("installer-ran")}'\n`,
			{ mode: 0o755 },
		);
		interrupted({});
		sh("recover.sh", []);
		expect(existsSync(p("installer-ran"))).toBe(false);
	});
});
