// What one open database page knows. The server's answers are the base; the changes of this device that are not answered yet
// lie on top, so that a change shows at once, a refused one goes back, and what another device does never takes one away.
// One request at a time, in the order the changes were made. Undo and redo are the server's inverses of the own changes.
import {
	applyCommand,
	compareOwnOrder,
	type DbCommand,
	type DbEntry,
	type DbFilter,
	type DbSchema,
	type DbSort,
	type DbState,
	type DbStats,
	dbState,
	type NotesDbEvent,
	type NotesDbGroupInfo,
	type NotesDbInfo,
	type NotesDbPage,
	type NotesDbPlanTypeInput,
} from "@neo/shared";
import { deviceTimeZone } from "@/lib/format";
import type { NotesDbApi } from "./api";

export const PART = 100;
const UNDO_STEPS = 50;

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
	/** False while another view's entries are on their way. */
	settled: boolean;
	/** Grows with every change of the database. */
	rev: number;
	/** Entries asked for one by one (the entry panel). */
	entry(id: string): DbEntry | undefined;
	online: boolean;
	saving: boolean;
	canUndo: boolean;
	canRedo: boolean;
};

type Job =
	| { kind: "change"; commandId: string; commands: DbCommand[] }
	/** The commands are taken from the stack when its turn comes. */
	| { kind: "undo" | "redo"; commandId: string; commands: DbCommand[] };

export type DbStoreOptions = {
	onMessage?: (message: string) => void;
	/** The server took a change of this device (not an undo). */
	onSaved?: (commands: readonly DbCommand[]) => void;
	timeZone?: string;
	newCommandId?: () => string;
};

const errorMessage = (error: unknown) =>
	error instanceof Error ? error.message : "That did not work.";

/** A new filter or order for a view. */
const changesWhatIsShown = (command: DbCommand) =>
	command.op === "view.change" &&
	("filter" in command.patch || "sorts" in command.patch);

export class DbStore {
	private info: NotesDbInfo | null = null;
	private list: DbEntry[] = [];
	private page: Omit<NotesDbPage, "entries" | "rev"> = {
		total: 0,
		next: null,
		sums: {},
	};
	private extras = new Map<string, DbEntry>();
	private query: DbQueryState = { viewId: null, search: "" };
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
	private readOnly = false;
	private online = true;
	private loadingMore = false;
	private status: DbSnapshot["status"] = "loading";
	private error: string | null = null;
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
	) {}

	start(): void {
		this.stopped = false;
		void this.reload();
	}

	stop(): void {
		this.stopped = true;
		clearTimeout(this.timer);
		this.unwatch?.();
		this.unwatch = null;
	}

	subscribe = (listener: () => void): (() => void) => {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	};

	getSnapshot = (): DbSnapshot => {
		this.snapshot ??= this.build();
		return this.snapshot;
	};

	setHandlers(handlers: Pick<DbStoreOptions, "onMessage" | "onSaved">): void {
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
			search: search.trim() || undefined,
			cursor,
			limit: PART,
			timeZone: this.options.timeZone ?? deviceTimeZone(),
		};
	}

	/** Reads the columns and as many entries as are shown now. */
	reload = async (): Promise<void> => {
		clearTimeout(this.timer);
		// What is on its way first: the server does not know it yet, and it is read anew after it.
		if (this.status === "ready" && this.queue.length) return;
		const read = ++this.reads;
		if (this.status === "error") {
			this.status = "loading";
			this.changed();
		}
		try {
			const info = await this.api.get({ id: this.id });
			const viewId = this.viewId(info.schema);
			const sumsFor = info.schema.views.find((v) => v.id === viewId)?.sums;
			const want = this.list.length;
			let part = await this.api.entries(this.entriesInput(viewId));
			const entries = [...part.entries];
			while (entries.length < want && part.next) {
				part = await this.api.entries(this.entriesInput(viewId, part.next));
				entries.push(...part.entries);
			}
			// What stays shown without matching is read by itself, so that it is as the server has it.
			const kept: DbEntry[] = [];
			for (const id of this.keptIds()) {
				if (entries.some((e) => e.id === id)) continue;
				const entry = await this.api
					.entry({ id: this.id, entryId: id })
					.catch(() => undefined);
				if (entry && entry.deletedAt === null) kept.push(entry);
				// What is typed in stays, also when it is gone elsewhere; a new entry that is gone leaves.
				else if (id === this.pinned) {
					const old = this.list.find((e) => e.id === id);
					if (old) kept.push(old);
				} else this.held.delete(id);
			}
			for (const id of this.extras.keys()) {
				const found = entries.find((e) => e.id === id);
				const fresh =
					found ??
					(await this.api
						.entry({ id: this.id, entryId: id })
						.catch(() => undefined));
				if (fresh) this.extras.set(id, fresh);
			}
			if (read !== this.reads || this.stopped) return;
			this.info = info;
			this.query = { ...this.query, viewId };
			this.setList(entries, kept);
			this.sumsFor = sumsFor ?? {};
			this.page = {
				total: part.total,
				next: part.next,
				sums: part.sums,
				groups: part.groups,
			};
			this.status = "ready";
			this.settled = true;
			this.error = null;
			this.watch(info.rev);
		} catch (error) {
			if (read !== this.reads || this.stopped) return;
			// What is on the screen stays; only a page with nothing on it shows the error.
			if (this.status !== "ready") {
				this.status = "error";
				this.error = errorMessage(error);
			}
		}
		this.changed();
	};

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

	private refreshSoon() {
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
			}
		} catch (error) {
			this.say(errorMessage(error));
		}
		this.loadingMore = false;
		this.changed();
	};

	/** Another view begins with nothing of one's own; a filter, order or search keeps what is shown until the answer. */
	setQuery(query: Partial<DbQueryState>) {
		const other = "viewId" in query && query.viewId !== this.query.viewId;
		this.query = other
			? { viewId: query.viewId ?? null, search: "" }
			: { ...this.query, ...query };
		if (other) {
			this.settled = false;
			this.list = [];
			this.pinned = null;
		}
		this.newQuery();
		this.changed();
		this.refreshSoon();
	}

	/** What was read for the old filter or order counts no longer. */
	private newQuery() {
		this.held.clear();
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
		} catch {
			return this.getSnapshot().entry(id) !== undefined;
		}
		this.changed();
		return true;
	}

	/**
	 * The entry whose page this is; null when no entry that is not deleted has it. The router cannot look an entry up
	 * by its page: the entries are searched by the page's title first, which is the entry's, and then all of them.
	 */
	async findByPage(pageId: string, title: string): Promise<string | null> {
		const search = title.trim().slice(0, 200) || undefined;
		for (const words of search ? [search, undefined] : [undefined]) {
			let cursor: string | undefined;
			do {
				const part = await this.api.entries({
					id: this.id,
					search: words,
					cursor,
					limit: PART,
					timeZone: this.options.timeZone ?? deviceTimeZone(),
				});
				const found = part.entries.find((e) => e.pageId === pageId);
				if (found) {
					this.extras.set(found.id, found);
					this.changed();
					return found.id;
				}
				cursor = part.next ?? undefined;
			} while (cursor);
		}
		return null;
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
		return this.api.planType({ id: this.id, columnId, to: { type } });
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
		if (this.online === online) return;
		this.online = online;
		this.changed();
		if (online) this.refreshSoon();
	}

	private onEvent(event: NotesDbEvent) {
		if ("reset" in event) {
			this.refreshSoon();
			return;
		}
		// The own requests are taken in from their answers.
		if (event.commandId && this.mine.has(event.commandId)) return;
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
	}) {
		if (!this.info) return;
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

	/**
	 * Makes a change: shown at once, then sent. False when it is not made (read only, or against a rule, which is said).
	 */
	send(commands: DbCommand[]): boolean {
		if (this.readOnly || !this.online) return false;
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
		this.redoStack = [];
		if (commands.some(changesWhatIsShown)) this.newQuery();
		this.enqueue({ kind: "change", commandId: this.commandId(), commands });
		return true;
	}

	private commandId(): string {
		return this.options.newCommandId?.() ?? crypto.randomUUID();
	}

	undo() {
		if (this.readOnly || !this.online) return;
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

	private async run() {
		for (let job = this.queue[0]; job; job = this.queue[0]) {
			if (job.kind !== "change") {
				const stack = job.kind === "undo" ? this.undoStack : this.redoStack;
				const commands = stack.pop();
				if (!commands) {
					this.queue.shift();
					this.changed();
					continue;
				}
				job.commands = commands;
				this.changed();
			}
			this.mine.add(job.commandId);
			try {
				const applied = await this.api.change({
					id: this.id,
					commandId: job.commandId,
					commands: job.commands,
					undo: job.kind === "change" ? undefined : true,
				});
				this.queue.shift();
				if (applied.reload) this.refreshSoon();
				this.take(applied);
				const stack = job.kind === "undo" ? this.redoStack : this.undoStack;
				if (applied.inverses.length) stack.push(applied.inverses);
				if (stack.length > UNDO_STEPS) stack.shift();
				const skipped = applied.skipped[0];
				if (skipped) this.say(skipped.message);
				if (job.kind === "change") this.options.onSaved?.(job.commands);
			} catch (error) {
				this.queue.shift();
				this.say(errorMessage(error));
			}
			this.changed();
			this.refreshSoon();
		}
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

	private build(): DbSnapshot {
		const now = this.overlay();
		const schema = now?.state.schema ?? null;
		const extras = new Map<string, DbEntry>();
		for (const id of this.extras.keys()) {
			const entry = now?.state.entries.get(id);
			if (entry) extras.set(id, entry);
		}
		const rows = now?.list ?? [];
		return {
			status: this.status,
			error: this.error,
			schema,
			stats: now?.state.stats ?? null,
			hasText: this.info?.hasText ?? false,
			rev: this.info?.rev ?? 0,
			settled: this.settled,
			viewId: schema ? this.viewId(schema) : null,
			query: this.query,
			rows,
			total: this.page.total,
			hasMore: this.page.next !== null,
			loadingMore: this.loadingMore,
			sums: this.sums(schema),
			groups: this.page.groups,
			entry: (id) => rows.find((e) => e.id === id) ?? extras.get(id),
			online: this.online,
			saving: this.queue.length > 0,
			canUndo: this.undoStack.length > 0,
			canRedo: this.redoStack.length > 0,
		};
	}
}
