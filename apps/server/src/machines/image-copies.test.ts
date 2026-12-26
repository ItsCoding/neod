import type { JobView } from "@neo/shared";
import { beforeEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { boxLeftover } from "../db/schema.js";
import {
	dropImageCopies,
	forgetImage,
	imagesAfterJob,
	imageUse,
	noteImageAdd,
	noteImageCopies,
	settleImageCopies,
} from "./image-copies.js";

// The one place that says whether an image in a box's library is whole: not being copied by a create job, not being added by an
// upload or a download, and not left over from a job that broke off. While it is not whole it is neither used nor copied.

const TARGET = { box: "box-0a0a0a0a", name: "debian.iso" } as const;
const SOURCE = { box: "local", name: "debian.iso" } as const;
const JOB = "11111111-1111-4111-8111-111111111111";

let db: Db;
let view: Pick<JobView, "state" | "steps"> | null;
let active: Array<{ kind: string; params: unknown }>;
const jobs = {
	get: (id: string) => (id === JOB ? (view as JobView) : null),
	activeParams: (kind: string) =>
		active.filter((j) => j.kind === kind).map((j) => ({ id: "j", ...j })),
};
const copying = (
	state: JobView["state"],
	...steps: Array<"pending" | "running" | "done" | "failed">
) =>
	({
		state,
		steps: steps.map((s) => ({ label: "Copy", state: s })),
	}) as Pick<JobView, "state" | "steps">;
const note = () =>
	noteImageCopies(
		db,
		[{ jobId: JOB, target: TARGET, source: SOURCE, step: 0 }],
		1_000,
	);
const leftOver = (name: string, boxId = TARGET.box) =>
	db
		.insert(boxLeftover)
		.values({
			boxId,
			kind: "volume",
			pool: "neo-iso",
			name,
			jobId: JOB,
			createdAt: 1,
		})
		.run();

beforeEach(() => {
	db = openDb(":memory:");
	runMigrations(db);
	view = copying("running", "running");
	active = [];
});

describe("images that a job copies", () => {
	beforeEach(note);

	test("while the job runs the target is being copied and the source is being read", () => {
		expect(imageUse(db, jobs, TARGET)).toBe("copying");
		expect(imageUse(db, jobs, SOURCE)).toBe("reading");
		expect(imageUse(db, jobs, { box: "local", name: "other.iso" })).toBeNull();
	});

	test("a copy that was checked frees both ends, also while the job goes on", () => {
		view = copying("running", "done");

		expect(imageUse(db, jobs, TARGET)).toBeNull();
		expect(imageUse(db, jobs, SOURCE)).toBeNull();
	});

	test("each image has its own step: a checked one stays whole when the next one fails", () => {
		const drivers = { box: TARGET.box, name: "drivers.iso" };
		noteImageCopies(
			db,
			[{ jobId: JOB, target: drivers, source: null, step: 1 }],
			1_000,
		);
		view = copying("failed", "done", "failed");

		expect(imageUse(db, jobs, TARGET)).toBeNull();
		expect(imageUse(db, jobs, drivers)).toBe("incomplete");
	});

	test("a job that ended during the copy leaves the target known as unfinished", async () => {
		view = copying("failed", "failed");
		await settleImageCopies(db, jobs, 2_000, async () => true);

		expect(imageUse(db, jobs, TARGET)).toBe("incomplete");
		expect(imageUse(db, jobs, SOURCE)).toBeNull();
	});

	test("nothing is said any more once the job is over and the file is not there", async () => {
		view = copying("failed", "failed");
		await settleImageCopies(db, jobs, 2_000, async () => false);

		expect(imageUse(db, jobs, TARGET)).toBeNull();
	});

	test("a box that cannot be asked keeps what is known about it", async () => {
		view = copying("failed", "failed");
		await settleImageCopies(db, jobs, 2_000, async () => {
			throw new Error("away");
		});

		expect(imageUse(db, jobs, TARGET)).toBe("incomplete");
	});

	test("what is noted while a box is being asked is not lost", async () => {
		view = copying("failed", "failed");
		const late = { box: TARGET.box, name: "late.iso" };
		await settleImageCopies(db, jobs, 2_000, async () => {
			noteImageCopies(
				db,
				[
					{
						jobId: "22222222-2222-4222-8222-222222222222",
						target: late,
						source: null,
					},
				],
				1_500,
			);
			return false;
		});

		expect(imageUse(db, jobs, late)).toBe("incomplete");
	});

	test("a job there is no record of leaves it unfinished too", () => {
		view = null;

		expect(imageUse(db, jobs, TARGET)).toBe("incomplete");
	});

	test("what was settled as whole is forgotten, so an old job that is pruned flags nothing", async () => {
		view = copying("succeeded", "done");
		await settleImageCopies(db, jobs, 2_000, async () => true);
		view = null;

		expect(imageUse(db, jobs, TARGET)).toBeNull();
	});

	test("forgetting an image drops what was said about it", () => {
		view = copying("failed", "failed");
		forgetImage(db, jobs, TARGET, 2_000);

		expect(imageUse(db, jobs, TARGET)).toBeNull();
	});

	test("forgetting an image keeps what a job that still runs says about it", () => {
		forgetImage(db, jobs, TARGET, 2_000);

		expect(imageUse(db, jobs, TARGET)).toBe("copying");
		view = copying("interrupted", "running");
		expect(imageUse(db, jobs, TARGET)).toBe("incomplete");
	});

	test("a job that could not be started leaves nothing behind", () => {
		view = null;
		dropImageCopies(db, JOB, 2_000);

		expect(imageUse(db, jobs, TARGET)).toBeNull();
		expect(imageUse(db, jobs, SOURCE)).toBeNull();
	});
});

describe("an image that is only read", () => {
	test("is held while the job runs and said nothing of afterwards", () => {
		noteImageCopies(db, [{ jobId: JOB, target: null, source: SOURCE }], 1_000);
		view = copying("running", "done");
		expect(imageUse(db, jobs, SOURCE)).toBe("reading");

		view = copying("failed", "failed");
		expect(imageUse(db, jobs, SOURCE)).toBeNull();
	});
});

describe("an image that is not whole for other reasons", () => {
	test.each(["iso.upload", "iso.download"])(
		"an active %s is adding it",
		(kind) => {
			active = [{ kind, params: { name: TARGET.name, box: TARGET.box } }];

			expect(imageUse(db, jobs, TARGET)).toBe("adding");
			expect(imageUse(db, jobs, SOURCE)).toBeNull();
		},
	);

	test("an upload that names no box adds to this server", () => {
		active = [{ kind: "iso.upload", params: { name: SOURCE.name } }];

		expect(imageUse(db, jobs, SOURCE)).toBe("adding");
		expect(imageUse(db, jobs, TARGET)).toBeNull();
	});

	test("what a job left on a box is unfinished until it is forgotten", () => {
		leftOver(TARGET.name);
		expect(imageUse(db, jobs, TARGET)).toBe("incomplete");
		expect(imageUse(db, jobs, SOURCE)).toBeNull();

		forgetImage(db, jobs, TARGET, 2_000);
		expect(imageUse(db, jobs, TARGET)).toBeNull();
		expect(db.select().from(boxLeftover).all()).toEqual([]);
	});
});

describe("an image that an upload or a download writes to this server", () => {
	const OTHER_JOB = "22222222-2222-4222-8222-222222222222";
	type Ended = Pick<JobView, "state" | "steps" | "message">;
	let ended: Record<string, Ended>;
	const adds = {
		get: (id: string) => (ended[id] as JobView | undefined) ?? null,
		activeParams: () => [],
	};
	const job = (state: JobView["state"], message = ""): Ended => ({
		state,
		steps: [],
		message,
	});
	const taken = `An image named ${SOURCE.name} already exists`;
	const settle = (present: boolean) =>
		settleImageCopies(db, adds, 2_000, async () => present);

	beforeEach(() => {
		ended = { [JOB]: job("interrupted") };
		noteImageAdd(db, JOB, SOURCE, 1_000);
	});

	test.each(["interrupted", "failed", "cancelled"] as const)(
		"a job that is %s leaves the file that is there unfinished",
		async (state) => {
			ended[JOB] = job(state, "something went wrong");
			await settle(true);
			expect(imageUse(db, adds, SOURCE)).toBe("incomplete");
		},
	);

	test("nothing is said once the file is gone", async () => {
		await settle(false);
		expect(imageUse(db, adds, SOURCE)).toBeNull();
	});

	test("a finished one is whole", async () => {
		ended[JOB] = job("succeeded");
		expect(imageUse(db, adds, SOURCE)).toBeNull();
		await settle(true);
		delete ended[JOB];
		expect(imageUse(db, adds, SOURCE)).toBeNull();
	});

	test("one that found the name taken says nothing about the file that has it", async () => {
		ended[JOB] = job("failed", taken);
		expect(imageUse(db, adds, SOURCE)).toBeNull();
		await settle(true);
		delete ended[JOB];
		expect(imageUse(db, adds, SOURCE)).toBeNull();
	});

	test("a second job for the name does not take the place of the first one's note", async () => {
		noteImageAdd(db, OTHER_JOB, SOURCE, 1_500);
		ended[OTHER_JOB] = job("failed", taken);
		await settle(true);
		expect(imageUse(db, adds, SOURCE)).toBe("incomplete");
	});
});

describe("after a job", () => {
	const unfinishedCopy = () => {
		note();
		view = copying("failed", "failed");
		leftOver(TARGET.name);
	};

	test.each(["iso.upload", "iso.download"] as const)(
		"a successful %s ends what was said about an earlier file of that name",
		async (kind) => {
			unfinishedCopy();

			await imagesAfterJob(
				db,
				jobs,
				2_000,
				async () => true,
				{ kind, state: "succeeded" },
				{ name: TARGET.name, box: TARGET.box },
			);

			expect(imageUse(db, jobs, TARGET)).toBeNull();
		},
	);

	test("a failed upload ends nothing", async () => {
		unfinishedCopy();

		await imagesAfterJob(
			db,
			jobs,
			2_000,
			async () => true,
			{ kind: "iso.upload", state: "failed" },
			{ name: TARGET.name, box: TARGET.box },
		);

		expect(imageUse(db, jobs, TARGET)).toBe("incomplete");
	});
});
