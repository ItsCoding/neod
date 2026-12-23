import { randomUUID } from "node:crypto";
import {
	type AnswerReply,
	type AnswerRequest,
	type HelloRequest,
	type MemoryAnswer,
	NeoError,
	repositoryKey,
} from "@neo/shared";
import { and, eq } from "drizzle-orm";
import type { Db } from "../db/open.js";
import {
	memoryAnswer,
	memoryGrant,
	memoryProject,
	memorySession,
} from "../db/schema.js";

// Projects and the owner's answers. A folder of a computer (its random id) belongs to one project; the answer counts per
// computer and project. A project blocked in the app ("No on all computers") answers No to every computer. All of it is
// synchronous: a question and the write that depends on it happen with nothing in between.

/** The most folders one computer can have here. */
export const MAX_FOLDERS = 1000;

export class TooManyFolders extends Error {
	constructor() {
		super("too many folders");
		this.name = "TooManyFolders";
	}
}

type Entry = typeof memoryAnswer.$inferSelect;
type Project = typeof memoryProject.$inferSelect;

export type Gate =
	| { allowed: true; projectId: string }
	| { allowed: false; answer: MemoryAnswer | null };

export interface Projects {
	/** The answers for these folders of this computer; an unknown one becomes a waiting project. */
	hello(deviceId: string, folders: HelloRequest["folders"]): AnswerReply[];
	answer(deviceId: string, request: AnswerRequest): AnswerReply;
	/** Whether rows of this folder may be stored now. */
	gate(deviceId: string, localId: string): Gate;
	/** The answer of a computer for a project, set in the app. */
	setAnswer(
		projectId: string,
		deviceId: string,
		answer: MemoryAnswer,
		older?: boolean,
	): void;
	/** "No on all computers", and taking it back. */
	block(projectId: string, blocked: boolean): void;
	/** "Keep" after a computer stopped sending. Deleting is not done here. */
	keep(projectId: string, deviceId: string): void;
	grant(deviceId: string, projectId: string, granted: boolean): void;
	/** The projects a computer may search and read: those it sends, and those allowed besides. */
	visible(deviceId: string): string[];
}

export function createProjects(deps: {
	db: Db;
	clock: () => number;
}): Projects {
	const { db, clock } = deps;

	const projectOf = (id: string) =>
		db.select().from(memoryProject).where(eq(memoryProject.id, id)).get();
	const entryOf = (deviceId: string, localId: string) =>
		db
			.select()
			.from(memoryAnswer)
			.where(
				and(
					eq(memoryAnswer.deviceId, deviceId),
					eq(memoryAnswer.localId, localId),
				),
			)
			.get();
	const entriesIn = (projectId: string) =>
		db
			.select()
			.from(memoryAnswer)
			.where(eq(memoryAnswer.projectId, projectId))
			.all();
	const whereEntry = (entry: Entry) =>
		and(
			eq(memoryAnswer.deviceId, entry.deviceId),
			eq(memoryAnswer.localId, entry.localId),
		);
	const hasSessions = (projectId: string, deviceId?: string) =>
		db
			.select({ id: memorySession.id })
			.from(memorySession)
			.where(
				and(
					eq(memorySession.projectId, projectId),
					deviceId ? eq(memorySession.deviceId, deviceId) : undefined,
				),
			)
			.limit(1)
			.get() !== undefined;

	const view = (deviceId: string, localId: string): AnswerReply => {
		const entry = entryOf(deviceId, localId) as Entry;
		const blocked = projectOf(entry.projectId)?.blocked === true;
		return {
			localId,
			answer: blocked ? "no" : entry.answer,
			older: entry.older,
			revision: entry.revision,
		};
	};

	const create = (deviceId: string, localId: string, name: string) => {
		const have = db
			.select({ id: memoryAnswer.localId })
			.from(memoryAnswer)
			.where(eq(memoryAnswer.deviceId, deviceId))
			.all();
		if (have.length >= MAX_FOLDERS) throw new TooManyFolders();
		const projectId = randomUUID();
		db.insert(memoryProject)
			.values({ id: projectId, name, createdAt: clock() })
			.run();
		db.insert(memoryAnswer).values({ projectId, deviceId, localId }).run();
		return entryOf(deviceId, localId) as Entry;
	};

	/** Sets the answer on every folder of this computer in the project. */
	function apply(
		projectId: string,
		deviceId: string,
		answer: MemoryAnswer,
		older: boolean | undefined,
		by: "device" | "app",
	) {
		const blocked = projectOf(projectId)?.blocked === true;
		for (const entry of entriesIn(projectId)) {
			if (entry.deviceId !== deviceId) continue;
			const changed =
				entry.answer !== answer ||
				(older !== undefined && entry.older !== older);
			// a Yes taken back leaves what is stored until the owner says keep or delete
			const keepPending =
				answer === "yes"
					? blocked && entry.keepPending
					: entry.keepPending ||
						(entry.answer === "yes" &&
							(answer === "no" || answer === "facts") &&
							hasSessions(projectId, deviceId));
			db.update(memoryAnswer)
				.set({
					answer,
					older: older ?? entry.older,
					keepPending,
					folder: answer === "no" ? null : entry.folder,
					...(changed
						? {
								revision: entry.revision + 1,
								decidedAt: clock(),
								decidedIn: by,
							}
						: {}),
				})
				.where(whereEntry(entry))
				.run();
		}
	}

	/**
	 * Whether a computer's folder, answered with a Yes, may move into the project that holds its repository. Only a folder that waits (nothing
	 * stored, not blocked) moves, and never into a project another computer said No to. A blocked project takes it: the
	 * folder is then blocked with it, which is what "No on all computers" means.
	 */
	const joinable = (own: Project, holder: Project, deviceId: string) =>
		!own.blocked &&
		!hasSessions(own.id) &&
		(holder.blocked ||
			!entriesIn(holder.id).some(
				(entry) => entry.deviceId !== deviceId && entry.answer === "no",
			));

	function join(from: string, into: string) {
		db.update(memoryAnswer)
			.set({ projectId: into })
			.where(eq(memoryAnswer.projectId, from))
			.run();
		for (const grant of db
			.select()
			.from(memoryGrant)
			.where(eq(memoryGrant.projectId, from))
			.all())
			db.insert(memoryGrant)
				.values({ deviceId: grant.deviceId, projectId: into })
				.onConflictDoNothing()
				.run();
		db.delete(memoryProject).where(eq(memoryProject.id, from)).run();
	}

	return {
		hello: (deviceId, folders) =>
			db.transaction(() => {
				for (const { localId, name } of folders)
					if (!entryOf(deviceId, localId)) create(deviceId, localId, name);
				return folders.map(({ localId }) => view(deviceId, localId));
			}),

		answer: (deviceId, request) =>
			db.transaction(() => {
				const { localId, answer } = request;
				const entry =
					entryOf(deviceId, localId) ?? create(deviceId, localId, request.name);
				const own = projectOf(entry.projectId) as Project;
				let projectId = own.id;
				const key = request.repository
					? repositoryKey(request.repository)
					: null;
				if (key && (answer === "yes" || answer === "facts")) {
					const holder = db
						.select()
						.from(memoryProject)
						.where(eq(memoryProject.repositoryKey, key))
						.get();
					if (!holder && own.repositoryKey === null)
						db.update(memoryProject)
							.set({ repositoryKey: key })
							.where(eq(memoryProject.id, own.id))
							.run();
					else if (
						holder &&
						holder.id !== own.id &&
						// a block reaches "Only facts" too
						(answer === "yes" || holder.blocked) &&
						joinable(own, holder, deviceId)
					) {
						join(own.id, holder.id);
						projectId = holder.id;
					}
				}
				apply(projectId, deviceId, answer, request.older, "device");
				if (request.folder !== undefined)
					db.update(memoryAnswer)
						.set({ folder: request.folder })
						.where(whereEntry(entry))
						.run();
				return view(deviceId, localId);
			}),

		gate(deviceId, localId) {
			const entry = entryOf(deviceId, localId);
			if (!entry) return { allowed: false, answer: null };
			if (projectOf(entry.projectId)?.blocked !== false)
				return { allowed: false, answer: "no" };
			return entry.answer === "yes"
				? { allowed: true, projectId: entry.projectId }
				: { allowed: false, answer: entry.answer };
		},

		setAnswer(projectId, deviceId, answer, older) {
			db.transaction(() => {
				if (!entriesIn(projectId).some((e) => e.deviceId === deviceId))
					throw new NeoError(
						"NOT_FOUND",
						"This computer has no folder in the project",
					);
				apply(projectId, deviceId, answer, older, "app");
			});
		},

		block(projectId, blocked) {
			db.transaction(() => {
				const project = projectOf(projectId);
				if (!project) throw new NeoError("NOT_FOUND", "No such project");
				if (project.blocked === blocked) return;
				db.update(memoryProject)
					.set({ blocked })
					.where(eq(memoryProject.id, projectId))
					.run();
				for (const entry of entriesIn(projectId)) {
					const sending = entry.answer === "yes";
					db.update(memoryAnswer)
						.set({
							revision: entry.revision + 1,
							keepPending: !sending
								? entry.keepPending
								: blocked && hasSessions(projectId, entry.deviceId),
						})
						.where(whereEntry(entry))
						.run();
				}
			});
		},

		keep(projectId, deviceId) {
			db.update(memoryAnswer)
				.set({ keepPending: false })
				.where(
					and(
						eq(memoryAnswer.projectId, projectId),
						eq(memoryAnswer.deviceId, deviceId),
					),
				)
				.run();
		},

		grant(deviceId, projectId, granted) {
			if (granted)
				db.insert(memoryGrant)
					.values({ deviceId, projectId })
					.onConflictDoNothing()
					.run();
			else
				db.delete(memoryGrant)
					.where(
						and(
							eq(memoryGrant.deviceId, deviceId),
							eq(memoryGrant.projectId, projectId),
						),
					)
					.run();
		},

		visible(deviceId) {
			const sends = db
				.select({ id: memoryProject.id })
				.from(memoryAnswer)
				.innerJoin(memoryProject, eq(memoryProject.id, memoryAnswer.projectId))
				.where(
					and(
						eq(memoryAnswer.deviceId, deviceId),
						eq(memoryAnswer.answer, "yes"),
						eq(memoryProject.blocked, false),
					),
				)
				.all();
			const granted = db
				.select({ id: memoryGrant.projectId })
				.from(memoryGrant)
				.where(eq(memoryGrant.deviceId, deviceId))
				.all();
			return [...new Set([...sends, ...granted].map((row) => row.id))];
		},
	};
}
