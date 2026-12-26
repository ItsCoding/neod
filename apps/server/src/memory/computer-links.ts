import type {
	MemoryComputerChange,
	MemoryComputerEffect,
	MemoryComputerLinks,
} from "@neo/shared";
import { importSourceOf } from "@neo/shared";
import { asc, eq, isNotNull } from "drizzle-orm";
import type { Db } from "../db/open.js";
import {
	memoryAnswer,
	memoryDevice,
	memoryFact,
	memoryImported,
	memorySame,
	memorySession,
} from "../db/schema.js";
import type { Devices } from "./devices.js";
import { saidByComputer } from "./installation.js";
import type { Projects } from "./projects.js";

// What the screens of the computers need to say before a click: which connections the owner named the same computer, and
// what a change of that would hold back or give again.

export interface ComputerLinks {
	list(): MemoryComputerLinks;
	/** What the change would do to what each computer sent. Nothing is changed. */
	preview(change: MemoryComputerChange): MemoryComputerEffect[];
}

/** Thrown to take a tried change back. */
const TRIED = Symbol("tried");

/**
 * `devices` and `projects` are ones that write nothing to the list of decisions: the database is taken back after a look,
 * the list beside it would not be.
 */
export function createComputerLinks(deps: {
	db: Db;
	devices: Pick<Devices, "same" | "notSame">;
	projects: Pick<Projects, "countNow">;
}): ComputerLinks {
	const { db, devices, projects } = deps;

	/** Every project a computer has stored content in, or a Yes or "Only facts" for: what arrives is refused too. */
	const stored = () => {
		const pairs = new Map<string, { project: string; device: string }>();
		const add = (project: string | null, device: string | null) => {
			if (project === null || device === null || importSourceOf(device)) return;
			pairs.set(`${project} ${device}`, { project, device });
		};
		for (const row of db
			.selectDistinct({
				project: memorySession.projectId,
				device: memorySession.deviceId,
			})
			.from(memorySession)
			.all())
			add(row.project, row.device);
		for (const row of db
			.selectDistinct({
				project: memoryFact.projectId,
				device: memoryFact.deviceId,
			})
			.from(memoryFact)
			.where(isNotNull(memoryFact.deviceId))
			.all())
			add(row.project, row.device);
		for (const row of db
			.selectDistinct({
				project: memoryImported.projectId,
				device: memoryImported.deviceId,
			})
			.from(memoryImported)
			.all())
			add(row.project, row.device);
		for (const row of db
			.select({
				project: memoryAnswer.projectId,
				device: memoryAnswer.deviceId,
				answer: memoryAnswer.answer,
				removedAt: memoryDevice.revokedAt,
			})
			.from(memoryAnswer)
			.innerJoin(memoryDevice, eq(memoryDevice.id, memoryAnswer.deviceId))
			.all())
			if (
				row.removedAt === null &&
				(row.answer === "yes" || row.answer === "facts")
			)
				add(row.project, row.device);
		return [...pairs.values()];
	};

	const apply = (change: MemoryComputerChange) => {
		if (change.type === "same") devices.same(change.device, change.as);
		else if (change.type === "notSame")
			devices.notSame(change.device, change.as);
		else projects.countNow(change.project, change.device);
	};

	return {
		list() {
			const computers = db
				.select({
					id: memoryDevice.id,
					name: memoryDevice.name,
					createdAt: memoryDevice.createdAt,
					removedAt: memoryDevice.revokedAt,
				})
				.from(memoryDevice)
				.orderBy(asc(memoryDevice.createdAt), asc(memoryDevice.id))
				.all()
				.filter((c) => !importSourceOf(c.id));
			const same = db
				.select()
				.from(memorySame)
				.all()
				.map((row) => ({ device: row.deviceId, as: row.asId }));
			return { computers, same };
		},

		preview(change) {
			const pairs = stored();
			const say = () =>
				pairs.map((p) => saidByComputer(db, p.project, p.device));
			const before = say();
			let after = before;
			try {
				db.transaction(() => {
					apply(change);
					after = say();
					throw TRIED;
				});
			} catch (cause) {
				if (cause !== TRIED) throw cause;
			}
			return pairs.flatMap((pair, i) => {
				const from = before[i] ?? "all";
				const to = after[i] ?? "all";
				return from === to ? [] : [{ ...pair, from, to }];
			});
		},
	};
}
