import {
	JobId,
	listHasNotes,
	MemoryAgentContent,
	MemoryAgentFileName,
	MemoryAgentFolder,
	MemoryAgentRights,
	MemoryAgentVersionId,
	MemoryAgentVersions,
	MemoryAppSearchReply,
	MemoryChatReminder,
	MemoryClaudeMem,
	MemoryClaudeMemStart,
	MemoryComputer,
	MemoryComputerChange,
	MemoryComputerEffect,
	MemoryComputerLinks,
	MemoryConversation,
	MemoryConversationNotes,
	MemoryDays,
	MemoryDaysRequest,
	MemoryDelete,
	MemoryDeleteSize,
	MemoryDrawSettings,
	MemoryExportLink,
	MemoryFactKind,
	MemoryFactState,
	MemoryGithubOwner,
	MemoryGithubStatus,
	MemoryId,
	MemoryImportedDraw,
	MemoryImportStart,
	MemoryImportStatus,
	MemoryInvite,
	MemoryKeepMonths,
	MemoryLimits,
	MemoryList,
	MemoryLocation,
	MemoryNoteAdd,
	MemoryNotesStatus,
	MemoryNotesWho,
	MemoryNoteUsage,
	MemoryNoteUsageRequest,
	MemoryOverview,
	MemoryPageChoice,
	MemoryProjectDetail,
	MemoryProjectSummary,
	MemoryReceiving,
	MemorySearchRequest,
	MemorySessionPage,
	MemorySortModel,
	MemorySpend,
	MemorySpendRequest,
	MemoryStorage,
	MemoryTimeline,
	MemoryTimelineRequest,
	MemoryTimelineSettings,
	MemoryWeek,
	MemoryWeekRequest,
	NeoError,
	panelOrigin,
} from "@neo/shared";
import { z } from "zod";
import { auditActor, writeAudit } from "../auth/audit.js";
import type { Context } from "../context.js";
import { agentFolder, agentVersions } from "../memory/agent-files/views.js";
import { MemoryLater } from "../memory/errors.js";
import { MEMORY_EXPORT_PATH } from "../memory/export.js";
import { IndexDown } from "../memory/index/client.js";
import { monthsBefore } from "../memory/keep.js";
import {
	authedProcedure,
	consumeConfirmation,
	criticalStep,
	router,
} from "../trpc.js";
import { memoryPagesRoutes } from "./memory-pages.js";

// what `memory-pages.ts` builds its calls with: the same gate, the same audit
export type { audit, memoryOf, panelOnly };

// The Memory app's calls. Everything here is the owner's: a token session is refused before anything else. What opens more
// (a computer's view, receiving), exports or deletes for good asks for the password. No call puts a conversation's text into
// an error or the audit log, and no search text travels in an address (the search is a POST).

const panelOnly = authedProcedure.use(({ ctx, next }) => {
	if (ctx.session.tokenId !== undefined || ctx.apiToken !== undefined)
		throw new NeoError("FORBIDDEN", "Memory is managed in the panel.");
	return next();
});

function memoryOf(ctx: Context) {
	const memory = ctx.services.memory;
	if (!memory) throw new NeoError("UNAVAILABLE", "Memory is switched off");
	return memory;
}

/** Before anything goes by age: not while a restore still has files to put back. */
function notWhileRestoring(memory: ReturnType<typeof memoryOf>) {
	if (memory.restore.pending())
		throw new NeoError(
			"CONFLICT",
			"The conversations are still being put back after a restore",
		);
}

/** The ways a call ends when the index process did not answer. */
const NOT_RUNNING = new Set(["unreachable", "closed", "timeout", "waiting"]);

/** `target`, and every value of `detail`: an id, never a name. */
const audit = (
	ctx: Context,
	action: string,
	target?: string,
	detail?: Record<string, string>,
) =>
	writeAudit(ctx.deps.db, ctx.deps.clock(), {
		...auditActor(ctx),
		action,
		target,
		detail,
		ip: ctx.ip,
	});

/** A disk or share that cannot be reached is an answer to try again, not an internal error. */
async function reaching<T>(task: () => Promise<T>): Promise<T> {
	try {
		return await task();
	} catch (error) {
		if (!(error instanceof MemoryLater)) throw error;
		throw new NeoError(
			"UNAVAILABLE",
			"The conversations cannot be reached right now",
		);
	}
}

const Project = z.strictObject({ project: MemoryId });
const Devices = z.array(MemoryId).min(1).max(1000);

const projects = router({
	list: panelOnly
		.output(z.array(MemoryProjectSummary))
		.query(({ ctx }) => memoryOf(ctx).views.projects()),
	get: panelOnly
		.input(Project)
		.output(MemoryProjectDetail)
		.query(({ ctx, input }) => memoryOf(ctx).views.project(input.project)),
	sessions: panelOnly
		.input(
			z.strictObject({
				project: MemoryId,
				cursor: z.string().max(200).optional(),
			}),
		)
		.output(MemorySessionPage)
		.query(({ ctx, input }) =>
			memoryOf(ctx).views.sessions(input.project, input.cursor),
		),
	/** Also how a waiting folder is answered. The computer may be in another project afterwards. */
	setAnswer: panelOnly
		.input(
			z.strictObject({
				project: MemoryId,
				device: MemoryId,
				answer: z.enum(["yes", "facts", "no"]),
			}),
		)
		.output(Project)
		.mutation(({ ctx, input }) => {
			const project = memoryOf(ctx).projects.answerInApp(
				input.project,
				input.device,
				input.answer,
			);
			audit(ctx, "memory.project.answer", input.project);
			return { project };
		}),
	/** "Keep to itself". Letting it go again shares more, so that asks for the password. */
	keepApart: panelOnly
		.input(z.strictObject({ project: MemoryId, apart: z.boolean() }))
		.mutation(({ ctx, input }) => {
			const memory = memoryOf(ctx);
			if (!input.apart) consumeConfirmation(ctx);
			memory.projects.keepApart(input.project, input.apart);
			audit(ctx, "memory.project.apart", input.project, {
				apart: input.apart ? "on" : "off",
			});
		}),
	/** "No on all computers", and taking it back. */
	block: panelOnly
		.input(z.strictObject({ project: MemoryId, blocked: z.boolean() }))
		.mutation(({ ctx, input }) => {
			memoryOf(ctx).projects.block(input.project, input.blocked);
			audit(ctx, "memory.project.block", input.project);
		}),
	/** "Keep" of "keep or delete what is stored?"; Delete is `storage.delete` with these computers. */
	keep: panelOnly
		.input(z.strictObject({ project: MemoryId, devices: Devices }))
		.mutation(({ ctx, input }) => {
			const memory = memoryOf(ctx);
			for (const device of input.devices)
				memory.projects.keep(input.project, device);
			audit(ctx, "memory.project.keep", input.project);
		}),
	// critical: the whole project goes, its name and answers too
	forget: panelOnly
		.use(criticalStep)
		.input(Project.extend(MemoryPageChoice.shape))
		.mutation(async ({ ctx, input }) => {
			const { project, ...choice } = input;
			await memoryOf(ctx).removal.forget(project, choice);
			audit(ctx, "memory.project.forget", project);
		}),
});

const computers = router({
	list: panelOnly
		.output(z.array(MemoryComputer))
		.query(({ ctx }) => memoryOf(ctx).views.computers()),
	/** Which connections the owner named the same computer. */
	links: panelOnly
		.output(MemoryComputerLinks)
		.query(({ ctx }) => memoryOf(ctx).computerLinks.list()),
	/** What naming, taking back or counting would hold back or give again. Changes nothing, so it asks for nothing. */
	preview: panelOnly
		.input(MemoryComputerChange)
		.output(z.array(MemoryComputerEffect))
		.query(({ ctx, input }) => memoryOf(ctx).computerLinks.preview(input)),
	/** "Remove access": it can no longer send or search; what it sent stays. */
	remove: panelOnly
		.input(z.strictObject({ device: MemoryId }))
		.mutation(({ ctx, input }) => {
			if (!memoryOf(ctx).devices.remove(input.device))
				throw new NeoError("NOT_FOUND", "No such computer");
			audit(ctx, "memory.computer.remove", input.device);
		}),
	/**
	 * "This is the same computer as …": the strictest of what either says holds for what the other sent. It only holds
	 * back, so it asks for no password.
	 */
	same: panelOnly
		.input(z.strictObject({ device: MemoryId, as: MemoryId }))
		.mutation(({ ctx, input }) => {
			memoryOf(ctx).devices.same(input.device, input.as);
			audit(ctx, "memory.computer.same", input.device, { as: input.as });
		}),
	/** Takes a wrong `same` back. It gives back what was, so it asks for the password. */
	notSame: panelOnly
		.input(z.strictObject({ device: MemoryId, as: MemoryId }))
		.mutation(({ ctx, input }) => {
			consumeConfirmation(ctx);
			memoryOf(ctx).devices.notSame(input.device, input.as);
			audit(ctx, "memory.computer.notSame", input.device, { as: input.as });
		}),
	/**
	 * The answer this computer has for the project now counts for everything it sent over its other connections too. It
	 * gives more, so it asks for the password.
	 */
	countNow: panelOnly
		.input(z.strictObject({ device: MemoryId, project: MemoryId }))
		.mutation(({ ctx, input }) => {
			consumeConfirmation(ctx);
			memoryOf(ctx).projects.countNow(input.project, input.device);
			audit(ctx, "memory.computer.countNow", input.project, {
				device: input.device,
			});
		}),
	/** The further projects a computer may search and read. A project more asks for the password. */
	setGrants: panelOnly
		.input(
			z.strictObject({
				device: MemoryId,
				projects: z.array(MemoryId).max(1000),
			}),
		)
		.mutation(({ ctx, input }) => {
			const memory = memoryOf(ctx);
			const computer = memory.views
				.computers()
				.find((c) => c.id === input.device && c.removedAt === null);
			if (!computer) throw new NeoError("NOT_FOUND", "No such computer");
			const have = new Set(computer.granted);
			const added = input.projects.filter((id) => !have.has(id));
			if (added.length > 0) {
				const known = new Set(memory.views.projects().map((p) => p.id));
				if (!added.every((id) => known.has(id)))
					throw new NeoError("NOT_FOUND", "No such project");
				consumeConfirmation(ctx);
			}
			for (const id of added) memory.projects.grant(input.device, id, true);
			for (const id of have)
				if (!input.projects.includes(id))
					memory.projects.grant(input.device, id, false);
			audit(ctx, "memory.computer.grant", input.device);
		}),
});

/** The shared folder "Agent files". No audit line carries a file name. */
function shared(ctx: Context) {
	const { agentFiles } = memoryOf(ctx);
	if (!agentFiles)
		throw new NeoError("UNAVAILABLE", "The shared folder is not available");
	return agentFiles;
}
const AgentName = z.strictObject({ name: MemoryAgentFileName });

const agentFiles = router({
	list: panelOnly
		.output(MemoryAgentFolder)
		.query(({ ctx }) => agentFolder(ctx.deps.db, memoryOf(ctx).agentFiles)),
	read: panelOnly
		.input(AgentName.extend({ offset: z.number().int().min(0).optional() }))
		.output(MemoryAgentContent)
		.query(async ({ ctx, input }) => {
			const files = shared(ctx);
			const found = await files.read(input.name, input.offset);
			// seen by the owner: what agents read no longer says that nobody looked
			if (!input.offset) await files.looked(input.name);
			return found;
		}),
	delete: panelOnly.input(AgentName).mutation(async ({ ctx, input }) => {
		await shared(ctx).delete(input.name);
		audit(ctx, "memory.agentFiles.delete");
	}),
	versions: panelOnly
		.input(AgentName)
		.output(MemoryAgentVersions)
		.query(({ ctx, input }) =>
			agentVersions(ctx.deps.db, shared(ctx), input.name),
		),
	readVersion: panelOnly
		.input(
			AgentName.extend({
				id: MemoryAgentVersionId,
				offset: z.number().int().min(0).optional(),
			}),
		)
		.output(MemoryAgentContent)
		.query(({ ctx, input }) =>
			shared(ctx).readVersion(input.name, input.id, input.offset),
		),
	restore: panelOnly
		.input(AgentName.extend({ id: MemoryAgentVersionId }))
		.mutation(async ({ ctx, input }) => {
			await shared(ctx).restore(input.name, input.id);
			audit(ctx, "memory.agentFiles.restore");
		}),
	rights: panelOnly
		.output(MemoryAgentRights)
		.query(({ ctx }) => memoryOf(ctx).agentRights.get()),
	setAssistant: panelOnly
		.input(z.strictObject({ allowed: z.boolean() }))
		.mutation(({ ctx, input }) => {
			// more for the Assistant asks for the password, as a computer does
			if (input.allowed && !memoryOf(ctx).agentRights.assistant())
				consumeConfirmation(ctx);
			memoryOf(ctx).agentRights.setAssistant(input.allowed);
			audit(ctx, "memory.agentFiles.assistant", String(input.allowed));
		}),
	setComputer: panelOnly
		.input(z.strictObject({ device: MemoryId, allowed: z.boolean() }))
		.mutation(({ ctx, input }) => {
			const rights = memoryOf(ctx).agentRights;
			if (input.allowed && !rights.computer(input.device))
				consumeConfirmation(ctx);
			rights.setComputer(input.device, input.allowed);
			audit(ctx, "memory.agentFiles.computer", input.device);
		}),
});

/** What happened, over all computers. A note's text is in no audit line. */
const timeline = router({
	range: panelOnly
		.input(MemoryTimelineRequest)
		.output(MemoryTimeline)
		.query(({ ctx, input }) => {
			const views = memoryOf(ctx).activityViews;
			views.rememberZone(input.zone);
			return views.timeline(input);
		}),
	// a change, not a read: it may ask a model, which costs money
	answer: panelOnly
		.input(MemoryWeekRequest)
		.output(MemoryWeek)
		.mutation(({ ctx, input }) => {
			audit(ctx, "memory.timeline.answer");
			return reaching(() => memoryOf(ctx).weekAnswer.answer(input));
		}),
	place: panelOnly
		.input(
			z.strictObject({
				session: MemoryId,
				at: z.number().int().nonnegative(),
			}),
		)
		.output(z.strictObject({ number: z.number().int().positive().nullable() }))
		.query(({ ctx, input }) =>
			reaching(async () => ({
				number: await memoryOf(ctx).views.place(input.session, input.at),
			})),
		),
	noteAdd: panelOnly
		.input(MemoryNoteAdd)
		.output(z.strictObject({ id: MemoryId }))
		.mutation(({ ctx, input }) => {
			const id = memoryOf(ctx).activity.notes.add(
				input.project,
				input.at,
				input.text,
			);
			audit(ctx, "memory.timeline.noteAdd", id);
			return { id };
		}),
	noteDelete: panelOnly
		.input(z.strictObject({ id: MemoryId }))
		.mutation(({ ctx, input }) => {
			memoryOf(ctx).activity.notes.delete(input.id);
			audit(ctx, "memory.timeline.noteDelete", input.id);
		}),
	settings: panelOnly
		.output(MemoryTimelineSettings)
		.query(({ ctx }) => memoryOf(ctx).activityViews.settings()),
	setSettings: panelOnly
		.input(MemoryTimelineSettings)
		.mutation(({ ctx, input }) => {
			memoryOf(ctx).activityViews.setSettings(input);
			audit(ctx, "memory.timeline.settings");
		}),
});

/** How much of the Claude limits is used, and by what. */
const usage = router({
	limits: panelOnly
		.input(z.strictObject({ back: z.number().int().min(0).max(4).optional() }))
		.output(MemoryLimits)
		.query(({ ctx, input }) =>
			memoryOf(ctx).activityViews.limits(input.back ?? 0),
		),
	spend: panelOnly
		.input(MemorySpendRequest)
		.output(MemorySpend)
		.query(({ ctx, input }) => memoryOf(ctx).activityViews.spend(input)),
	days: panelOnly
		.input(MemoryDaysRequest)
		.output(MemoryDays)
		.query(({ ctx, input }) => memoryOf(ctx).activityViews.days(input)),
	/** Whether folders answered No are counted. */
	countNo: panelOnly
		.output(z.strictObject({ on: z.boolean() }))
		.query(({ ctx }) => ({ on: memoryOf(ctx).counts.enabled() })),
	setCountNo: panelOnly
		.input(z.strictObject({ on: z.boolean() }))
		.mutation(({ ctx, input }) => {
			memoryOf(ctx).counts.setEnabled(input.on);
			audit(ctx, "memory.usage.countNo", input.on ? "on" : "off");
		}),
	deleteCounts: panelOnly.mutation(async ({ ctx }) => {
		await memoryOf(ctx).removal.counts();
		audit(ctx, "memory.usage.deleteCounts");
	}),
});

/** Pull requests asked from GitHub. A key goes in and is in no answer and no audit line. */
const github = router({
	status: panelOnly
		.output(MemoryGithubStatus)
		.query(({ ctx }) => memoryOf(ctx).github.status()),
	setOn: panelOnly
		.input(z.strictObject({ on: z.boolean() }))
		.mutation(({ ctx, input }) => {
			const { github } = memoryOf(ctx);
			github.setOn(input.on);
			audit(ctx, "memory.github.setOn", input.on ? "on" : "off");
			void github.tick();
		}),
	setKey: panelOnly
		.input(
			z.strictObject({ owner: MemoryGithubOwner, key: z.string().max(300) }),
		)
		.mutation(({ ctx, input }) => {
			const { github } = memoryOf(ctx);
			github.setKey(input.owner, input.key);
			audit(ctx, "memory.github.setKey", input.owner);
			void github.tick();
		}),
	removeKey: panelOnly
		.input(z.strictObject({ owner: MemoryGithubOwner }))
		.mutation(({ ctx, input }) => {
			memoryOf(ctx).github.removeKey(input.owner);
			audit(ctx, "memory.github.removeKey", input.owner);
		}),
	checkNow: panelOnly.mutation(async ({ ctx }) => {
		await memoryOf(ctx).github.checkNow();
	}),
});

const storage = router({
	/** "Rebuild index": search goes on with the old one until the new one is complete. */
	rebuild: panelOnly.mutation(async ({ ctx }) => {
		const { rebuild } = memoryOf(ctx);
		if (!rebuild) throw new NeoError("UNAVAILABLE", "Search is not ready yet");
		await rebuild();
		audit(ctx, "memory.index.rebuild");
	}),
	get: panelOnly
		.output(MemoryStorage)
		.query(({ ctx }) => memoryOf(ctx).views.storage()),
	/** How much would go when conversations are kept only this long. */
	keepSize: panelOnly
		.input(z.strictObject({ keepMonths: MemoryKeepMonths }))
		.output(MemoryDeleteSize)
		.query(({ ctx, input }) =>
			input.keepMonths === null
				? { sessions: 0, bytes: 0, facts: 0, notes: 0, summaries: 0 }
				: memoryOf(ctx).removal.sizeBefore(
						monthsBefore(ctx.deps.clock(), input.keepMonths),
					),
		),
	/** A shorter time deletes what is older at once; then it asks for the password. */
	setKeep: panelOnly
		.input(z.strictObject({ keepMonths: MemoryKeepMonths }))
		.output(MemoryStorage)
		.mutation(async ({ ctx, input }) => {
			const memory = memoryOf(ctx);
			const before =
				input.keepMonths === null
					? null
					: monthsBefore(ctx.deps.clock(), input.keepMonths);
			const goes = before !== null && memory.removal.anyBefore(before);
			if (goes) {
				notWhileRestoring(memory);
				consumeConfirmation(ctx);
			}
			memory.keep.setMonths(input.keepMonths);
			// chosen now: the question after a restore is answered
			if (!memory.restore.pending()) memory.restore.confirmKeep();
			if (goes) await memory.removal.deleteBefore(before);
			audit(ctx, "memory.keep.set", String(input.keepMonths ?? "no-limit"));
			return memory.views.storage();
		}),
	deleteSize: panelOnly
		.input(MemoryDelete)
		.output(MemoryDeleteSize)
		.query(({ ctx, input }) => memoryOf(ctx).removal.size(input)),
	// critical: gone for good
	delete: panelOnly
		.use(criticalStep)
		.input(MemoryDelete)
		.output(MemoryDeleteSize)
		.mutation(async ({ ctx, input }) => {
			const memory = memoryOf(ctx);
			// the ages in the database may still be those of the backup
			if (input.by === "age") notWhileRestoring(memory);
			const deleted = await memory.removal.delete(input);
			audit(
				ctx,
				"memory.delete",
				input.by === "project"
					? input.project
					: input.by === "device"
						? input.device
						: input.by,
			);
			return deleted;
		}),
	move: panelOnly
		.input(z.strictObject({ to: MemoryLocation }))
		.output(z.strictObject({ job: JobId }))
		.mutation(async ({ ctx, input }) => {
			const job = await memoryOf(ctx).startMove(input.to);
			audit(ctx, "memory.move", input.to);
			return { job };
		}),
	stopMove: panelOnly.mutation(async ({ ctx }) => {
		await reaching(() => memoryOf(ctx).stopMove());
		audit(ctx, "memory.move.stop");
	}),
	// critical: every conversation in clear text
	export: panelOnly
		.use(criticalStep)
		.output(MemoryExportLink)
		.mutation(({ ctx }) => {
			const ticket = memoryOf(ctx).export.ticket(ctx.session.id);
			audit(ctx, "memory.export");
			return { url: `${MEMORY_EXPORT_PATH}/${ticket}` };
		}),
});

const Fact = z.strictObject({ id: MemoryId });
const FactIds = z.strictObject({ ids: z.array(MemoryId).min(1).max(200) });
const FactFilter = z.strictObject({
	project: MemoryId.nullable().optional(),
	kind: MemoryFactKind.optional(),
	how: z.enum(["said", "seen", "guess"]).optional(),
	state: MemoryFactState.optional(),
	doubt: z.boolean().optional(),
	faded: z.boolean().optional(),
	since: z.number().int().nonnegative().optional(),
	session: MemoryId.optional(),
	cursor: z.string().max(200).optional(),
	limit: z.number().int().min(1).max(200).optional(),
});
/** Longer than a fact may be, so that the store says what is wrong. */
const FactText = z.string().max(20_000);

const Topic = z.strictObject({ id: MemoryId });
/** Longer than a topic's name may be, so that the store says what is wrong. */
const TopicName = z.string().max(200);

// A topic's name came out of collected text: no audit entry and no logged address holds one.
const topics = router({
	list: panelOnly.query(({ ctx }) => memoryOf(ctx).links.list()),
	get: panelOnly
		.input(Topic)
		.query(({ ctx, input }) => memoryOf(ctx).links.get(input.id)),
	map: panelOnly
		.input(z.strictObject({ project: MemoryId.optional() }))
		.query(({ ctx, input }) => memoryOf(ctx).links.map(input.project)),
	ofProject: panelOnly
		.input(Project)
		.query(({ ctx, input }) => memoryOf(ctx).links.ofProject(input.project)),
	ofFact: panelOnly
		.input(Fact)
		.query(({ ctx, input }) => memoryOf(ctx).links.ofFact(input.id)),
	add: panelOnly
		.input(z.strictObject({ fact: MemoryId, name: TopicName }))
		.mutation(({ ctx, input }) => {
			memoryOf(ctx).links.add(input.fact, input.name);
		}),
	remove: panelOnly
		.input(z.strictObject({ fact: MemoryId, topic: MemoryId }))
		.mutation(({ ctx, input }) => {
			memoryOf(ctx).topics.remove(input.fact, input.topic);
		}),
	rename: panelOnly
		.input(Topic.extend({ name: TopicName }))
		.mutation(({ ctx, input }) => {
			memoryOf(ctx).topics.rename(input.id, input.name);
			audit(ctx, "memory.topic.rename", input.id);
		}),
	merge: panelOnly
		.input(Topic.extend({ into: MemoryId }))
		.mutation(({ ctx, input }) => {
			memoryOf(ctx).topics.merge(input.id, input.into);
			audit(ctx, "memory.topic.merge", input.id);
		}),
	unmerge: panelOnly.input(Topic).mutation(({ ctx, input }) => {
		memoryOf(ctx).topics.unmerge(input.id);
		audit(ctx, "memory.topic.unmerge", input.id);
	}),
	hide: panelOnly
		.input(Topic.extend({ hidden: z.boolean() }))
		.mutation(({ ctx, input }) => {
			memoryOf(ctx).topics.hide(input.id, input.hidden);
			audit(ctx, "memory.topic.hide", input.id);
		}),
});

function sortingOf(ctx: Context) {
	const { sorting } = memoryOf(ctx);
	if (!sorting)
		throw new NeoError("UNAVAILABLE", "Sorting in cannot be done here");
	return sorting;
}

/** The most the owner was shown it may cost, in micro-dollars. */
const Cap = z.number().int().positive().max(1_000_000_000);

// What sends to Anthropic asks for the password: starting, and going on.
const sort = router({
	view: panelOnly.query(({ ctx }) => memoryOf(ctx).sorting?.view() ?? null),
	estimate: panelOnly.query(({ ctx }) => sortingOf(ctx).estimate()),
	start: panelOnly
		.input(z.strictObject({ model: MemorySortModel, capMicros: Cap }))
		.mutation(async ({ ctx, input }) => {
			const sorting = sortingOf(ctx);
			consumeConfirmation(ctx);
			await sorting.start(input.model, input.capMicros);
			audit(ctx, "memory.sort.start", input.model);
		}),
	goOn: panelOnly
		.input(z.strictObject({ capMicros: Cap }))
		.mutation(async ({ ctx, input }) => {
			const sorting = sortingOf(ctx);
			consumeConfirmation(ctx);
			await sorting.goOn(input.capMicros);
			audit(ctx, "memory.sort.goon");
		}),
	stop: panelOnly.mutation(async ({ ctx }) => {
		await sortingOf(ctx).stop();
		audit(ctx, "memory.sort.stop");
	}),
	undo: panelOnly.mutation(async ({ ctx }) => {
		await sortingOf(ctx).undo();
		audit(ctx, "memory.sort.undo");
	}),
});

// A fact's text is in no audit entry and in no address that is logged: the entries name ids.
const facts = router({
	list: panelOnly
		.input(FactFilter)
		.query(({ ctx, input }) => memoryOf(ctx).factsApp.list(input)),
	get: panelOnly
		.input(Fact)
		.query(({ ctx, input }) => memoryOf(ctx).factsApp.get(input.id)),
	add: panelOnly
		.input(
			z.strictObject({
				project: MemoryId.nullable(),
				kind: MemoryFactKind,
				text: FactText,
			}),
		)
		.mutation(({ ctx, input }) => {
			const fact = memoryOf(ctx).factsApp.add(input);
			audit(ctx, "memory.fact.add", fact.id);
			return fact;
		}),
	correct: panelOnly
		.input(z.strictObject({ id: MemoryId, text: FactText }))
		.mutation(({ ctx, input }) => {
			const memory = memoryOf(ctx);
			const fact = memory.factsApp.row(
				memory.facts.correct(input.id, input.text),
			);
			audit(ctx, "memory.fact.correct", fact.id);
			return fact;
		}),
	/** "Not true": what it had replaced is current again. */
	wrong: panelOnly
		.input(
			// `shown`: the other wordings the page showed; unseen ones stay
			FactIds.extend({ shown: z.array(MemoryId).max(500).optional() }),
		)
		.mutation(({ ctx, input }) => {
			memoryOf(ctx).facts.markWrong(input.ids, input.shown);
		}),
	restore: panelOnly.input(Fact).mutation(({ ctx, input }) => {
		memoryOf(ctx).facts.restore(input.id);
	}),
	replace: panelOnly
		.input(z.strictObject({ old: MemoryId, by: MemoryId }))
		.mutation(({ ctx, input }) => {
			memoryOf(ctx).facts.replace(input.old, input.by);
			audit(ctx, "memory.fact.replace", input.by);
		}),
	pin: panelOnly
		.input(z.strictObject({ id: MemoryId, on: z.boolean() }))
		.mutation(({ ctx, input }) => {
			memoryOf(ctx).facts.pin(input.id, input.on);
		}),
	delete: panelOnly.input(FactIds).mutation(({ ctx, input }) => {
		// a fact is shown once however often it was said, so deleting it takes all that say it
		const ids = memoryOf(ctx).facts.together(input.ids);
		memoryOf(ctx).facts.delete(ids);
		for (const id of ids) audit(ctx, "memory.fact.delete", id);
	}),
	/** A faded fact is back, and stays. */
	keep: panelOnly.input(Fact).mutation(({ ctx, input }) => {
		memoryOf(ctx).facts.keep(input.id);
	}),
	/** "Not the same": this one leaves its group, for good. */
	split: panelOnly.input(Fact).mutation(({ ctx, input }) => {
		memoryOf(ctx).facts.split(input.id);
	}),
	/** "It is true": the owner takes it as theirs. */
	confirm: panelOnly
		.input(
			z.strictObject({
				id: MemoryId,
				/** The other facts that say the same whose words the page showed. */
				shown: z.array(MemoryId).max(500).optional(),
			}),
		)
		.mutation(({ ctx, input }) => {
			memoryOf(ctx).facts.confirm(input.id, input.shown);
			audit(ctx, "memory.fact.confirm", input.id);
		}),
	told: panelOnly
		.input(Project)
		.query(({ ctx, input }) => memoryOf(ctx).factsApp.told(input.project)),
});

const draw = router({
	status: panelOnly.query(({ ctx }) => memoryOf(ctx).factsApp.status()),
	// what sends more to Anthropic asks for the password: switching on, and a higher limit
	set: panelOnly.input(MemoryDrawSettings).mutation(({ ctx, input }) => {
		const { factsApp } = memoryOf(ctx);
		const have = factsApp.settings();
		if ((input.on && !have.on) || input.limitUsd > have.limitUsd)
			consumeConfirmation(ctx);
		const status = factsApp.setDraw(input);
		audit(ctx, "memory.draw.set", input.on ? "on" : "off");
		return status;
	}),
	/** How many older sessions a project has and what drawing them would cost. Nothing is sent. */
	estimate: panelOnly
		.input(Project)
		.query(({ ctx, input }) =>
			reaching(() => memoryOf(ctx).draw.queue.estimate(input.project)),
		),
	older: panelOnly.input(Project).mutation(({ ctx, input }) => {
		const sessions = memoryOf(ctx).draw.queue.older(input.project);
		audit(ctx, "memory.draw.older", input.project);
		return { sessions };
	}),
	/** Tries the sessions again that were set aside. */
	retry: panelOnly.mutation(({ ctx }) => {
		memoryOf(ctx).draw.queue.retryAll();
	}),
	project: panelOnly
		.input(Project)
		.query(({ ctx, input }) => memoryOf(ctx).factsApp.project(input.project)),
	tryNow: panelOnly
		.input(Project)
		.mutation(({ ctx, input }) => memoryOf(ctx).factsApp.tryNow(input.project)),
	dropText: panelOnly.input(Project).mutation(async ({ ctx, input }) => {
		await memoryOf(ctx).factsApp.dropText(input.project);
		audit(ctx, "memory.draw.drop", input.project);
	}),
	understood: panelOnly.input(Project).mutation(({ ctx, input }) => {
		memoryOf(ctx).factsApp.understood(input.project);
	}),
});

/** The import of claude-mem: which computers have it, switching it on and off, and removing what came. */
const claudeMem = router({
	status: panelOnly
		.output(MemoryClaudeMem)
		.query(({ ctx }) => memoryOf(ctx).claudeMem.status()),
	// the computer then tells the names of its projects without a folder: it sends more, so it asks for the password
	showNames: panelOnly
		.input(z.strictObject({ device: MemoryId }))
		.mutation(({ ctx, input }) => {
			consumeConfirmation(ctx);
			memoryOf(ctx).claudeMem.showNames(input.device);
			audit(ctx, "memory.claudemem.names", input.device);
		}),
	// what sends more asks for the password
	start: panelOnly.input(MemoryClaudeMemStart).mutation(({ ctx, input }) => {
		consumeConfirmation(ctx);
		memoryOf(ctx).claudeMem.start(input);
		audit(ctx, "memory.claudemem.start", input.device);
	}),
	stop: panelOnly
		.input(z.strictObject({ device: MemoryId }))
		.mutation(({ ctx, input }) => {
			memoryOf(ctx).claudeMem.stop(input.device);
			audit(ctx, "memory.claudemem.stop", input.device);
		}),
	// critical: gone for good, and no import brings it back
	remove: panelOnly
		.use(criticalStep)
		.input(z.strictObject({ project: MemoryId.optional() }))
		.output(z.strictObject({ removed: z.number().int().nonnegative() }))
		.mutation(({ ctx, input }) => {
			const removed = memoryOf(ctx).claudeMem.remove(input.project);
			audit(ctx, "memory.claudemem.remove", input.project ?? "all");
			return { removed };
		}),
	// facts from the imported notes: asking the price sends nothing
	facts: panelOnly
		.output(MemoryImportedDraw)
		.query(({ ctx }) => memoryOf(ctx).factsApp.imported()),
	// sends the notes to Anthropic, within the month's limit, as drawing older sessions does
	drawFacts: panelOnly
		.input(z.strictObject({ at: z.number().int().nonnegative() }))
		.mutation(({ ctx, input }) => {
			memoryOf(ctx).draw.queue.drawImported(input.at);
			audit(ctx, "memory.claudemem.facts", "on");
		}),
	stopFacts: panelOnly.mutation(({ ctx }) => {
		memoryOf(ctx).draw.queue.stopImported();
		audit(ctx, "memory.claudemem.facts", "off");
	}),
});

/** Web chats from a ZIP; the file itself comes by `PUT /api/memory/import`. Numbers only, never a word of a chat. */
const imports = router({
	claudeMem,
	status: panelOnly
		.output(MemoryImportStatus)
		.query(({ ctx }) => memoryOf(ctx).imports.status()),
	start: panelOnly.input(MemoryImportStart).mutation(({ ctx, input }) => {
		memoryOf(ctx).imports.start(input.id, input.project);
		audit(ctx, "memory.import.start", input.project ?? "no-project");
	}),
	cancel: panelOnly.mutation(async ({ ctx }) => {
		await memoryOf(ctx).imports.cancel();
		audit(ctx, "memory.import.cancel");
	}),
	reminder: panelOnly
		.output(MemoryChatReminder)
		.query(({ ctx }) => memoryOf(ctx).chatReminder.status()),
	// nothing leaves neod for it, so it asks for no password
	setReminder: panelOnly
		.input(z.strictObject({ on: z.boolean() }))
		.mutation(({ ctx, input }) => {
			memoryOf(ctx).chatReminder.set(input.on);
			audit(ctx, "memory.import.reminder", input.on ? "on" : "off");
		}),
	reminderDone: panelOnly.mutation(({ ctx }) => {
		memoryOf(ctx).chatReminder.done();
	}),
});

const runningNotes = router({
	get: panelOnly
		.output(MemoryNotesStatus)
		.query(({ ctx }) => memoryOf(ctx).runningApp.status()),
	usage: panelOnly
		.input(MemoryNoteUsageRequest)
		.output(MemoryNoteUsage)
		.query(({ ctx, input }) => memoryOf(ctx).runningApp.usage(input)),
	// what sends more asks for the password: a writer switched on or changed, and a computer taken back in
	set: panelOnly
		.input(z.strictObject({ who: MemoryNotesWho }))
		.output(MemoryNotesStatus)
		.mutation(({ ctx, input }) => {
			const { runningApp } = memoryOf(ctx);
			if (input.who !== "off" && input.who !== runningApp.status().who)
				consumeConfirmation(ctx);
			const status = runningApp.set(input.who);
			audit(ctx, "memory.notes.set", input.who);
			return status;
		}),
	except: panelOnly
		.input(z.strictObject({ device: MemoryId, except: z.boolean() }))
		.output(MemoryNotesStatus)
		.mutation(({ ctx, input }) => {
			const { runningApp } = memoryOf(ctx);
			const have = runningApp.status();
			if (
				!input.except &&
				have.who !== "off" &&
				have.except.includes(input.device)
			)
				consumeConfirmation(ctx);
			const status = runningApp.except(input.device, input.except);
			audit(ctx, "memory.notes.except", input.device);
			return status;
		}),
	conversation: panelOnly
		.input(z.strictObject({ session: MemoryId }))
		.output(MemoryConversationNotes)
		.query(({ ctx, input }) =>
			memoryOf(ctx).runningApp.conversation(input.session),
		),
	delete: panelOnly
		.input(z.strictObject({ ids: z.array(MemoryId).min(1).max(200) }))
		.mutation(({ ctx, input }) => {
			memoryOf(ctx).runningApp.delete(input.ids);
			for (const id of input.ids) audit(ctx, "memory.notes.delete", id);
		}),
	deleteAll: panelOnly
		.input(z.strictObject({ session: MemoryId }))
		.mutation(({ ctx, input }) => {
			const ids = memoryOf(ctx).runningApp.deleteAll(input.session);
			for (const id of ids) audit(ctx, "memory.notes.delete", id);
		}),
});

/** The lists a computer ticked with the `neod` command: one click of the owner, then the computer takes them over. */
const lists = router({
	waiting: panelOnly
		.output(z.array(MemoryList))
		.query(({ ctx }) => memoryOf(ctx).lists.waiting()),
	decide: panelOnly
		.input(z.strictObject({ id: MemoryId, confirm: z.boolean() }))
		.mutation(({ ctx, input }) => {
			const memory = memoryOf(ctx);
			const list = memory.lists.find(input.id);
			const gone = new NeoError("NOT_FOUND", "This list no longer waits");
			if (!list) throw gone;
			// the click also starts the import of claude-mem's notes: once for the whole list, with the password
			if (input.confirm && listHasNotes(list.items)) consumeConfirmation(ctx);
			const decided = memory.lists.decide(input.id, input.confirm);
			if (!decided) throw gone;
			if (input.confirm) memory.startListNotes(decided.device);
			audit(ctx, "memory.list.decide", input.id, {
				decision: input.confirm ? "confirmed" : "refused",
			});
		}),
});

export const memoryRouter = router({
	lists,
	runningNotes,
	overview: panelOnly
		.output(MemoryOverview)
		.query(({ ctx }) => memoryOf(ctx).views.overview()),
	projects,
	computers,
	agentFiles,
	timeline,
	usage,
	github,
	storage,
	facts,
	topics,
	sort,
	draw,
	imports,
	// pages, their writing and the map
	...memoryPagesRoutes({ owner: panelOnly, memoryOf, audit }),
	conversations: router({
		/** A part of one conversation, from row `from` on. */
		get: panelOnly
			.input(
				z.strictObject({
					session: MemoryId,
					from: z.number().int().positive().max(1_000_000_000).optional(),
				}),
			)
			.output(MemoryConversation)
			.query(({ ctx, input }) =>
				reaching(() =>
					memoryOf(ctx).views.conversation(input.session, input.from ?? 1),
				),
			),
	}),
	// A mutation so that the client sends it by POST; it changes nothing (access/map.ts counts it as looking).
	// The question is in no audit entry, and no error says more than that search is not ready or not running.
	search: panelOnly
		.input(MemorySearchRequest)
		.output(MemoryAppSearchReply)
		.mutation(async ({ ctx, input }) => {
			const { search } = memoryOf(ctx);
			const notReady = new NeoError("UNAVAILABLE", "Search is not ready yet");
			if (!search) throw notReady;
			try {
				// the owner sees every project
				return await search.search(input, () => ({ projects: null }));
			} catch (error) {
				if (!(error instanceof IndexDown)) throw error;
				if (NOT_RUNNING.has(error.code))
					throw new NeoError("UNAVAILABLE", "Search is not running");
				throw notReady;
			}
		}),
	/** Starts the index and its model, for a search that is about to come. Waits for neither. */
	warm: panelOnly.mutation(({ ctx }) => {
		void memoryOf(ctx).search?.warm();
	}),

	/** "Add a computer": the command to run there, with a code that is good once. */
	invite: panelOnly.output(MemoryInvite).mutation(({ ctx }) => {
		const memory = memoryOf(ctx);
		// Never the name of the tunnel, and nothing the browser says: computers reach neod by its private name only.
		const names = ctx.services.gateway?.names();
		if (!names)
			throw new NeoError(
				"INVALID",
				"Computers reach neod by its private names. Set up private names first.",
			);
		const invite = memory.invite(panelOrigin(names));
		audit(ctx, "memory.invite");
		return invite;
	}),

	receiving: router({
		/** Whether neod takes what computers send, for the overview. */
		state: panelOnly
			.output(MemoryReceiving)
			.query(({ ctx }) => memoryOf(ctx).receiving.state()),

		// A critical call: the owner looked at the answers after the list of decisions was lost or damaged.
		confirm: panelOnly
			.use(criticalStep)
			.output(MemoryReceiving)
			.mutation(({ ctx }) => {
				const memory = memoryOf(ctx);
				try {
					memory.receiving.confirm();
				} catch {
					throw new NeoError(
						"UNAVAILABLE",
						"The list of decisions cannot be written",
					);
				}
				audit(ctx, "memory.receiving.confirm");
				return memory.receiving.state();
			}),

		// critical: yes brings back what may have been deleted, no takes rows out for good
		putBack: panelOnly
			.use(criticalStep)
			.input(z.strictObject({ putBack: z.boolean() }))
			.output(MemoryReceiving)
			.mutation(({ ctx, input }) => {
				const memory = memoryOf(ctx);
				memory.receiving.putBack(input.putBack);
				audit(ctx, "memory.restore.putback", input.putBack ? "yes" : "no");
				return memory.receiving.state();
			}),

		/** The keep time a restore brought back is right. What is older than it goes, so then it asks for the password. */
		confirmKeep: panelOnly.output(MemoryReceiving).mutation(({ ctx }) => {
			const memory = memoryOf(ctx);
			const months = memory.keep.months();
			notWhileRestoring(memory);
			if (
				months !== null &&
				memory.removal.anyBefore(monthsBefore(ctx.deps.clock(), months))
			)
				consumeConfirmation(ctx);
			memory.receiving.confirmKeep();
			audit(ctx, "memory.keep.confirm", String(months ?? "no-limit"));
			return memory.receiving.state();
		}),
	}),
});
