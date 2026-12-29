import {
	BoxId,
	IsoName,
	imageNameTaken,
	type JobKind,
	type JobView,
	NeoError,
} from "@neo/shared";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/open.js";
import { boxLeftover, setting } from "../db/schema.js";
import { isFinal } from "../jobs/store.js";

// The one place that says whether an image in a box's library is whole. A half-written image looks like a whole one (it has its
// name and size from the first byte), so it is neither used nor copied while
// - a create job copies it from one box to another (`machines/image-copy.ts`), or did not finish doing that,
// - an upload or a download is adding it,
// - a job left it behind on another box and it is not removed yet (`box_leftover`).
// What create jobs copy and read, and what uploads and downloads add to this server, is written down in the `setting` table,
// so that a restart of neod or of the box keeps it.

const KEY = "box.image.copies";

const Place = z.object({ box: BoxId, name: IsoName });
export type ImagePlace = z.infer<typeof Place>;

const Copy = z.object({
	jobId: z.string(),
	/** The file the job writes; null for an image that is only read (compared, or imported from). */
	target: Place.nullable(),
	/** The library image that is read; null for a NAS file (nothing in neod deletes those) or once the job is over. */
	source: Place.nullable(),
	/** The step of the job that ends with this image checked; without one it is held until the job ends. */
	step: z.number().int().nonnegative().optional(),
});
export type ImageCopy = z.infer<typeof Copy>;

type Jobs = {
	get(id: string): JobView | null;
	activeParams(kind: JobKind): { params: unknown }[];
};

const read = (db: Db): ImageCopy[] => {
	const row = db.select().from(setting).where(eq(setting.key, KEY)).get();
	const parsed = z.array(Copy).safeParse(row?.value);
	return parsed.success ? parsed.data : [];
};

const write = (db: Db, copies: ImageCopy[], now: number): void => {
	db.insert(setting)
		.values({ key: KEY, value: copies, updatedAt: now })
		.onConflictDoUpdate({
			target: setting.key,
			set: { value: copies, updatedAt: now },
		})
		.run();
};

const same = (a: ImagePlace | null, b: ImagePlace) =>
	a !== null && a.box === b.box && a.name === b.name;

export function noteImageCopies(
	db: Db,
	copies: ImageCopy[],
	now: number,
): void {
	if (copies.length === 0) return;
	// a newer copy of a file replaces what was said about an earlier one
	const kept = read(db).filter(
		(old) => !copies.some((c) => c.target && same(old.target, c.target)),
	);
	write(db, [...kept, ...copies], now);
}

/**
 * An upload or a download writes `place`, a file of this server's library (what it makes on another box is its leftover note).
 * Added next to what is already said about the name: a job that then finds the name taken takes nothing away from the other.
 */
export function noteImageAdd(
	db: Db,
	jobId: string,
	place: ImagePlace,
	now: number,
): void {
	write(db, [...read(db), { jobId, target: place, source: null }], now);
}

/** A job that was never started holds nothing. */
export function dropImageCopies(db: Db, jobId: string, now: number): void {
	const copies = read(db);
	const rest = copies.filter((c) => c.jobId !== jobId);
	if (rest.length !== copies.length) write(db, rest, now);
}

/** Its copy step was passed: the file was read back and compared. */
const whole = (view: JobView | null, step: number | undefined): boolean =>
	view !== null &&
	(view.state === "succeeded" ||
		(step !== undefined && view.steps[step]?.state === "done"));
const running = (view: JobView | null): boolean =>
	view !== null && !isFinal(view.state);
/** The job found the name taken: it made no file, the one there is someone else's. */
const madeNothing = (view: JobView | null, target: ImagePlace | null) =>
	view?.state === "failed" &&
	target !== null &&
	view.message === imageNameTaken(target.name);
/** Nothing is left to say about what this job did with the image. */
const settled = (view: JobView | null, copy: ImageCopy): boolean =>
	whole(view, copy.step) || madeNothing(view, copy.target);

const Added = z.object({ name: IsoName, box: BoxId.optional() });
const addedPlace = (params: unknown): ImagePlace | null => {
	const added = Added.safeParse(params);
	return added.success
		? { box: added.data.box ?? "local", name: added.data.name }
		: null;
};

const adding = (jobs: Jobs, place: ImagePlace): boolean =>
	(["iso.upload", "iso.download", "image.from-disk"] as const).some((kind) =>
		jobs
			.activeParams(kind)
			.some(({ params }) => same(addedPlace(params), place)),
	);

const leftRow = (place: ImagePlace) =>
	and(
		eq(boxLeftover.boxId, place.box),
		eq(boxLeftover.kind, "volume"),
		eq(boxLeftover.pool, "neo-iso"),
		eq(boxLeftover.name, place.name),
	);

export type ImageUse = "copying" | "adding" | "reading" | "incomplete" | null;

/**
 * How an image on a box is tied up: `copying` (a job is writing it), `adding` (an upload or a download is), `incomplete` (a job
 * ended before it was whole, so the file of that name, if there is one, is not to be used), `reading` (whole, and a job reads
 * it), or null.
 */
export function imageUse(db: Db, jobs: Jobs, place: ImagePlace): ImageUse {
	if (adding(jobs, place)) return "adding";
	let broken = false;
	let beingRead = false;
	for (const copy of read(db)) {
		const isTarget = same(copy.target, place);
		if (!isTarget && !same(copy.source, place)) continue;
		const view = jobs.get(copy.jobId);
		if (settled(view, copy)) continue;
		if (running(view)) {
			if (isTarget) return "copying";
			beingRead = true;
		} else if (isTarget) broken = true;
	}
	if (broken || db.select().from(boxLeftover).where(leftRow(place)).get())
		return "incomplete";
	return beingRead ? "reading" : null;
}

/** What the owner calls a box, in the words of a refusal. */
export const boxNameOf = (
	boxes: { list(): { id: BoxId; name: string }[] } | undefined,
	id: BoxId,
): string =>
	boxes?.list().find((b) => b.id === id)?.name ??
	(id === "local" ? "this server" : "the other box");

/** Why an image that is not whole is not used, as the owner reads it. `box` is what the owner calls the box. */
export function imageRefusal(
	use: "copying" | "adding" | "incomplete",
	name: string,
	box: string,
): NeoError {
	return new NeoError(
		"CONFLICT",
		use === "copying"
			? `${name} is being copied to ${box} by another job. Try again when it is there`
			: use === "adding"
				? `${name} is still being added to ${box}. Try again when it is there`
				: `The copy of ${name} on ${box} did not finish. Delete it in the disk image library, then try again`,
	);
}

/**
 * The file of that name on that box is gone, or a new one took its place: nothing said about the old one counts. What a job
 * that still runs says about the name stays.
 */
export function forgetImage(
	db: Db,
	jobs: Pick<Jobs, "get">,
	place: ImagePlace,
	now: number,
): void {
	const copies = read(db);
	const rest = copies.filter(
		(c) => !same(c.target, place) || running(jobs.get(c.jobId)),
	);
	if (rest.length !== copies.length) write(db, rest, now);
	db.delete(boxLeftover).where(leftRow(place)).run();
}

/**
 * After any job: a successful upload or download put a whole file there, so nothing said about an earlier one of that name
 * counts; then what the create jobs wrote down is settled.
 */
export async function imagesAfterJob(
	db: Db,
	jobs: Jobs,
	now: number,
	exists: (place: ImagePlace) => Promise<boolean>,
	view: Pick<JobView, "kind" | "state">,
	params: unknown,
): Promise<void> {
	if (
		(view.kind === "iso.upload" ||
			view.kind === "iso.download" ||
			view.kind === "image.from-disk") &&
		view.state === "succeeded"
	) {
		const added = addedPlace(params);
		if (added) forgetImage(db, jobs, added, now);
	}
	await settleImageCopies(db, jobs, now, exists);
}

/**
 * Drops what is settled: a copy that was checked, a job that found the name taken, a read whose job is over, and an
 * unfinished file that is not there.
 * `exists` asks a box; when it cannot say, what is known stays.
 */
export async function settleImageCopies(
	db: Db,
	jobs: Jobs,
	now: number,
	exists: (place: ImagePlace) => Promise<boolean>,
): Promise<void> {
	const key = (c: ImageCopy) => `${c.jobId}/${c.target?.box}/${c.target?.name}`;
	const gone = new Set<string>();
	for (const copy of read(db)) {
		if (!copy.target) continue;
		const view = jobs.get(copy.jobId);
		if (settled(view, copy) || running(view)) continue;
		if (!(await exists(copy.target).catch(() => true))) gone.add(key(copy));
	}
	// read again: something may have been written down while a box was asked
	const copies = read(db);
	const next = copies.flatMap((copy) => {
		const view = jobs.get(copy.jobId);
		if (settled(view, copy)) return [];
		if (running(view)) return [copy];
		if (!copy.target || gone.has(key(copy))) return [];
		return [{ ...copy, source: null }];
	});
	if (JSON.stringify(next) !== JSON.stringify(copies)) write(db, next, now);
}
