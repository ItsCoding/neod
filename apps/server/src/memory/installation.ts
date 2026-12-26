import { createHash } from "node:crypto";
import type { AttentionItem, MemoryAnswer, MemoryHeldBack } from "@neo/shared";
import { and, eq, inArray, isNull } from "drizzle-orm";
import type { Db } from "../db/open.js";
import {
	memoryAnswer,
	memoryDevice,
	memoryInstallation,
	memoryLift,
	memoryProject,
	memorySame,
} from "../db/schema.js";
import type { Decision } from "./decisions.js";
import type { Given } from "./search.js";

// A computer that is connected again is a new one to neod. It keeps a random id of its installation, of which neod has the
// hash with each of its connections. Connections that said an id in common, or that the owner named the same computer, are
// one computer for one purpose, holding back: the strictest of what each of them says for a project (No, a block, "Only
// facts") holds for what any of them sent there. Nothing else goes from one to another: no access, no grant, no fact counts
// as another's own, and a removed access stays removed. Only the owner lets the answer of one connection count for what
// the others sent ("lift"): no answer is rewritten for that, so no computer starts to send, and it ends by itself when the
// link it went through is undone or the connection it lifted says something anew.

/** What neod keeps of an installation's id. */
export const installationHash = (id: string) =>
	createHash("sha256").update(id).digest("hex");

/** A connection said this id of its installation; true where that was not known. */
export function installed(db: Db, device: string, hash: string): boolean {
	const made = db
		.insert(memoryInstallation)
		.values({ deviceId: device, installation: hash })
		.onConflictDoNothing()
		.run();
	return made.changes > 0;
}

/** The connections of the computer `device` is one of, itself among them. */
export function connectionsOf(db: Db, device: string): Set<string> {
	const links = new Map<string, Set<string>>();
	const link = (a: string, b: string) => {
		for (const [from, to] of [
			[a, b],
			[b, a],
		] as const)
			links.set(from, (links.get(from) ?? new Set()).add(to));
	};
	for (const row of db.select().from(memoryInstallation).all())
		link(row.deviceId, `id ${row.installation}`);
	for (const row of db.select().from(memorySame).all())
		link(row.deviceId, row.asId);
	const seen = new Set([device]);
	// a set is walked to its end, what is added on the way included
	for (const one of seen)
		for (const next of links.get(one) ?? []) seen.add(next);
	return new Set([...seen].filter((one) => !one.startsWith("id ")));
}

/** How much an answer holds back: "later" and no answer hold nothing of what was sent. */
export const holdsBack = (entry: {
	answer: string | null;
	held?: string | null;
}): 0 | 1 | 2 | 3 =>
	entry.answer === "no"
		? 3
		: entry.answer === "facts" || entry.held === "facts"
			? 2
			: entry.answer === "yes"
				? 1
				: 0;

/**
 * What the connections of `device`'s computer say of what it sent into `project`, as it counts. A folder of one connection
 * is the folder of the same id of another, whichever project neod put it in.
 */
function saying(db: Db, project: string, device: string) {
	const group = connectionsOf(db, device);
	const entries = db
		.select({
			device: memoryAnswer.deviceId,
			project: memoryAnswer.projectId,
			folder: memoryAnswer.localId,
			answer: memoryAnswer.answer,
			held: memoryAnswer.held,
			revision: memoryAnswer.revision,
			at: memoryAnswer.decidedAt,
			blocked: memoryProject.blocked,
		})
		.from(memoryAnswer)
		.innerJoin(memoryProject, eq(memoryProject.id, memoryAnswer.projectId))
		.where(inArray(memoryAnswer.deviceId, [...group]))
		.all();
	const folders = new Set(
		entries.filter((e) => e.project === project).map((e) => e.folder),
	);
	const lifts = db
		.select()
		.from(memoryLift)
		.where(inArray(memoryLift.deviceId, [...group]))
		.all();
	return entries
		.filter((e) => e.project === project || folders.has(e.folder))
		.map((e) => {
			const level = Math.min(
				...lifts
					.filter(
						(lift) =>
							lift.deviceId === e.device &&
							lift.localId === e.folder &&
							lift.revision === e.revision &&
							group.has(lift.byDevice),
					)
					.map((lift) => lift.level),
			);
			if (holdsBack(e) <= level) return e;
			const answer: MemoryAnswer | null =
				e.answer === null ? null : level === 1 ? "yes" : "facts";
			return { ...e, answer, held: null };
		});
}

/**
 * What the computer that `device` is a connection of holds back of what `device` sent into `project`: the strictest of what
 * each of its connections says there. Never more than "all".
 */
export function saidByComputer(db: Db, project: string, device: string): Given {
	const there = saying(db, project, device);
	if (there.some((e) => e.blocked)) return "nothing";
	const most = Math.max(0, ...there.map(holdsBack));
	return most === 3 ? "nothing" : most === 2 ? "facts" : "all";
}

/**
 * The answer that counts for what a connection sends now: its own `own`, held back by what its computer says over any
 * connection. What the owner lets count instead ("lift") counts here too; nothing gives more than `own`.
 */
export function answerInForce(
	db: Db,
	project: string,
	device: string,
	own: MemoryAnswer | null,
): MemoryAnswer | null {
	if (own !== "yes" && own !== "facts") return own;
	const said = saidByComputer(db, project, device);
	if (said === "nothing") return "no";
	return said === "facts" ? "facts" : own;
}

/**
 * Where `device` says Yes or "Only facts" and another connection of its computer holds that back: what the strictest of
 * those says, and when the computer last said it, or that a project of theirs is under No on all computers. Undefined
 * where nothing holds it back, or it holds back itself.
 */
export function heldBack(
	db: Db,
	project: string,
	device: string,
): MemoryHeldBack | undefined {
	const there = saying(db, project, device);
	// a block on its own project is its own No
	if (there.some((e) => e.blocked && e.project === project)) return;
	const own = Math.max(
		0,
		...there
			.filter((e) => e.device === device && e.project === project)
			.map(holdsBack),
	);
	if (own !== 1 && own !== 2) return;
	if (there.some((e) => e.blocked)) return { answer: "blocked" };
	const others = there.filter((e) => e.device !== device);
	const most = Math.max(0, ...others.map(holdsBack));
	if (most <= own) return;
	return {
		answer: most === 3 ? "no" : "facts",
		at: Math.max(
			0,
			...others.filter((e) => holdsBack(e) === most).map((e) => e.at ?? 0),
		),
	};
}

/** Brings `held_by` of one answer up to date; a hold that holds back less than it did starts its Yes anew. */
function settle(
	db: Db,
	now: number,
	entry: typeof memoryAnswer.$inferSelect,
): void {
	const sends = entry.answer === "yes" || entry.answer === "facts";
	const held = sends
		? heldBack(db, entry.projectId, entry.deviceId)?.answer
		: undefined;
	const level = held === undefined ? 0 : held === "facts" ? 2 : 3;
	const was = entry.heldBy ?? 0;
	if (level === was) return;
	// as after a block: what was written meanwhile stays on the computer
	if (sends && level < was) beginAnew(db, now, entry, level);
	else
		db.update(memoryAnswer)
			.set({ heldBy: level })
			.where(whereAnswer(entry))
			.run();
	if (level === 3)
		db.update(memoryAnswer)
			.set({ wasNo: true })
			.where(whereAnswer(entry))
			.run();
}

const whereAnswer = (entry: { deviceId: string; localId: string }) =>
	and(
		eq(memoryAnswer.deviceId, entry.deviceId),
		eq(memoryAnswer.localId, entry.localId),
	);

/** The Yes or "Only facts" starts anew: nothing written before is taken, older sessions are asked about again. */
function beginAnew(
	db: Db,
	now: number,
	entry: typeof memoryAnswer.$inferSelect,
	heldBy: number,
): void {
	const revision = entry.revision + 1;
	db.update(memoryAnswer)
		.set({
			heldBy,
			yesAt: Math.max(now, (entry.yesAt ?? -1) + 1),
			older: null,
			revision,
		})
		.where(whereAnswer(entry))
		.run();
	// what the owner counted of this answer stands: the answer is the same
	db.update(memoryLift)
		.set({ revision })
		.where(
			and(
				eq(memoryLift.deviceId, entry.deviceId),
				eq(memoryLift.localId, entry.localId),
				eq(memoryLift.revision, entry.revision),
			),
		)
		.run();
}

/**
 * Looks at every hold after something changed that may begin or end one. A beginning has to be seen here, so that its end
 * is known for one.
 */
export function settleHolds(db: Db, now: number): void {
	db.update(memoryAnswer)
		.set({ wasNo: true })
		.where(eq(memoryAnswer.answer, "no"))
		.run();
	const linked = linkedIn(db);
	for (const entry of db.select().from(memoryAnswer).all())
		if ((entry.heldBy ?? 0) > 0 || linked(entry.deviceId))
			settle(db, now, entry);
}

/** The connections the list of decisions knows to have been one computer with another at some time. */
export const namedTogether = (decisions: Decision[]): Set<string> =>
	new Set(
		decisions.flatMap((d) => {
			if (d.kind === "linked") return d.devices;
			return d.kind === "same" || d.kind === "notSame" ? [d.device, d.as] : [];
		}),
	);

/**
 * After a restore: a hold may have begun and ended since the backup, of which the older database knows nothing. So every Yes
 * and "Only facts" of a computer that has several connections, or had as `named` says, starts anew at `at`, the time of the
 * restore. `named` null: nothing says what there was, so those of every computer.
 */
export function startAnewAfterRestore(
	db: Db,
	at: number,
	named: Set<string> | null,
): void {
	const linked = linkedIn(db);
	for (const entry of db.select().from(memoryAnswer).all())
		if (
			(entry.answer === "yes" || entry.answer === "facts") &&
			(!named || named.has(entry.deviceId) || linked(entry.deviceId))
		)
			beginAnew(db, at, entry, entry.heldBy ?? 0);
}

/** The same for one answer, before it is told or gone by: a hold may have ended by a way nothing here saw. */
export function settleHold(
	db: Db,
	now: number,
	deviceId: string,
	localId: string,
): void {
	const entry = db
		.select()
		.from(memoryAnswer)
		.where(
			and(
				eq(memoryAnswer.deviceId, deviceId),
				eq(memoryAnswer.localId, localId),
			),
		)
		.get();
	if (entry && (entry.heldBy ?? 0) > 0) settle(db, now, entry);
}

/** Only a computer of several connections can be held back by another one of them. */
function linkedIn(db: Db): (device: string) => boolean {
	const several = new Map<string, boolean>();
	return (device) => {
		const known = several.get(device) ?? connectionsOf(db, device).size > 1;
		several.set(device, known);
		return known;
	};
}

/** Every computer that is held back in a project, for the list of them and the owner's attention. */
export function allHeldBack(db: Db) {
	const linked = linkedIn(db);
	return db
		.select({
			device: memoryAnswer.deviceId,
			project: memoryAnswer.projectId,
		})
		.from(memoryAnswer)
		.innerJoin(memoryDevice, eq(memoryDevice.id, memoryAnswer.deviceId))
		.where(
			and(
				isNull(memoryDevice.revokedAt),
				inArray(memoryAnswer.answer, ["yes", "facts"]),
			),
		)
		.groupBy(memoryAnswer.deviceId, memoryAnswer.projectId)
		.all()
		.flatMap(({ device, project }) => {
			const held = linked(device) ? heldBack(db, project, device) : undefined;
			return held ? [{ device, project, ...held }] : [];
		});
}

/**
 * The owner's lines for it, until each is counted, answered No or "Only facts" too, or unlinked, and for a block until it
 * is lifted.
 */
export function heldAttention(db: Db): AttentionItem[] {
	const held = allHeldBack(db);
	const line = (
		blocked: boolean,
		item: (computers: string) => Omit<AttentionItem, "level">,
	): AttentionItem[] => {
		const count = new Set(
			held
				.filter((h) => (h.answer === "blocked") === blocked)
				.map((h) => h.device),
		).size;
		if (count === 0) return [];
		const computers = count === 1 ? "a computer" : `${count} computers`;
		return [{ level: "warn", ...item(computers) }];
	};
	return [
		...line(false, (computers) => ({
			id: "memory-held-back",
			title: `Memory holds ${computers} back: decide what counts`,
			detail:
				"A Yes is in force there, and the same computer said No or “Only facts” over another connection. Nothing of the newer answer is taken until you count it, in Memory, Computers.",
			href: "/memory/computers",
		})),
		...line(true, (computers) => ({
			id: "memory-held-blocked",
			title: `Memory holds ${computers} back: No on all computers`,
			detail:
				"A Yes is in force there, and a project of the same computer is under No on all computers. Nothing is taken until you lift that, in Memory, Projects. Where the block is to stay, answer No for that folder over the connection with the Yes: that ends this line.",
			href: "/memory/projects",
		})),
	];
}

/** `device`'s own answers for the project, with what the owner said counts in their place. */
export function answersFor(db: Db, project: string, device: string) {
	return saying(db, project, device)
		.filter((e) => e.device === device && e.project === project)
		.map((e) => e.answer);
}
