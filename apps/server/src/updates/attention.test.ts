import type { NeoUpdateCheck, NeoUpdateRun } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { neoUpdateAttention } from "./attention.js";

const NOW = 1_800_000_000_000;
const KEY = "0123456789ABCDEF";

const check = (over: Partial<NeoUpdateCheck> = {}): NeoUpdateCheck => ({
	checkedAt: NOW,
	ok: true,
	channel: "release",
	...over,
});

const candidate = (security = false) => ({
	version: "1.2.0",
	channel: "release" as const,
	published: "2027-01-12T10:04:11Z",
	security,
	notes: "",
	size: 10,
	keyId: KEY,
	manifest: "{}",
	signature: "x",
});

const run = (over: Partial<NeoUpdateRun> = {}): NeoUpdateRun => ({
	id: "0123456789abcdef",
	kind: "update",
	fromVersion: "1.0.0",
	toVersion: "1.2.0",
	state: "failed",
	dbCopy: null,
	fromMigrations: 28,
	toMigrations: 30,
	message: "The update did not finish",
	startedAt: NOW - 3_600_000,
	finishedAt: NOW - 3_000_000,
	source: "feed",
	channel: "release",
	signedBy: KEY,
	reason: null,
	...over,
});

const items = (input: Partial<Parameters<typeof neoUpdateAttention>[0]> = {}) =>
	neoUpdateAttention({
		check: null,
		last: null,
		now: NOW,
		active: false,
		...input,
	});

describe("neod's own update on Home", () => {
	test("nothing when there is nothing to say", () => {
		expect(items()).toEqual([]);
		expect(items({ check: check() })).toEqual([]);
	});

	test("a new release, with the security wording when the manifest says so", () => {
		expect(items({ check: check({ candidate: candidate() }) })).toEqual([
			expect.objectContaining({
				id: "neo-update-available:1.2.0",
				level: "warn",
				title: "neod 1.2.0 is available",
				href: "/settings/updates",
			}),
		]);
		const [security] = items({ check: check({ candidate: candidate(true) }) });
		expect(security?.detail).toContain("security");
	});

	test("no 'available' item while an update runs, nor after a failed look", () => {
		expect(
			items({ check: check({ candidate: candidate() }), active: true }),
		).toEqual([]);
		expect(
			items({ check: check({ ok: false, candidate: candidate() }) }),
		).toEqual([]);
	});

	test("a failed or undone run is an error for a week, by the run's id", () => {
		const failed = items({ last: run() });
		expect(failed).toEqual([
			expect.objectContaining({
				id: "neo-update-failed:0123456789abcdef",
				level: "error",
				title: "The update to 1.2.0 failed",
				detail: "The update did not finish",
			}),
		]);
		const undone = items({
			last: run({ state: "rolled-back", reason: "It did not answer" }),
		});
		expect(undone[0]?.title).toBe("The update to 1.2.0 was undone");
		expect(undone[0]?.detail).toContain("went back to 1.0.0");
		expect(undone[0]?.detail).toContain("It did not answer");
		expect(
			items({ last: run({ finishedAt: NOW - 8 * 24 * 3_600_000 }) }),
		).toEqual([]);
		expect(items({ last: run({ state: "succeeded" }) })).toEqual([]);
	});

	test("a build refused by the signature rules: an error for a bad signature, a warning for a key this host does not know", () => {
		const latestSeen = {
			version: "1.3.0",
			channel: "release" as const,
			published: "2027-01-12T10:04:11Z",
		};
		const [bad] = items({
			check: check({ latestSeen, blocked: "signature-invalid" }),
		});
		expect(bad).toMatchObject({
			id: "neo-update-blocked:1.3.0",
			level: "error",
		});
		const [unknown] = items({
			check: check({ latestSeen, blocked: "unknown-key" }),
		});
		expect(unknown).toMatchObject({
			id: "neo-update-blocked:1.3.0",
			level: "warn",
		});
		expect(
			items({ check: check({ latestSeen, blocked: "min-from" }) }),
		).toEqual([]);
	});
});
