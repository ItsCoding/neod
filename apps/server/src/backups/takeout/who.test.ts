import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_PLAN_OPTIONS } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TakeoutDuplicatesParams } from "./duplicate-jobs.js";
import {
	TakeoutAuditParams,
	TakeoutImportParams,
	TakeoutSurveyParams,
} from "./jobs.js";
import {
	TakeoutApplyParams,
	TakeoutCloseParams,
	TakeoutPlanParams,
	TakeoutUndoParams,
} from "./repair-jobs.js";
import { shareTree, whoOf } from "./who.js";

// Who the worker is, as a job is told: from the parameters the server made, never root.

const ID = "0123456789abcdef0123";
const SHA = "0".repeat(64);
const who = { user: "1000:1001", groupAdd: [991] };

describe("whoOf", () => {
	it("reads the login user and the group from the parameters", () => {
		expect(whoOf({ source: "/x", ...who })).toEqual(who);
	});

	it("is neo (null) without them, or with half of them", () => {
		expect(whoOf({ source: "/x" })).toBeNull();
		expect(whoOf({ user: "1000:1001" })).toBeNull();
		expect(whoOf({ groupAdd: [991] })).toBeNull();
		expect(whoOf(null)).toBeNull();
		expect(whoOf("1000:1001")).toBeNull();
	});

	it("is never root, whatever is in the parameters", () => {
		for (const bad of [
			{ user: "0:0", groupAdd: [991] },
			{ user: "0:1001", groupAdd: [991] },
			{ user: "1000:0", groupAdd: [991] },
			{ user: "1000:1001", groupAdd: [0] },
			{ user: "1000:1001", groupAdd: [-1] },
			{ user: "1000:1001", groupAdd: [1.5] },
			{ user: "root", groupAdd: [991] },
			{ user: "1000:1001;--privileged", groupAdd: [991] },
		])
			expect(whoOf(bad)).toBeNull();
	});
});

describe("the parameters of every job of the import", () => {
	const jobs: [
		string,
		{ safeParse: (v: unknown) => { success: boolean } },
		object,
	][] = [
		["survey", TakeoutSurveyParams, { source: "/home/user/Takeout" }],
		[
			"import",
			TakeoutImportParams,
			{ source: "/home/user/T", archive: "/home/user/A", root: null },
		],
		["audit", TakeoutAuditParams, { archive: "/home/user/A" }],
		[
			"plan",
			TakeoutPlanParams,
			{
				archive: "/home/user/A",
				icloud: "/srv/icloud/x",
				options: DEFAULT_PLAN_OPTIONS,
			},
		],
		[
			"apply",
			TakeoutApplyParams,
			{
				archive: "/home/user/A",
				icloud: "/srv/icloud/x",
				root: null,
				icloudRoot: "/srv/icloud",
				planId: ID,
				digest: SHA,
				applyId: ID,
				first20: true,
			},
		],
		[
			"undo",
			TakeoutUndoParams,
			{
				archive: "/home/user/A",
				icloud: "/srv/icloud/x",
				root: null,
				icloudRoot: "/srv/icloud",
				planId: ID,
				applyId: ID,
			},
		],
		["close", TakeoutCloseParams, { applyId: ID }],
		[
			"duplicates",
			TakeoutDuplicatesParams,
			{ action: "check", archive: "/home/user/A", icloud: "/srv/icloud/x" },
		],
	];

	for (const [name, schema, base] of jobs) {
		it(`${name} takes the login user and the group, and refuses root`, () => {
			expect(schema.safeParse(base).success).toBe(true);
			expect(schema.safeParse({ ...base, ...who }).success).toBe(true);
			expect(
				schema.safeParse({ ...base, user: "0:0", groupAdd: [991] }).success,
			).toBe(false);
			expect(
				schema.safeParse({ ...base, user: "1000:1001", groupAdd: [0] }).success,
			).toBe(false);
		});
	}

	it("an import into the home folder has no folder for the unit to write", () => {
		expect(
			TakeoutImportParams.safeParse({
				source: "/home/user/T",
				archive: "/home/user/A",
				root: null,
				reserveBytes: 1000,
			}).success,
		).toBe(true);
	});
});

describe("shareTree", () => {
	let dir: string;
	beforeEach(() => {
		dir = realpathSync(mkdtempSync(join(tmpdir(), "neo-who-")));
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	it("gives what neo owns the group and group access, and never follows a link", () => {
		const gid = process.getgid?.() as number;
		mkdirSync(join(dir, "work", "sub"), { recursive: true, mode: 0o700 });
		writeFileSync(join(dir, "work", "sub", "a.json"), "{}", { mode: 0o600 });
		mkdirSync(join(dir, "elsewhere"), { mode: 0o700 });
		symlinkSync(join(dir, "elsewhere"), join(dir, "work", "link"));
		chmodSync(join(dir, "elsewhere"), 0o700);
		return shareTree(join(dir, "work"), gid).then(() => {
			expect(statSync(join(dir, "work")).mode & 0o7777).toBe(0o2770);
			expect(statSync(join(dir, "work", "sub")).mode & 0o7777).toBe(0o2770);
			expect(statSync(join(dir, "work", "sub", "a.json")).mode & 0o7777).toBe(
				0o660,
			);
			// the folder the link points at is not touched
			expect(statSync(join(dir, "elsewhere")).mode & 0o7777).toBe(0o700);
		});
	});
});
