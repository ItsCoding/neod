// An in-memory stand-in for `notes.db.*`, built on the same pure functions as the server. For tests of the page.
import {
	applyAll,
	type DbCommand,
	type DbEntry,
	type DbFileRef,
	type DbSchema,
	type DbState,
	dbState,
	type NoteNode,
	type NotesDbApplied,
	type NotesDbApplyInput,
	type NotesDbByPageInput,
	type NotesDbCreateInput,
	type NotesDbEntriesInput,
	type NotesDbEntryInput,
	type NotesDbEvent,
	type NotesDbIdInput,
	type NotesDbInfo,
	type NotesDbPage,
	type NotesDbPlanTypeInput,
	type NotesDbTypePlan,
	type NotesDbWatchInput,
	notesDbTemplate,
	orderBetween,
	planTypeChange,
	queryEntries,
	sumColumn,
} from "@neo/shared";
import type { NotesDbApi, NotesDbWatcher } from "./api";

export const DB_ID = "database0001";

let seq = 0;
export const fakeId = () => `x${String(++seq).padStart(11, "0")}`;

export function fakeEntry(
	title: string,
	values: DbEntry["values"] = {},
	sort?: string,
): DbEntry {
	const id = fakeId();
	return {
		id,
		title,
		values,
		sort: sort ?? id,
		createdAt: 1_000,
		deletedAt: null,
		pageId: null,
	};
}

export class FakeNotesDbApi implements NotesDbApi {
	state: DbState;
	rev = 1;
	calls: { name: string; input: unknown }[] = [];
	failNext = new Map<string, Error>();
	/** While set, a change waits for it. */
	holding: Promise<void> | null = null;
	watchers = new Set<NotesDbWatcher>();
	pageSize = 100;
	hasText = false;
	/** The database that `entryByPage` names; by default the one that was read. */
	databaseId = "";
	private read = DB_ID;
	/** Told of an entry's page, so that the fake tree can show it. */
	onPage?: (pageId: string, entry: DbEntry) => void;
	private seen = new Map<string, NotesDbApplied>();

	constructor(
		schema: DbSchema,
		entries: DbEntry[] = [],
		/** Told of a new database, so that the fake tree can show it. */
		private readonly onCreate?: (node: NoteNode) => void,
	) {
		this.state = dbState(schema, entries);
	}

	get schema() {
		return this.state.schema;
	}

	entryList() {
		return [...this.state.entries.values()];
	}

	private record(name: string, input: unknown) {
		this.calls.push({ name, input });
		const failure = this.failNext.get(name);
		if (failure) {
			this.failNext.delete(name);
			throw failure;
		}
	}

	called<T = unknown>(name: string) {
		return this.calls.filter((c) => c.name === name).map((c) => c.input as T);
	}

	commands(): DbCommand[] {
		return this.called<NotesDbApplyInput>("change").flatMap(
			(input) => input.commands as DbCommand[],
		);
	}

	async create(input: NotesDbCreateInput): Promise<NoteNode> {
		this.record("create", input);
		this.state = dbState(notesDbTemplate(input.template, fakeId), []);
		const node: NoteNode = {
			id: DB_ID,
			parentId: input.parentId,
			kind: "page",
			title: input.title,
			sort: 0,
			tags: [],
			createdAt: 1,
			updatedAt: 1,
			trashedAt: null,
			fullWidth: false,
			database: true,
		};
		this.onCreate?.(node);
		return { ...node };
	}

	async upload(databaseId: string, file: File): Promise<DbFileRef> {
		this.record("upload", { databaseId, name: file.name });
		return { fileId: fakeId(), name: file.name };
	}

	async get(input: NotesDbIdInput): Promise<NotesDbInfo> {
		this.record("get", input);
		this.read = input.id;
		return {
			id: input.id,
			rev: this.rev,
			schema: this.state.schema,
			stats: { ...this.state.stats },
			hasText: this.hasText,
		};
	}

	async entries(input: NotesDbEntriesInput): Promise<NotesDbPage> {
		this.record("entries", input);
		const view = this.schema.views.find((v) => v.id === input.view);
		const all = queryEntries(
			this.schema,
			this.state.entries.values(),
			{
				filter: input.filter ?? view?.filter,
				sorts: input.sorts ?? view?.sorts,
				extra: input.extra,
				search: input.search,
			},
			{ timeZone: input.timeZone, now: Date.now() },
		);
		const from = Number(input.cursor ?? 0);
		const limit = Math.min(input.limit ?? 100, this.pageSize);
		const sums: Record<string, number> = {};
		for (const [ref, fn] of Object.entries(view?.sums ?? {})) {
			const value = sumColumn(this.schema, all, ref, fn);
			if (value !== null) sums[ref] = value;
		}
		return {
			rev: this.rev,
			entries: all.slice(from, from + limit),
			total: all.length,
			next: from + limit < all.length ? String(from + limit) : null,
			sums,
		};
	}

	async entry(input: NotesDbEntryInput): Promise<DbEntry> {
		this.record("entry", input);
		const entry = this.state.entries.get(input.entryId);
		if (!entry) throw new Error("This entry no longer exists.");
		return entry;
	}

	async entryByPage(input: NotesDbByPageInput) {
		this.record("entryByPage", input);
		const found = this.entryList().find((e) => e.pageId === input.pageId);
		const id = this.databaseId || this.read;
		return found ? { id, entryId: found.id } : null;
	}

	/** An entry deleted for good, as another device does it. */
	purge(id: string) {
		this.state = dbState(
			this.schema,
			this.entryList().filter((e) => e.id !== id),
		);
		this.rev += 1;
		this.emit({
			rev: this.rev,
			commandId: "remote-change",
			device: "Other device",
			entries: [],
			gone: [id],
		});
	}

	async change(input: NotesDbApplyInput): Promise<NotesDbApplied> {
		await this.holding;
		this.record("change", input);
		const before = this.seen.get(input.commandId);
		if (before) return before;
		if (input.ifRev !== undefined && input.ifRev !== this.rev)
			throw new Error(
				"The database was changed meanwhile, so nothing was done. Look again.",
			);
		const result = applyAll(this.state, input.commands as DbCommand[], {
			undo: input.undo,
		});
		if (!result.ok) throw new Error(result.message);
		this.state = result.state;
		this.rev += 1;
		const entries: DbEntry[] = [];
		const gone: string[] = [];
		for (const id of result.touched.entries) {
			const entry = this.state.entries.get(id);
			if (entry) entries.push(entry);
			else gone.push(id);
		}
		const applied: NotesDbApplied = {
			rev: this.rev,
			inverses: result.inverses,
			skipped: result.skipped,
			entries,
			gone,
			...(result.touched.schema ? { schema: this.state.schema } : {}),
		};
		this.seen.set(input.commandId, applied);
		this.emit({
			rev: this.rev,
			commandId: input.commandId,
			device: "this",
			schema: applied.schema,
			entries,
			gone,
		});
		return applied;
	}

	/** A change as another device makes it. */
	remote(commands: DbCommand[]) {
		const result = applyAll(this.state, commands);
		if (!result.ok) throw new Error(result.message);
		this.state = result.state;
		this.rev += 1;
		this.emit({
			rev: this.rev,
			commandId: "remote-change",
			device: "Other device",
			schema: result.touched.schema ? this.state.schema : undefined,
			entries: result.touched.entries.flatMap(
				(id) => this.state.entries.get(id) ?? [],
			),
			gone: result.touched.entries.filter((id) => !this.state.entries.has(id)),
		});
	}

	private emit(event: NotesDbEvent) {
		for (const watcher of this.watchers) watcher.onEvent(event);
	}

	online(on: boolean) {
		for (const watcher of this.watchers) watcher.onOnline(on);
	}

	async planType(input: NotesDbPlanTypeInput): Promise<NotesDbTypePlan> {
		this.record("planType", input);
		const plan = planTypeChange(this.state, input.columnId, input.to, fakeId);
		if (!plan.ok) throw new Error(plan.message);
		return {
			lost: plan.lost.slice(0, 100),
			lostCount: plan.lost.length,
			filled: plan.filled,
			to: plan.command.to,
		};
	}

	async openPage(input: NotesDbEntryInput) {
		this.record("openPage", input);
		const entry = await this.entry(input);
		if (entry.deletedAt !== null) throw new Error("This entry was deleted.");
		const pageId = entry.pageId ?? fakeId();
		this.state = {
			...this.state,
			entries: this.state.entries.set({ ...entry, pageId }),
		};
		this.onPage?.(pageId, entry);
		return { pageId };
	}

	watch(_input: NotesDbWatchInput, watcher: NotesDbWatcher) {
		this.watchers.add(watcher);
		return () => {
			this.watchers.delete(watcher);
		};
	}

	/** For tests: entries in their own order. */
	seed(titles: string[]) {
		let sort: string | null = null;
		for (const title of titles) {
			sort = orderBetween(sort, null);
			const entry = fakeEntry(title, {}, sort);
			this.state = dbState(this.schema, [...this.entryList(), entry]);
		}
	}
}
