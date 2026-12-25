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

/** A connection said this id of its installation. */
export function installed(db: Db, device: string, hash: string): void {
	db.insert(memoryInstallation)
		.values({ deviceId: device, installation: hash })
		.onConflictDoNothing()
		.run();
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
 * those says, and when the computer last said it. Undefined where nothing holds it back, or it holds back itself.
 */
export function heldBack(
	db: Db,
	project: string,
	device: string,
): MemoryHeldBack | undefined {
	const there = saying(db, project, device);
	if (there.some((e) => e.blocked)) return;
	const own = Math.max(
		0,
		...there.filter((e) => e.device === device).map(holdsBack),
	);
	if (own !== 1 && own !== 2) return;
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

/** Every computer that is held back in a project, for the list of them and the owner's attention. */
export function allHeldBack(db: Db) {
	/** Only a computer of several connections can be held back by another one of them. */
	const several = new Map<string, boolean>();
	const linked = (device: string) => {
		const known = several.get(device) ?? connectionsOf(db, device).size > 1;
		several.set(device, known);
		return known;
	};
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

/** The owner's line for it, until each is counted, answered No or "Only facts" too, or unlinked. */
export function heldAttention(db: Db): AttentionItem[] {
	const computers = new Set(allHeldBack(db).map((held) => held.device)).size;
	if (computers === 0) return [];
	return [
		{
			id: "memory-held-back",
			level: "warn",
			title: `Memory holds ${computers === 1 ? "a computer" : `${computers} computers`} back: decide what counts`,
			detail:
				"A Yes is in force there, and the same computer said No or “Only facts” over another connection. Nothing of the newer answer is taken until you count it, in Memory, Computers.",
			href: "/memory/computers",
		},
	];
}

/** `device`'s own answers for the project, with what the owner said counts in their place. */
export function answersFor(db: Db, project: string, device: string) {
	return saying(db, project, device)
		.filter((e) => e.device === device && e.project === project)
		.map((e) => e.answer);
}
