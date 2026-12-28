import { randomUUID } from "node:crypto";
import {
	ClaudeMemFound,
	type ClaudeMemImportReply,
	type ClaudeMemImportRequest,
	type ClaudeMemWanted,
	importKey,
	type MemoryClaudeMem,
	MemoryClaudeMemProgress,
	type MemoryClaudeMemStart,
	MemoryId,
	NeoError,
	summaryImportKey,
} from "@neo/shared";
import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../../db/open.js";
import {
	memoryAnswer,
	memoryDevice,
	memoryProject,
	setting,
} from "../../db/schema.js";
import { monthsBefore } from "../keep.js";
import type { Lists } from "../lists.js";
import { type Projects, stopFor } from "../projects.js";
import type { Deletion } from "../remove.js";
import type { ImportedItem } from "../running/imported.js";
import type { RunningNotes } from "../running/store.js";
import { givenBy } from "../search.js";

// The import from claude-mem, neod's side. A computer says what claude-mem holds there, the owner switches the import on
// for it and says where the projects without a folder belong, and the computer sends notes and summaries in batches. What
// is taken is decided for every batch: by the folder's answer in force, or by the owner's word for a name. Kept per
// computer in the settings: what it found, whether the import is on, the names, how far it is. Nothing here logs a word.

const KEY = "memory.claudemem";

const Computer = z.object({
	on: z.boolean(),
	/** Claude-mem project (without a folder) to the project the owner gave it. */
	names: z.record(z.string(), MemoryId),
	/** Folders answered Yes that the owner unticked. */
	skip: z.array(z.string()).default([]),
	/** Where lists of the `neod` command started it: these folders and no other one. */
	only: z.array(z.string()).optional(),
	/** Which start of the import is in force: a number no earlier one had. */
	run: z.number().int().default(0),
	/** The owner asked for the names of the projects without a folder. */
	showNames: z.boolean().default(false),
	found: ClaudeMemFound.nullable(),
	progress: MemoryClaudeMemProgress.nullable(),
});
type Computer = z.infer<typeof Computer>;
const State = z.record(z.string(), Computer);

const NEW: Computer = {
	on: false,
	names: {},
	skip: [],
	run: 0,
	showNames: false,
	found: null,
	progress: null,
};

/** What a computer said, without the names of the projects it has no folder for. */
const unnamed = (found: ClaudeMemFound | null): ClaudeMemFound | null => {
	if (!found) return null;
	const { names: _, ...rest } = found;
	return rest;
};

/** What the route answers: the protocol's reply, or one of the two that are a status. */
export type ClaudeMemAnswer =
	{ reply: ClaudeMemImportReply } | { refuse: "later" | "forbidden" };

export interface ClaudeMemImport {
	/** For `hello`: what this computer is asked to import; undefined while the owner has not. */
	wanted(device: string): ClaudeMemWanted | undefined;
	/** For `hello`: whether the owner asked for the names of this computer's projects without a folder. */
	namesAsked(device: string): boolean;
	/** The computer tells the names from its next hello on. Throws `NeoError` as `start` does. */
	showNames(device: string): void;
	/** One request of a computer. `active`: whether it still has its access. */
	receive(
		device: string,
		request: ClaudeMemImportRequest,
		active: () => boolean,
	): Promise<ClaudeMemAnswer>;
	status(): MemoryClaudeMem;
	/** Throws `NeoError` for a computer that never said what it has, or a project that takes nothing. */
	start(input: MemoryClaudeMemStart): void;
	/**
	 * For a list ticked with the `neod` command and confirmed with the password: imports the notes of the folders `ids`,
	 * and of no other that was answered Yes before. False: this computer has not said that claude-mem is there.
	 */
	startList(device: string, ids: readonly string[]): boolean;
	stop(device: string): void;
	/** Deletes everything imported, or what is in one project; returns how many. No import brings it back. */
	remove(project?: string): number;
	/** The owner deletes something: nothing more is imported until they say so again. */
	deleted(what: Deletion): void;
}

export function createClaudeMemImport(deps: {
	db: Db;
	clock: () => number;
	projects: Pick<Projects, "gate">;
	running: Pick<RunningNotes, "addImported" | "imported">;
	/** The keep time in months; null: everything stays. */
	keepMonths(): number | null;
	/** Whether the owner deleted this computer's conversation of this id. */
	gone(device: string, session: string): boolean;
	/** Deletes notes for good, also out of the search index and the Assistant's chats. */
	deleteNotes(ids: string[]): void;
	/** The lists ticked with the `neod` command: what they allowed and has not started ends with a Stop or a deletion. */
	lists?: Pick<Lists, "dropNotes" | "clear">;
}): ClaudeMemImport {
	const { db, clock, projects, running } = deps;

	const read = (): Record<string, Computer> =>
		State.safeParse(
			db.select().from(setting).where(eq(setting.key, KEY)).get()?.value,
		).data ?? {};
	const write = (value: Record<string, Computer>) =>
		db
			.insert(setting)
			.values({ key: KEY, value, updatedAt: clock() })
			.onConflictDoUpdate({
				target: setting.key,
				set: { value, updatedAt: clock() },
			})
			.run();
	const computer = (device: string) => read()[device] ?? NEW;
	const change = (device: string, next: Partial<Computer>) =>
		write({ ...read(), [device]: { ...computer(device), ...next } });
	const offAll = () =>
		write(
			Object.fromEntries(
				Object.entries(read()).map(([id, c]) => [id, { ...c, on: false }]),
			),
		);

	const openProject = (id: string) =>
		db
			.select({ blocked: memoryProject.blocked })
			.from(memoryProject)
			.where(eq(memoryProject.id, id))
			.get()?.blocked === false;
	/**
	 * A name may be taken into a project that is not blocked, where every folder this computer has in it (none, mostly) is
	 * answered Yes: No, "Only facts", Ask later and no answer each send nothing, also where the computer said so over another
	 * connection.
	 */
	const mayTake = (device: string, project: string) =>
		openProject(project) &&
		givenBy(db, project, device) === "all" &&
		db
			.select({ answer: memoryAnswer.answer })
			.from(memoryAnswer)
			.where(
				and(
					eq(memoryAnswer.projectId, project),
					eq(memoryAnswer.deviceId, device),
				),
			)
			.all()
			.every((row) => row.answer === "yes");

	/** The folders answered Yes that nothing is imported of. */
	const leftOut = (device: string, { skip, only }: Computer): string[] => {
		if (!only) return skip;
		const others = db
			.select({ localId: memoryAnswer.localId })
			.from(memoryAnswer)
			.where(
				and(eq(memoryAnswer.deviceId, device), eq(memoryAnswer.answer, "yes")),
			)
			.all()
			.map((row) => row.localId)
			.filter((id) => !only.includes(id));
		return [...new Set([...skip, ...others])];
	};

	const wanted = (device: string): ClaudeMemWanted | undefined => {
		const of = computer(device);
		const { on, names, run } = of;
		const skip = leftOut(device, of);
		return on
			? { names: Object.keys(names), ...(skip.length > 0 && { skip }), run }
			: undefined;
	};

	/** Throws unless this computer has its access and has said that claude-mem is there. */
	function known(device: string): ClaudeMemFound {
		const { found } = computer(device);
		const has = db
			.select({ id: memoryDevice.id })
			.from(memoryDevice)
			.where(and(eq(memoryDevice.id, device), isNull(memoryDevice.revokedAt)))
			.get();
		if (!has || !found)
			throw new NeoError(
				"NOT_FOUND",
				"This computer has not said what claude-mem holds there",
			);
		return found;
	}

	type Batch = Extract<ClaudeMemImportRequest, { progress: unknown }>;
	/** The project the batch goes into, or the answer that ends the request. Asked again after every wait. */
	function look(
		device: string,
		batch: Batch,
	): { project: string; end?: never } | { end: ClaudeMemAnswer } {
		const { on, names, skip, only } = computer(device);
		if (!on) return { end: { reply: { off: true } } };
		if (batch.localId !== undefined) {
			if (
				skip.includes(batch.localId) ||
				(only && !only.includes(batch.localId))
			)
				return { end: { reply: { stop: true, answer: null } } };
			const gate = projects.gate(device, batch.localId);
			// a full Yes only: nothing is imported of an "Only facts" folder
			if (!gate.allowed || gate.store !== "keep")
				return {
					end: {
						reply: gate.allowed
							? { stop: true, answer: "facts" }
							: stopFor(gate),
					},
				};
			// a later No or "Only facts" the computer said over another connection
			const given = givenBy(db, gate.projectId, device);
			if (given !== "all")
				return {
					end: {
						reply: { stop: true, answer: given === "facts" ? "facts" : "no" },
					},
				};
			if ((batch.yesAt ?? null) !== gate.yesAt)
				return { end: { refuse: "later" } };
			return { project: gate.projectId };
		}
		const name = batch.name as string;
		const project = Object.hasOwn(names, name) ? names[name] : undefined;
		if (project === undefined || !mayTake(device, project))
			return { end: { reply: { stop: true, answer: null } } };
		return { project };
	}

	async function itemsOf(
		device: string,
		project: string,
		batch: Batch,
	): Promise<ImportedItem[]> {
		const of = (external: string | undefined) => ({
			project,
			device,
			external: external ?? "",
		});
		return Promise.all([
			...(batch.notes ?? []).map(async (note) => {
				const { hash, session, at, kind, title, text, files } = note;
				return {
					...of(session),
					key: await importKey(project, hash),
					at,
					content: { note: { kind, title, text, files } },
				};
			}),
			...(batch.summaries ?? []).map(async (summary) => {
				const { session, at, asked, done, learned, next } = summary;
				return {
					...of(session),
					key: await summaryImportKey(project, summary.of, summary.created),
					at,
					content: { summary: { asked, done, learned, next } },
				};
			}),
		]);
	}

	return {
		wanted,
		namesAsked: (device) => computer(device).showNames,
		showNames(device) {
			known(device);
			change(device, { showNames: true });
		},
		async receive(device, request, active) {
			if ("found" in request) {
				// names the owner did not ask for are not kept
				change(device, {
					found: computer(device).showNames
						? request.found
						: unnamed(request.found),
				});
				return { reply: { wanted: wanted(device) ?? null } };
			}
			const first = look(device, request);
			if (!("project" in first)) return first.end;
			const items = await itemsOf(device, first.project, request);
			// what was decided meanwhile holds
			const now = look(device, request);
			if (!("project" in now)) return now.end;
			if (now.project !== first.project) return { refuse: "later" };
			if (!active()) return { refuse: "forbidden" };
			const months = deps.keepMonths();
			const cutoff = months === null ? null : monthsBefore(clock(), months);
			const left = { deleted: 0, old: 0 };
			const taken = items.filter((item) => {
				if (item.external !== "" && deps.gone(device, item.external))
					left.deleted++;
				else if (cutoff !== null && item.at < cutoff) left.old++;
				else return true;
				return false;
			});
			const added = running.addImported(taken);
			const reply = {
				stored: added.stored,
				known: added.known,
				deleted: left.deleted + added.deleted,
				old: left.old,
				refused: added.refused,
			};
			const have = computer(device).progress;
			change(device, {
				progress: {
					...request.progress,
					added: (have?.added ?? 0) + reply.stored,
					known: (have?.known ?? 0) + reply.known,
					deleted: (have?.deleted ?? 0) + reply.deleted,
					old: (have?.old ?? 0) + reply.old,
					refused: (have?.refused ?? 0) + reply.refused,
					at: clock(),
				},
			});
			return { reply };
		},
		status() {
			const state = read();
			const computers = db
				.select({ id: memoryDevice.id })
				.from(memoryDevice)
				.where(isNull(memoryDevice.revokedAt))
				.all()
				.flatMap(({ id }) => {
					const of = state[id];
					return of
						? [
								{
									device: id,
									found: of.found,
									on: of.on,
									showNames: of.showNames,
									names: Object.entries(of.names).map(([name, project]) => ({
										name,
										project,
									})),
									skip: leftOut(id, of),
									folders: db
										.select({
											localId: memoryAnswer.localId,
											project: memoryAnswer.projectId,
											answer: memoryAnswer.answer,
										})
										.from(memoryAnswer)
										.where(eq(memoryAnswer.deviceId, id))
										.all(),
									progress: of.progress,
								},
							]
						: [];
				});
			return { computers, imported: running.imported.counts() };
		},
		startList(device, ids) {
			const of = computer(device);
			if (!of.found) return false;
			// an import the owner started for the computer stays as wide as it is; else it is for the lists' folders only
			const only =
				of.on && !of.only
					? undefined
					: [...new Set([...(of.on ? (of.only ?? []) : []), ...ids])];
			change(device, {
				on: true,
				only,
				skip: of.on ? of.skip.filter((id) => !ids.includes(id)) : [],
				// names filed for an earlier import are not taken up again with a list
				...(!of.on && { names: {} }),
				run: Math.max(of.run + 1, clock()),
				progress: null,
			});
			return true;
		},
		start({ device, names, skip = [] }) {
			const found = known(device);
			for (const { name, project } of names) {
				if (!found.names?.some((u) => u.name === name))
					throw new NeoError("NOT_FOUND", "No such claude-mem project");
				if (project !== null && !mayTake(device, project))
					throw new NeoError(
						"CONFLICT",
						"This project takes nothing from this computer",
					);
			}
			// a project of its own, made once: asked again, the name keeps the one it has
			const had = computer(device).names;
			const own = (name: string) => {
				const before = had[name];
				if (before !== undefined && mayTake(device, before)) return before;
				// an id that was never used: a deleted project's stays deleted
				const id = randomUUID();
				db.insert(memoryProject).values({ id, name, createdAt: clock() }).run();
				return id;
			};
			change(device, {
				on: true,
				names: Object.fromEntries(
					names.map((n) => [n.name, n.project ?? own(n.name)]),
				),
				skip,
				only: undefined,
				// the time, so that after a restore no start has a number the computer already had
				run: Math.max(computer(device).run + 1, clock()),
				progress: null,
			});
		},
		stop(device) {
			deps.lists?.dropNotes(device);
			if (read()[device])
				change(device, {
					on: false,
					showNames: false,
					found: unnamed(computer(device).found),
				});
		},
		remove(project) {
			deps.lists?.dropNotes();
			offAll();
			const ids = running.imported.ids(project);
			deps.deleteNotes(ids);
			return ids.length;
		},
		deleted(what) {
			if (!("forget" in what) && what.by === "everything") {
				deps.lists?.clear();
				return write({});
			}
			if (!("forget" in what) && what.by === "device") {
				deps.lists?.dropNotes(what.device);
				const { [what.device]: _, ...rest } = read();
				return write(rest);
			}
			offAll();
			if (!("forget" in what)) return;
			write(
				Object.fromEntries(
					Object.entries(read()).map(([id, c]) => [
						id,
						{
							...c,
							names: Object.fromEntries(
								Object.entries(c.names).filter(([, p]) => p !== what.forget),
							),
						},
					]),
				),
			);
		},
	};
}
