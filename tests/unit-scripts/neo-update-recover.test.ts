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
