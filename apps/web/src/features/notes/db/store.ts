// What one open database page knows. The server's answers are the base; the changes of this device that are not answered yet
// lie on top, so that a change shows at once, a refused one goes back, and what another device does never takes one away.
// One request at a time, in the order the changes were made. Undo and redo are the server's inverses of the own changes.
import {
	applyCommand,
	compareOwnOrder,
	type DbCommand,
	type DbDueGroup,
	type DbEntry,
	type DbFilter,
	type DbSchema,
	type DbSort,
	type DbState,
	type DbStats,
	dayOfInstant,
	dbDone,
	dbState,
	type NotesDbApplied,
	type NotesDbEvent,
	type NotesDbGroupInfo,
	type NotesDbInfo,
	type NotesDbPage,
	type NotesDbPlanTypeInput,
	type NotesDbRestored,
	queryEntries,
	renumberCommands,
	sumColumn,
	TITLE_COLUMN,
} from "@neo/shared";
import { TRPCClientError } from "@trpc/client";
import type { NotesDbApi } from "./api";
import { type DbQuestion, questionKey, ReadAnswers } from "./offline-view";
import { plainError } from "./plain-error";
import type { BoardKey, BoardRead } from "./views/board-model";
import {
	type BoardPage,
	moreOfGroup,
	readBoard,
	showsBoard,
} from "./views/board-read";
import { dateOf, type Period } from "./views/calendar-model";
import {
	type CalendarRead,
	calendarAsk,
	periodOf,
	readCalendar,
} from "./views/calendar-read";
import {
	type DueServer,
	type DueView,
	dueView,
	isDueList,
	membershipOf,
} from "./views/todo-model";

export const PART = 100;
const UNDO_STEPS = 50;
/** With more entries read than this, a change is not answered by reading all of them again. */
const LIGHT_FROM = 500;
/** The server knows a request again for an hour: an older one is not sent a second time. */
const RESEND_MS = 50 * 60_000;
const RETRY_MS = 1_000;
const RETRY_MAX_MS = 15_000;
/** How long a line just ticked stays where it was, so that a slip can be taken back. */
export const LINGER_MS = 3_000;

/** No answer of neod: whether it has the change is not known, so the same request is sent again. */
function lost(error: unknown): boolean {
	if (!(error instanceof TRPCClientError) || error.data) return false;
	const status = (error.meta?.response as Response | undefined)?.status;
	return status === undefined || status >= 500 || status === 408;
}

export type DbSent = { ok: true } | { ok: false; message: string };

export type DbQueryState = {
	viewId: string | null;
	search: string;
	/** Instead of the view's: for a filter or order that is not saved (view only). */
	filter?: DbFilter;
	sorts?: DbSort[];
};

export type DbSnapshot = {
	status: "loading" | "ready" | "error";
	error: string | null;
	schema: DbSchema | null;
	stats: DbStats | null;
	hasText: boolean;
	viewId: string | null;
	query: DbQueryState;
	/** The entries shown, in order. */
	rows: DbEntry[];
	total: number;
	hasMore: boolean;
	loadingMore: boolean;
	sums: Record<string, number>;
	groups: NotesDbGroupInfo[] | undefined;
	/** The server's zone and name, and how far its clock is ahead of this device's. */
	timeZone: string;
	serverName: string | undefined;
	skew: number;
	/** A board: what neod counted and read of each group. */
	board: BoardRead | undefined;
	/** A calendar: what was read, and a day of the month or week it shows. */
	calendar: CalendarRead | undefined;
	anchor: string;
	period: Period;
	/** The groups of a board whose next cards are on their way. */
	loadingGroups: ReadonlySet<BoardKey>;
	/** The groups of a to-do list; null for any other view. */
	due: DueView | null;
	/** The entries asked for cannot be read without a connection. */
	unread: boolean;
	/** False while another view's entries are on their way. */
	settled: boolean;
	/** Grows with every change of the database. */
	rev: number;
	/** Whether an entry was deleted for good meanwhile; `entry` still has it as it was. */
	gone(id: string): boolean;
	/** Entries asked for one by one (the entry panel). */
	entry(id: string): DbEntry | undefined;
	online: boolean;
	saving: boolean;
	canUndo: boolean;
	canRedo: boolean;
};

type Job = {
	/** An undo or redo takes its commands from the stack when its turn comes. */
	kind: "change" | "undo" | "redo";
	commandId: string;
	commands: DbCommand[];
	taken?: boolean;
	/** When it was first sent. */
	sentAt?: number;
	ifRev?: number;
	/** A tick: the server decides what "done" means, `commands` only shows it meanwhile. */
	tick?: { entryId: string; done: boolean };
	/** Who waits to hear how it went; a refusal is then theirs to say. */
	done?: (result: DbSent) => void;
};

export type DbStoreOptions = {
	onMessage?: (message: string) => void;
	/** The server says to read everything anew (after the trash, a restore, a restart). */
	onReset?: () => void;
	/** The server took a change of this device (not an undo). */
	onSaved?: (
		commands: readonly DbCommand[],
		repeated?: NotesDbApplied["repeated"],
	) => void;
	/** An undo put away values that were typed since; the database's history keeps them. */
	onHidden?: (count: number) => void;
	timeZone?: string;
	newCommandId?: () => string;
	now?: () => number;
	lightFrom?: number;
};

/** Stores with something not sent yet, so that the page that opens the database again finds them. */
const unsent = new WeakMap<NotesDbApi, Map<string, DbStore>>();
/** `place`: a block in a note, which keeps a store of its own, with its own filter and view. */
export const storeOf = (api: NotesDbApi, id: string, place = ""): DbStore =>
	unsent.get(api)?.get(id + place) ?? new DbStore(api, id, {}, place);

const errorMessage = (error: unknown) =>
	plainError(error, "That did not work.");

/** What of a view decides which entries are read, and how many of them. */
function shapeOf(schema: DbSchema, viewId: string | null): string {
	const view = schema.views.find((v) => v.id === viewId);
	return JSON.stringify([
		schema.columns,
		view?.filter,
		view?.sorts,
		view?.kind,
		view?.groupBy,
		view?.dateBy,
		view?.period,
	]);
}

/** A new filter or order for a view. */
const changesWhatIsShown = (command: DbCommand) =>
	command.op === "view.change" &&
	["filter", "sorts", "kind", "groupBy", "dateBy", "period"].some(
		(key) => key in command.patch,
	);

export class DbStore {
	private info: NotesDbInfo | null = null;
	private list: DbEntry[] = [];
	private page: BoardPage = {
		total: 0,
		next: null,
		sums: {},
	};
	private extras = new Map<string, DbEntry>();
	private query: DbQueryState = { viewId: null, search: "" };
	/** The filter of the place the database is shown in, on top of the view's. */
	private extra: DbFilter | undefined;
	private queue: Job[] = [];
	private undoStack: DbCommand[][] = [];
	private redoStack: DbCommand[][] = [];
	private mine = new Set<string>();
	private pinned: string | null = null;
	/** New entries stay shown, whether the filter wants them or not, until another view or filter is asked for. */
	private held = new Set<string>();
	/** What the sums at hand were worked out as, by column. */
	private sumsFor: Record<string, string> = {};
	private settled = false;
	private answers = new ReadAnswers();
	/** The question that the rows shown answer. */
	private asked = "";
	private unread = false;
	/** Every matching entry has been read: count and sums can be worked out here. */
	private complete = false;
	/** What the entries read last were read as (`shapeOf`). */
	private readAs = "";
	private readOnly = false;
	/** The live connection, the browser's own word, and a change that could not be sent. */
	private link = true;
	private net = true;
	private unreachable = false;
	private retry: ReturnType<typeof setTimeout> | undefined;
	private retryMs = RETRY_MS;
	private sending = false;
	/** The page is closed; what is queued is still sent. */
	private detached = false;
	/** The next read reads every entry that is shown again. */
	private full = false;
	private purged = new Set<string>();
	private loadingMore = false;
	private loadingGroups: ReadonlySet<BoardKey> = new Set();
	private status: DbSnapshot["status"] = "loading";
	private error: string | null = null;
	/** A to-do list: what the server said about its groups. */
	private server: DueServer | null = null;
	private doneOpen = false;
	/** A day of the month or week a calendar shows; null: today. */
	private anchor: string | null = null;
	/** Month or week for one who cannot save that with the view. */
	private period: Period | null = null;
	/** The server's time zone, in which every day is counted, and how far its clock is ahead. */
	private zone: string | undefined;
	private skew = 0;
	private fresh = new Set<string>();
	private lingering = new Map<
		string,
		{
			group: DbDueGroup;
			timer: ReturnType<typeof setTimeout>;
			/** It stays visible only because it was ticked. */
			held: boolean;
		}
	>();
	private listeners = new Set<() => void>();
	private snapshot: DbSnapshot | null = null;
	/** Counts reads, so that an older answer does not replace a newer one. */
	private reads = 0;
	private timer: ReturnType<typeof setTimeout> | undefined;
	private unwatch: (() => void) | null = null;
	private stopped = false;

	constructor(
		private readonly api: NotesDbApi,
		readonly id: string,
		private readonly options: DbStoreOptions,
		private readonly place = "",
	) {}

	start(): void {
		this.stopped = false;
		this.detached = false;
		this.net = navigator.onLine !== false;
		window.addEventListener("online", this.onNetwork);
		window.addEventListener("offline", this.onNoNetwork);
		window.addEventListener("beforeunload", this.onLeave);
		this.full = true;
		void this.reload();
	}

	stop(): void {
		if (this.queue.length) {
			this.detached = true;
			const stores = unsent.get(this.api) ?? new Map<string, DbStore>();
			unsent.set(this.api, stores.set(this.id + this.place, this));
			return;
		}
		this.end();
	}

	private end() {
		this.stopped = true;
		this.stopLingering();
		clearTimeout(this.timer);
		clearTimeout(this.retry);
		window.removeEventListener("online", this.onNetwork);
		window.removeEventListener("offline", this.onNoNetwork);
		window.removeEventListener("beforeunload", this.onLeave);
		this.unwatch?.();
		this.unwatch = null;
		if (unsent.get(this.api)?.get(this.id + this.place) === this)
			unsent.get(this.api)?.delete(this.id + this.place);
	}

	private get online(): boolean {
		return this.link && this.net && !this.unreachable;
	}

	private onNetwork = () => {
		this.net = true;
		this.changed();
		this.sendNow();
		this.refreshSoon(true);
	};

	private onNoNetwork = () => {
		this.net = false;
		this.changed();
	};

	private onLeave = (event: Event) => {
		if (this.queue.length) event.preventDefault();
	};

	/** What waits for its next try is tried at once. */
	private sendNow() {
		if (this.retry === undefined) return;
		clearTimeout(this.retry);
		this.retry = undefined;
		this.retryMs = RETRY_MS;
		void this.run();
	}

	subscribe = (listener: () => void): (() => void) => {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	};

	getSnapshot = (): DbSnapshot => {
		this.snapshot ??= this.build();
		return this.snapshot;
	};

	setHandlers(
		handlers: Pick<
			DbStoreOptions,
			"onMessage" | "onSaved" | "onReset" | "onHidden"
		>,
	): void {
		Object.assign(this.options, handlers);
	}

	private say(message: string) {
		this.options.onMessage?.(message);
	}

	private changed() {
		this.snapshot = null;
		for (const listener of this.listeners) listener();
	}

	// --- reading --------------------------------------------------------------------------------------------------------

	private viewId(schema: DbSchema): string | null {
		const wanted = schema.views.find((v) => v.id === this.query.viewId);
		return (wanted ?? schema.views[0])?.id ?? null;
	}

	private entriesInput(viewId: string | null, cursor?: string) {
		const { search, filter, sorts } = this.query;
		return {
			id: this.id,
			view: viewId ?? undefined,
			filter,
			sorts,
			extra: this.extra,
			search: search.trim() || undefined,
			cursor,
			limit: PART,
			timeZone: this.timeZone(),
		};
	}

	private question(viewId: string | null): DbQuestion {
		const { search, filter, sorts } = this.query;
		const days = this.calendarAsk(viewId);
		const when = days ? `${days.from}:${days.to}` : undefined;
		return { viewId, search, filter, sorts, extra: this.extra, when };
	}

	private today(): string {
		return dayOfInstant(this.now() + this.skew, this.timeZone());
	}

	private calendarAsk(viewId: string | null, schema = this.info?.schema) {
		return schema
			? calendarAsk(schema, viewId, this.anchor ?? this.today(), this.period)
			: null;
	}

	/** Another month or week of a calendar; null is the one of today. */
	setCalendar({
		anchor = this.anchor,
		period = this.period,
	}: {
		anchor?: string | null;
		period?: Period | null;
	}) {
		if (anchor === this.anchor && period === this.period) return;
		this.anchor = anchor;
		this.period = period;
		this.settled = false;
		this.newQuery();
		if (!this.online) this.answerHere();
		this.changed();
		this.refreshSoon();
	}

	/** Without a connection a new question is answered from what was read, or said to be unreadable. */
	private answerHere() {
		if (!this.info) return;
		const question = this.question(this.viewId(this.info.schema));
		if (questionKey(question) === this.asked) return;
		const answer = this.answers.answer(
			question,
			this.info.rev,
			this.info.schema,
			{
				timeZone: this.timeZone(),
				now: this.now(),
			},
		);
		this.asked = answer ? questionKey(question) : "";
		this.unread = !answer;
		this.settled = answer !== null;
		this.list = answer?.list ?? [];
		this.page = answer?.page ?? { total: 0, next: null, sums: {} };
		// Worked out from all entries: what a calendar says beside them is counted here.
		const days = this.calendarAsk(question.viewId);
		if (
			answer &&
			days &&
			(this.page.calendar?.from !== days.from ||
				this.page.calendar.to !== days.to)
		) {
			const undated = answer.list.filter((e) => !dateOf(e, days.column)).length;
			this.page = {
				...this.page,
				calendar: { ...days, more: false, given: 0, undated, unread: 0 },
			};
		}
		this.sumsFor = answer?.sumsFor ?? {};
		// An answer worked out here has all entries: its groups are counted here too.
		this.server = answer
			? this.dueServer({
					entries: answer.list,
					...answer.page,
				})
			: null;
		this.complete =
			answer !== null && answer.page.next === null && !answer.page.groups;
	}

	/** Reads the columns and as many entries as are shown now. */
	reload = async (): Promise<void> => {
		clearTimeout(this.timer);
		// What is on its way first: the server does not know it yet, and it is read anew after it.
		if (this.status === "ready" && this.queue.length) return;
		const read = ++this.reads;
		const full = this.full;
		this.full = false;
		if (this.status === "error") {
			this.status = "loading";
			this.changed();
		}
		try {
			const info = await this.api.get({ id: this.id });
			this.zone = info.timeZone;
			const viewId = this.viewId(info.schema);
			const sumsFor = info.schema.views.find((v) => v.id === viewId)?.sums;
			const want = this.list.length;
			const board = showsBoard(info.schema, viewId);
			const view = info.schema.views.find((v) => v.id === viewId);
			const days = this.calendarAsk(viewId, info.schema);
			const light =
				!days &&
				!board &&
				!full &&
				this.status === "ready" &&
				view?.kind !== "todo" &&
				want > (this.options.lightFrom ?? LIGHT_FROM) &&
				this.sameQuestion(info.schema, viewId) &&
				!this.needsPageTitles(info.schema, viewId);
			const grouped = isDueList(info.schema, view);
			let part: BoardPage & { entries: DbEntry[] } = grouped
				? await this.readGroups(viewId)
				: days
					? await readCalendar(this.api, this.entriesInput(viewId), days)
					: board
						? await readBoard(
								this.api,
								this.entriesInput(viewId),
								board,
								this.page.board,
							)
						: await this.api.entries(this.entriesInput(viewId));
			let entries = [...part.entries];
			const server = grouped ? this.dueServer(part) : null;
			while (!light && !grouped && entries.length < want && part.next) {
				part = await this.api.entries(this.entriesInput(viewId, part.next));
				entries.push(...part.entries);
			}
			if (light) {
				entries = this.merged(info.schema, viewId, entries);
				part = { ...part, next: this.page.next };
			}
			// What stays shown without matching is read by itself, so that it is as the server has it.
			const kept: DbEntry[] = [];
			for (const id of this.keptIds()) {
				if (entries.some((e) => e.id === id)) continue;
				const entry = await this.readEntry(id);
				if (entry && entry.deletedAt === null) kept.push(entry);
				else if (entry && id === this.pinned) kept.push(entry);
				// What is typed in stays, also when it is gone elsewhere; a new entry that is gone leaves.
				else if (id === this.pinned) {
					const old = this.list.find((e) => e.id === id);
					if (old) kept.push(old);
				} else this.held.delete(id);
			}
			for (const id of this.extras.keys()) {
				const found = entries.find((e) => e.id === id);
				const fresh = found ?? (await this.readEntry(id));
				if (fresh) this.extras.set(id, fresh);
			}
			if (read !== this.reads || this.stopped) return;
			this.sayViewGone(info.schema);
			this.info = info;
			// Not `info.schema` later on: another window's change is put into it before the entries are read again.
			this.readAs = shapeOf(info.schema, viewId);
			this.server = server;
			if (days && part.now !== undefined) this.skew = part.now - this.now();
			this.fresh.clear();
			this.query = { ...this.query, viewId };
			this.setList(entries, kept);
			this.sumsFor = sumsFor ?? {};
			this.page = {
				total: part.total,
				next: part.next,
				sums: part.sums,
				groups: part.groups,
				board: part.board,
				calendar: part.calendar,
				day: part.day,
				timeZone: part.timeZone,
			};
			// A group of a board or of a to-do list may hold more than was read, though no part follows.
			const partly =
				part.next !== null ||
				!!part.board?.groups.some((g) => g.next !== null) ||
				!!(part.calendar && (part.calendar.more || part.calendar.unread)) ||
				(grouped && !!part.groups?.some((g) => (g.shown ?? 0) < g.count));
			this.complete = !grouped && !days && !partly;
			this.asked = questionKey(this.question(viewId));
			this.unread = false;
			// A board of several choices gives an entry once for each of its groups.
			const once = [...new Map(entries.map((e) => [e.id, e])).values()];
			this.answers.remember(this.question(viewId), info.rev, {
				list: once,
				page: this.page,
				sumsFor: this.sumsFor,
				all: !partly && part.total === info.stats.live,
			});
			this.status = "ready";
			this.settled = true;
			this.error = null;
			this.watch(info.rev);
		} catch (error) {
			this.full ||= full;
			if (read !== this.reads || this.stopped) return;
			// What is on the screen stays; only a page with nothing on it shows the error.
			if (this.status !== "ready") {
				this.status = "error";
				this.error = errorMessage(error);
			} else if (lost(error) || !this.online) this.answerHere();
		}
		this.changed();
	};

	/**
	 * A to-do list: the first entries of every group, as many of each as were shown before; of "Done" only while it is
	 * open.
	 */
	private async readGroups(viewId: string | null): Promise<NotesDbPage> {
		const first = await this.api.entries({
			...this.entriesInput(viewId),
			group: "due",
			perGroup: PART,
			closed: this.doneOpen ? undefined : ["done"],
		});
		const entries: DbEntry[] = [];
		const groups: NotesDbGroupInfo[] = [];
		let at = 0;
		for (const group of first.groups ?? []) {
			const end = at + (group.shown ?? 0);
			const list = first.entries.slice(at, end);
			at = end;
			const had = this.server
				? [...this.server.membership.values()].filter((k) => k === group.key)
						.length
				: 0;
			let next = group.next ?? null;
			while (next && list.length < had) {
				const more = await this.readGroup(viewId, group.key, next);
				list.push(...more.entries);
				next = more.next;
			}
			entries.push(...list);
			groups.push({ ...group, shown: list.length, next });
		}
		return { ...first, entries, groups };
	}

	private async readGroup(
		viewId: string | null,
		key: string | null,
		cursor: string,
	) {
		const page = await this.api.entries({
			...this.entriesInput(viewId, cursor),
			group: "due",
			groupKey: key,
		});
		return {
			entries: page.entries,
			next: page.groups?.find((g) => g.key === key)?.next ?? null,
		};
	}

	private dueServer(page: Omit<NotesDbPage, "rev">): DueServer | null {
		if (!page.groups || !page.day || !page.timeZone) return null;
		this.zone = page.timeZone;
		if (page.now !== undefined) this.skew = page.now - this.now();
		return {
			membership: membershipOf(page.entries, page.groups),
			groups: page.groups,
			day: page.day,
			timeZone: page.timeZone,
			skew: this.skew,
		};
	}

	/** Reads more of one group of a to-do list. */
	loadDueGroup = async (key: DbDueGroup): Promise<void> => {
		const info = this.server?.groups.find((g) => g.key === key);
		if (!info?.next || this.loadingGroups.has(key)) return;
		this.loadingGroups = new Set(this.loadingGroups).add(key);
		this.changed();
		const read = this.reads;
		try {
			const more = await this.readGroup(this.query.viewId, key, info.next);
			if (read === this.reads && this.server) {
				const have = new Set(this.list.map((e) => e.id));
				this.list = [
					...this.list,
					...more.entries.filter((e) => !have.has(e.id)),
				];
				for (const entry of more.entries)
					this.server.membership.set(entry.id, key);
				info.next = more.next;
			}
		} catch (error) {
			this.say(errorMessage(error));
		}
		const rest = new Set(this.loadingGroups);
		rest.delete(key);
		this.loadingGroups = rest;
		this.changed();
	};

	/** "Done" is read only while it is open. */
	setDoneOpen(open: boolean) {
		if (this.doneOpen === open) return;
		this.doneOpen = open;
		this.changed();
		if (open) this.refreshSoon();
	}

	/** Time passes: a time of today is over, or it is another day, whose counts the server has to say. */
	clockTick() {
		const before = this.snapshot?.due;
		if (!before) return;
		this.snapshot = null;
		const after = this.getSnapshot().due;
		const words = (due: DueView | null) =>
			due && JSON.stringify([due.day, due.groups.map((g) => g.entries)]);
		if (words(before) === words(after)) return;
		if (before.day !== after?.day) this.refreshSoon(true);
		for (const listener of this.listeners) listener();
	}

	/** One entry; one that neod says is not there is remembered as deleted for good. */
	private async readEntry(id: string): Promise<DbEntry | undefined> {
		// Gone for good: asking again only gets the same "not found".
		if (this.purged.has(id)) return undefined;
		try {
			const entry = await this.api.entry({ id: this.id, entryId: id });
			this.purged.delete(id);
			return entry;
		} catch (error) {
			if (!lost(error)) this.purged.add(id);
			return undefined;
		}
	}

	/**
	 * Whether what is shown depends on the titles of referenced pages (their order, or a search that looks in them): only
	 * neod has all of those, so nothing of it is worked out here.
	 */
	private needsPageTitles(schema: DbSchema, viewId: string | null): boolean {
		const pages = new Set(
			schema.columns.filter((c) => c.type === "page").map((c) => c.id),
		);
		if (pages.size === 0) return false;
		if (this.query.search.trim()) return true;
		const view = schema.views.find((v) => v.id === viewId);
		return (this.query.sorts ?? view?.sorts ?? []).some((s) =>
			pages.has(s.column),
		);
	}

	/** Whether the entries read so far were read for the same kind of view, columns, filter and order. */
	private sameQuestion(schema: DbSchema, viewId: string | null): boolean {
		return this.readAs === shapeOf(schema, viewId);
	}

	/**
	 * The entries read so far with the first part read again: who matches no more leaves and the order is made anew, by the
	 * same functions as on the server. Entries of another device's change are in them already (`take`).
	 */
	private merged(
		schema: DbSchema,
		viewId: string | null,
		first: DbEntry[],
	): DbEntry[] {
		const all = new Map(this.list.map((e) => [e.id, e]));
		for (const entry of first) all.set(entry.id, entry);
		const view = schema.views.find((v) => v.id === viewId);
		// The order within groups is the server's.
		if (view?.groupBy) return [...all.values()];
		return queryEntries(
			schema,
			all.values(),
			{
				filter: this.query.filter ?? view?.filter,
				sorts: this.query.sorts ?? view?.sorts,
				extra: this.extra,
				search: this.query.search.trim() || undefined,
			},
			{
				timeZone: this.timeZone(),
				now: this.now(),
			},
		);
	}

	/** Until neod has said its zone nothing with a day in it is drawn, and nothing asked that needs it. */
	private timeZone(): string {
		return this.zone ?? this.options.timeZone ?? "UTC";
	}

	private now(): number {
		return this.options.now?.() ?? Date.now();
	}

	/** Said when the view that is shown went away under one's hands. */
	private sayViewGone(next: DbSchema | undefined) {
		const id = this.query.viewId;
		const before = this.info?.schema.views.find((v) => v.id === id);
		if (!next || !before || next.views.some((v) => v.id === id)) return;
		this.say(`The view “${before.name}” was deleted meanwhile.`);
		this.query = { viewId: null, search: "" };
	}

	private keptIds(): string[] {
		return [...new Set([...(this.pinned ? [this.pinned] : []), ...this.held])];
	}

	/**
	 * The entry somebody is typing in keeps its place, whether it still belongs there or not, and so do the new ones. An
	 * entry in several groups is shown once.
	 */
	private setList(entries: DbEntry[], others: readonly DbEntry[]) {
		const seen = new Set<string>();
		const list = entries.filter((e) => !seen.has(e.id) && seen.add(e.id));
		const keep = this.keptIds()
			.map((id) => ({ id, at: this.list.findIndex((e) => e.id === id) }))
			.filter((k) => k.at >= 0)
			.sort((a, b) => a.at - b.at);
		for (const { id, at } of keep) {
			const now = list.findIndex((e) => e.id === id);
			const entry = now >= 0 ? list[now] : others.find((e) => e.id === id);
			// Only what is typed in stays put; a new entry that does match goes where it belongs.
			if (!entry || (now >= 0 && id !== this.pinned)) continue;
			if (now >= 0) list.splice(now, 1);
			list.splice(Math.min(at, list.length), 0, entry);
		}
		this.list = list;
	}

	/** A new entry: shown until another view, filter, order or search is asked for. */
	hold(id: string) {
		this.held.add(id);
	}

	private refreshSoon(full = false) {
		this.full ||= full;
		if (this.detached || this.stopped) return;
		clearTimeout(this.timer);
		this.timer = setTimeout(() => void this.reload(), 150);
	}

	loadMore = async (): Promise<void> => {
		const cursor = this.page.next;
		if (!cursor || this.loadingMore) return;
		this.loadingMore = true;
		this.changed();
		const read = this.reads;
		try {
			const part = await this.api.entries(
				this.entriesInput(this.query.viewId, cursor),
			);
			if (read === this.reads) {
				const have = new Set(this.list.map((e) => e.id));
				this.list = [
					...this.list,
					...part.entries.filter((e) => !have.has(e.id)),
				];
				this.page = { ...this.page, next: part.next, total: part.total };
				this.complete = part.next === null;
			}
		} catch (error) {
			this.say(errorMessage(error));
		}
		this.loadingMore = false;
		this.changed();
	};

	/** The next cards of one group of a board. */
	loadGroup = async (key: BoardKey): Promise<void> => {
		const board = this.page.board;
		const column = this.info?.schema.columns.find(
			(c) => c.id === board?.column,
		);
		if (!board || !column || this.loadingGroups.has(key)) return;
		this.loadingGroups = new Set(this.loadingGroups).add(key);
		this.changed();
		const read = this.reads;
		try {
			const more = await moreOfGroup(
				this.api,
				this.entriesInput(this.query.viewId),
				board,
				key,
				column,
			);
			if (more && read === this.reads) {
				const have = new Set(this.list.map((e) => e.id));
				this.list = [
					...this.list,
					...more.entries.filter((e) => !have.has(e.id)),
				];
				this.page = { ...this.page, board: more.board };
				this.complete = !more.board.groups.some((g) => g.next !== null);
			}
		} catch (error) {
			this.say(errorMessage(error));
		}
		const rest = new Set(this.loadingGroups);
		rest.delete(key);
		this.loadingGroups = rest;
		this.changed();
	};

	/** Another view begins with nothing of one's own; a filter, order or search keeps what is shown until the answer. */
	setQuery(query: Partial<DbQueryState>) {
		const other = "viewId" in query && query.viewId !== this.query.viewId;
		this.query = other
			? { viewId: query.viewId ?? null, search: "" }
			: { ...this.query, ...query };
		if (other) {
			this.period = null;
			this.settled = false;
			this.list = [];
			this.pinned = null;
			this.page = { ...this.page, board: undefined, calendar: undefined };
			this.server = null;
			this.doneOpen = false;
			this.stopLingering();
		}
		this.newQuery();
		if (!this.online) this.answerHere();
		this.changed();
		this.refreshSoon();
	}

	/** The view a place names; a store that shows it already is left alone. */
	showView(viewId: string) {
		if (viewId === this.query.viewId) return;
		if (this.reads === 0) this.query = { ...this.query, viewId };
		else this.setQuery({ viewId });
	}

	setExtra(extra: DbFilter | undefined) {
		if (JSON.stringify(extra) === JSON.stringify(this.extra)) return;
		this.extra = extra;
		// Nothing was read yet: the first read asks with it.
		if (this.reads === 0) return;
		this.newQuery();
		if (!this.online) this.answerHere();
		this.changed();
		this.refreshSoon();
	}

	/** What was read for the old filter or order counts no longer. */
	private newQuery() {
		this.held.clear();
		this.stopLingering();
		this.full = true;
		this.complete = false;
		this.reads++;
		this.page = { ...this.page, next: null };
	}

	pin(id: string | null) {
		if (this.pinned === id) return;
		this.pinned = id;
		if (id === null) this.refreshSoon();
	}

	/**
	 * Keeps one entry at hand (the entry panel), whether the view shows it or not. False when there is no such entry.
	 * A deleted one is there, with its `deletedAt`.
	 */
	async show(id: string): Promise<boolean> {
		try {
			const entry = await this.api.entry({ id: this.id, entryId: id });
			this.extras.set(id, entry);
			this.list = this.list.map((e) => (e.id === id ? entry : e));
		} catch (error) {
			const code = (error as { data?: { code?: string } }).data?.code;
			// neod answered that there is no such entry: it is gone for good.
			if (!lost(error) && (!code || code === "NOT_FOUND")) {
				this.purged.add(id);
				this.changed();
			}
			return this.getSnapshot().entry(id) !== undefined;
		}
		this.changed();
		return true;
	}

	/** The entry of this database whose page this is, also a deleted one; null when there is none. */
	async findByPage(pageId: string): Promise<string | null> {
		const found = await this.api.entryByPage({ pageId });
		if (found?.id !== this.id) return null;
		return (await this.show(found.entryId)) ? found.entryId : null;
	}

	/** Resolves when nothing is waiting to be saved. */
	private idle(): Promise<void> {
		if (this.queue.length === 0) return Promise.resolve();
		return new Promise((resolve) => {
			const stop = this.subscribe(() => {
				if (this.queue.length) return;
				stop();
				resolve();
			});
		});
	}

	/** The entry's page, made if it has none. A new entry is saved first: the server has to know it. */
	async openPage(entryId: string): Promise<string> {
		await this.idle();
		const { pageId } = await this.api.openPage({ id: this.id, entryId });
		await this.show(entryId);
		return pageId;
	}

	/** What a change of type would do, asked from the server, which has all entries. */
	planType(columnId: string, type: NotesDbPlanTypeInput["to"]["type"]) {
		return this.api.planType({
			id: this.id,
			columnId,
			// A status starts out following by itself.
			to: { type, ...(type === "status" ? { from: [] } : {}) },
		});
	}

	/**
	 * Takes the columns and views of a kept state. With `expect` (to undo a restore) only while they are as that restore
	 * left them. Not part of the own undo: a restore is undone by restoring what it kept.
	 */
	async restoreVersion(
		versionId: string,
		commandId: string,
		expect?: string,
	): Promise<NotesDbRestored> {
		await this.idle();
		this.mine.add(commandId);
		const answer = await this.api.history.restoreVersion({
			id: this.id,
			versionId,
			commandId,
			expect,
		});
		this.take(answer);
		this.changed();
		this.refreshSoon(true);
		return answer;
	}

	upload(file: File) {
		return this.api.upload(this.id, file);
	}

	// --- live -----------------------------------------------------------------------------------------------------------

	private watch(rev: number) {
		if (this.unwatch) return;
		this.unwatch = this.api.watch(
			{ id: this.id, rev },
			{
				onEvent: (event) => this.onEvent(event),
				onOnline: (online) => this.setOnline(online),
			},
		);
	}

	setOnline(online: boolean) {
		if (this.link === online) return;
		this.link = online;
		this.changed();
		if (!online) return;
		this.sendNow();
		this.refreshSoon(true);
	}

	private onEvent(event: NotesDbEvent) {
		if ("reset" in event) {
			this.options.onReset?.();
			this.refreshSoon(true);
			return;
		}
		// The own requests are taken in from their answers.
		if (event.commandId && this.mine.has(event.commandId)) return;
		// A new connection may tell old changes again: what is here is newer.
		if (this.info && event.rev <= this.info.rev) {
			this.refreshSoon();
			return;
		}
		this.sayViewGone(event.schema);
		this.take(event);
		this.changed();
		this.refreshSoon();
	}

	/** Takes entries and columns as the server has them now. */
	private take(news: {
		rev: number;
		schema?: DbSchema;
		entries: DbEntry[];
		gone: string[];
		renumbered?: NotesDbApplied["renumbered"];
	}) {
		if (!this.info) return;
		const { renumbered } = news;
		if (renumbered) {
			// The own order got new keys: what is kept to be sent names the new ones.
			const kept = [...this.undoStack, ...this.redoStack];
			const lists = renumberCommands(
				[...kept, ...this.queue.map((job) => job.commands)],
				renumbered,
			);
			this.undoStack = lists.slice(0, this.undoStack.length);
			this.redoStack = lists.slice(this.undoStack.length, kept.length);
			for (const [i, job] of this.queue.entries())
				job.commands = lists[kept.length + i] as DbCommand[];
		}
		// An older answer: what is here is newer, and everything is read again.
		if (news.rev < this.info.rev) {
			this.refreshSoon(true);
			return;
		}
		this.info = {
			...this.info,
			rev: Math.max(this.info.rev, news.rev),
			schema: news.schema ?? this.info.schema,
		};
		const byId = new Map(news.entries.map((e) => [e.id, e]));
		const moved = this.list.some(
			(e) => (byId.get(e.id)?.sort ?? e.sort) !== e.sort,
		);
		const gone = new Set(news.gone);
		for (const id of gone) this.purged.add(id);
		for (const entry of news.entries) this.purged.delete(entry.id);
		const update = (e: DbEntry) => byId.get(e.id) ?? e;
		this.list = this.list
			.filter((e) => !gone.has(e.id) || e.id === this.pinned)
			.map(update);
		for (const [id, entry] of this.extras) this.extras.set(id, update(entry));
		// Entries that come back (undo) or are new are shown at the end until the list is read again.
		const have = new Set(this.list.map((e) => e.id));
		for (const entry of news.entries)
			if (!have.has(entry.id) && entry.deletedAt === null)
				this.list.push(entry);
		this.list = this.list.filter(
			(e) => e.deletedAt === null || e.id === this.pinned,
		);
		if (moved && this.ownOrder()) this.list.sort(compareOwnOrder);
	}

	/** Whether what is shown is in the entries' own order. */
	private ownOrder(): boolean {
		const schema = this.info?.schema;
		if (!schema) return false;
		const view = schema.views.find((v) => v.id === this.viewId(schema));
		return !(this.query.sorts ?? view?.sorts)?.length && !view?.groupBy;
	}

	// --- changing -------------------------------------------------------------------------------------------------------

	setReadOnly(readOnly: boolean) {
		this.readOnly = readOnly;
	}

	/** The base with everything not answered yet on top. */
	private overlay(): { state: DbState; list: DbEntry[] } | null {
		if (!this.info) return null;
		const known = new Map<string, DbEntry>(this.extras);
		for (const entry of this.list) known.set(entry.id, entry);
		let state = dbState(this.info.schema, [...known.values()], this.info.stats);
		// Days and times are turned into text as the server will do it.
		state.timeZone = this.timeZone();
		const added: string[] = [];
		let moved = false;
		for (const job of this.queue) {
			for (const command of job.commands) {
				const result = applyCommand(state, command);
				// Refused here means the answer is in already, or the server will say why.
				if (!result.ok) continue;
				state = result.state;
				if (command.op === "entry.add") added.push(command.entry.id);
				if (command.op === "entry.restore") added.push(command.entry);
				if (command.op === "entry.move") moved = true;
			}
		}
		const have = new Set(this.list.map((e) => e.id));
		let list = [
			...this.list.map((e) => e.id),
			...added.filter((id) => !have.has(id)),
		]
			.map((id) => state.entries.get(id))
			.filter((e): e is DbEntry => e !== undefined)
			.filter((e) => e.deletedAt === null || e.id === this.pinned);
		if (moved) list = list.sort(compareOwnOrder);
		return { state, list };
	}

	/** The commands as they would be made now; false, and said, when one is against a rule. */
	private allowed(commands: DbCommand[]): boolean {
		const now = this.overlay();
		if (!now) return false;
		let state = now.state;
		for (const command of commands) {
			// A change of type needs all entries: only the server has them, and it says if it cannot be done.
			if (command.op === "column.changeType") continue;
			const result = applyCommand(state, command);
			if (!result.ok) {
				this.say(result.message);
				return false;
			}
			state = result.state;
		}
		return true;
	}

	/**
	 * Makes a change: shown at once, then sent. False when it is not made (read only, or against a rule, which is said).
	 */
	send(commands: DbCommand[], done?: (result: DbSent) => void): boolean {
		if (this.readOnly) return false;
		if (!this.online) {
			this.say("Not saved: you are offline.");
			return false;
		}
		if (!this.allowed(commands)) return false;
		for (const c of commands)
			if (c.op === "entry.add") this.fresh.add(c.entry.id);
		this.redoStack = [];
		if (commands.some(changesWhatIsShown)) this.newQuery();
		this.enqueue({
			kind: "change",
			commandId: this.commandId(),
			commands,
			done,
		});
		return true;
	}

	/** A change that is made only if the database is still at `ifRev`; the answer says how it went. */
	sendFor(commands: DbCommand[], ifRev: number): Promise<DbSent> {
		if (this.readOnly || !this.online)
			return Promise.resolve({
				ok: false,
				message: "Not saved: you are offline.",
			});
		return new Promise((done) => {
			this.redoStack = [];
			this.enqueue({
				kind: "change",
				commandId: this.commandId(),
				commands,
				ifRev,
				done,
			});
		});
	}

	private commandId(): string {
		return this.options.newCommandId?.() ?? crypto.randomUUID();
	}

	/**
	 * Ticks or unticks an entry of a to-do list. Returns what is shown meanwhile (to hang words for the toast on), or
	 * null when it is not done.
	 */
	tick(entryId: string, done: boolean): DbCommand[] | null {
		if (this.readOnly) return null;
		if (!this.online) {
			this.say("Not saved: you are offline.");
			return null;
		}
		const now = this.overlay();
		if (!now) return null;
		const means = dbDone(now.state.schema);
		if (!means.ok) {
			this.say(means.message);
			return null;
		}
		const entry = now.state.entries.get(entryId);
		const commands: DbCommand[] = [
			{
				op: "entry.set",
				entry: entryId,
				column: means.column.id,
				value: means.option === undefined ? done : done ? means.option : null,
			},
		];
		const group = this.build().due?.groups.find((g) =>
			g.entries.some((e) => e.id === entryId),
		)?.key;
		this.unlinger(entryId);
		if (done && entry && group && group !== "done") {
			// Also when the view's filter does not want it once it is done.
			const held = !this.held.has(entryId);
			this.held.add(entryId);
			this.lingering.set(entryId, {
				group,
				held,
				timer: setTimeout(() => {
					this.unlinger(entryId);
					this.changed();
					this.refreshSoon();
				}, LINGER_MS),
			});
		}
		this.redoStack = [];
		this.enqueue({
			kind: "change",
			commandId: this.commandId(),
			commands,
			tick: { entryId, done },
		});
		return commands;
	}

	private unlinger(entryId: string) {
		const waiting = this.lingering.get(entryId);
		if (!waiting) return;
		clearTimeout(waiting.timer);
		this.lingering.delete(entryId);
		if (waiting.held) this.held.delete(entryId);
	}

	private stopLingering() {
		for (const id of [...this.lingering.keys()]) this.unlinger(id);
	}

	undo() {
		if (this.readOnly || !this.online) return;
		// What is taken back goes back at once, not after its moment.
		this.stopLingering();
		this.enqueue({ kind: "undo", commandId: this.commandId(), commands: [] });
	}

	redo() {
		if (this.readOnly || !this.online) return;
		this.enqueue({ kind: "redo", commandId: this.commandId(), commands: [] });
	}

	private enqueue(job: Job) {
		this.queue.push(job);
		if (this.queue.length === 1) void this.run();
		this.changed();
	}

	/** What a change was about, for the words when it is given up. */
	private about(commands: readonly DbCommand[]): string {
		const [first] = commands;
		if (first?.op === "entry.add") return `“${first.entry.title}”`;
		const id = first && "entry" in first ? first.entry : undefined;
		if (typeof id !== "string") return "the database";
		const title =
			first?.op === "entry.set" && first.column === TITLE_COLUMN
				? String(first.value)
				: this.getSnapshot().entry(id)?.title;
		return title ? `“${title}”` : "an entry";
	}

	private drop(job: Job, message: string) {
		this.queue.shift();
		if (job.done) job.done({ ok: false, message });
		else this.say(message);
	}

	private async run() {
		if (this.sending || this.retry !== undefined) return;
		this.sending = true;
		for (let job = this.queue[0]; job; job = this.queue[0]) {
			if (job.kind !== "change" && !job.taken) {
				const stack = job.kind === "undo" ? this.undoStack : this.redoStack;
				const commands = stack.pop();
				if (!commands) {
					this.queue.shift();
					this.changed();
					continue;
				}
				job.commands = commands;
				job.taken = true;
				this.changed();
			}
			if (job.sentAt !== undefined && this.now() - job.sentAt > RESEND_MS) {
				this.drop(
					job,
					`Not saved: the connection was away too long. Make the change to ${this.about(job.commands)} again.`,
				);
				this.changed();
				this.refreshSoon(true);
				continue;
			}
			job.sentAt ??= this.now();
			this.mine.add(job.commandId);
			let applied: NotesDbApplied;
			try {
				applied = job.tick
					? await this.api.tick({
							id: this.id,
							commandId: job.commandId,
							...job.tick,
						})
					: await this.api.change({
							id: this.id,
							commandId: job.commandId,
							commands: job.commands,
							undo: job.kind === "change" ? undefined : true,
							ifRev: job.ifRev,
						});
			} catch (error) {
				if (lost(error)) {
					this.wait();
					break;
				}
				this.unreachable = false;
				if (job.tick) this.unlinger(job.tick.entryId);
				this.drop(job, errorMessage(error));
				this.changed();
				this.refreshSoon();
				continue;
			}
			this.retryMs = RETRY_MS;
			const back = this.unreachable;
			this.unreachable = false;
			this.queue.shift();
			this.take(applied);
			const stack = job.kind === "undo" ? this.redoStack : this.undoStack;
			// Nothing brings back what was deleted for good.
			const final = job.commands.some(
				(c) => c.op === "entry.purge" && c.expect === undefined,
			);
			if (applied.inverses.length && !final) stack.push(applied.inverses);
			if (stack.length > UNDO_STEPS) stack.shift();
			const skipped = applied.skipped[0];
			if (skipped) this.say(skipped.message);
			// Optional: an older server does not send it.
			const hidden = (applied as { hidden?: number }).hidden ?? 0;
			if (job.kind !== "change" && hidden > 0) this.options.onHidden?.(hidden);
			// A tick that another device made first changed nothing: there is nothing to take back.
			if (job.kind === "change" && !(job.tick && !applied.inverses.length))
				this.options.onSaved?.(job.commands, applied.repeated);
			job.done?.({ ok: true });
			this.changed();
			this.refreshSoon(applied.reload === true || back);
		}
		this.sending = false;
		if (this.detached && this.queue.length === 0) this.end();
	}

	/** neod did not answer: the change stays first in the queue and is tried again. */
	private wait() {
		this.unreachable = true;
		this.retry = setTimeout(() => {
			this.retry = undefined;
			void this.run();
		}, this.retryMs);
		this.retryMs = Math.min(RETRY_MAX_MS, this.retryMs * 2);
		this.changed();
	}

	/** Without the ones that were worked out as something else than the view asks for now. */
	private sums(schema: DbSchema | null): Record<string, number> {
		const view =
			schema?.views.find((v) => v.id === this.viewId(schema))?.sums ?? {};
		return Object.fromEntries(
			Object.entries(this.page.sums).filter(
				([column]) => view[column] === this.sumsFor[column],
			),
		);
	}

	/**
	 * Count and sums of what is here, by the server's own functions: they follow a change at once, also one from another
	 * device after which there is no connection to read them again.
	 */
	private counted(schema: DbSchema, rows: readonly DbEntry[]) {
		const view = schema.views.find((v) => v.id === this.viewId(schema));
		const matching = queryEntries(
			schema,
			rows.filter((e) => e.deletedAt === null),
			{
				filter: this.query.filter ?? view?.filter,
				search: this.query.search.trim() || undefined,
			},
			{
				timeZone: this.timeZone(),
				now: this.now(),
			},
		);
		const sums: Record<string, number> = {};
		for (const [column, fn] of Object.entries(view?.sums ?? {})) {
			const value = sumColumn(schema, matching, column, fn);
			if (value !== null) sums[column] = value;
		}
		return { total: matching.length, sums };
	}

	private build(): DbSnapshot {
		const now = this.overlay();
		const schema = now?.state.schema ?? null;
		const extras = new Map<string, DbEntry>();
		for (const id of this.extras.keys()) {
			const entry = now?.state.entries.get(id);
			if (entry) extras.set(id, entry);
		}
		const all = now?.list ?? [];
		const viewId = schema ? this.viewId(schema) : null;
		const due =
			schema &&
			isDueList(
				schema,
				schema.views.find((v) => v.id === viewId),
			)
				? dueView({
						schema,
						rows: all,
						server: this.server,
						fresh: this.fresh,
						lingering: new Map(
							[...this.lingering].map(([id, l]) => [id, l.group]),
						),
						doneOpen: this.doneOpen,
						now: this.now() + (this.server ? 0 : this.skew),
						timeZone: this.timeZone(),
					})
				: null;
		// As they stand on the screen, for next and previous.
		const rows = due ? due.groups.flatMap((g) => g.entries) : all;
		const here =
			this.complete &&
			schema &&
			!this.needsPageTitles(schema, this.viewId(schema))
				? this.counted(schema, rows)
				: null;
		return {
			status: this.status,
			error: this.error,
			schema,
			stats: now?.state.stats ?? null,
			hasText: this.info?.hasText ?? false,
			rev: this.info?.rev ?? 0,
			gone: (id) => this.purged.has(id),
			settled: this.settled,
			unread: this.unread,
			viewId,
			due,
			query: this.query,
			rows,
			total: here?.total ?? this.page.total,
			hasMore: due ? false : this.page.next !== null,
			loadingMore: this.loadingMore,
			sums: here?.sums ?? this.sums(schema),
			groups: this.page.groups,
			timeZone: this.timeZone(),
			serverName: this.info?.serverName,
			skew: this.skew,
			board: this.page.board,
			calendar: this.page.calendar,
			anchor: this.anchor ?? this.today(),
			period: this.period ?? (schema ? periodOf(schema, viewId) : "month"),
			loadingGroups: this.loadingGroups,
			entry: (id) => all.find((e) => e.id === id) ?? extras.get(id),
			online: this.online,
			saving: this.queue.length > 0,
			canUndo: this.undoStack.length > 0,
			canRedo: this.redoStack.length > 0,
		};
	}
}
