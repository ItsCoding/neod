// An in-memory stand-in for `notes.db.*`, built on the same pure functions as the server. For tests of the page.
import {
	applyAll,
	boardGroups,
	compareOwnOrder,
	type DbCommand,
	type DbEntry,
	type DbFileRef,
	type DbSchema,
	type DbState,
	dayCounter,
	dayOfInstant,
	dbDone,
	dbState,
	entriesInRange,
	groupDue,
	groupEntries,
	LONG_SORT_KEY,
	type NoteNode,
	type NotesDbApplied,
	type NotesDbApplyInput,
	type NotesDbByPageInput,
	type NotesDbCreateInput,
	type NotesDbDeletedInput,
	type NotesDbDeletedPage,
	type NotesDbDiscardListInput,
	type NotesDbEntriesInput,
	type NotesDbEntryChange,
	type NotesDbEntryInput,
	type NotesDbEvent,
	type NotesDbFromListInput,
	type NotesDbFromListResult,
	type NotesDbIdInput,
	type NotesDbInfo,
	type NotesDbKeepVersionInput,
	type NotesDbPage,
	type NotesDbPlanTypeInput,
	type NotesDbRange,
	type NotesDbRangeInput,
	type NotesDbReminders,
	type NotesDbReminderTimeInput,
	type NotesDbRestored,
	type NotesDbRestoreVersionInput,
	type NotesDbTickInput,
	type NotesDbTypePlan,
	type NotesDbVersionContent,
	type NotesDbVersionInput,
	type NotesDbVersionReason,
	type NotesDbWatchInput,
	notesDbTemplate,
	orderBetween,
	pageOfGroups,
	planTypeChange,
	queryEntries,
	shortenSorts,
	spanOf,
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

/** Stands in for the server's hash of the columns and views. */
const hashOf = (schema: DbSchema) => JSON.stringify(schema);

export class FakeNotesDbApi implements NotesDbApi {
	state: DbState;
	rev = 1;
	calls: { name: string; input: unknown }[] = [];
	failNext = new Map<string, Error>();
	/** What `reminders` answers. */
	remindersNow = { dayTime: "09:00", devices: 1, on: true };
	async reminders(): Promise<NotesDbReminders> {
		this.record("reminders", null);
		return { ...this.remindersNow, timeZone: this.zone };
	}
	async setReminderTime(
		input: NotesDbReminderTimeInput,
	): Promise<NotesDbReminders> {
		this.record("setReminderTime", input);
		this.remindersNow = { ...this.remindersNow, dayTime: input.time };
		return { ...this.remindersNow, timeZone: this.zone };
	}
	/** What the next change says about repeating to-dos; the next ones themselves are the server's to make. */
	repeats: NotesDbApplied["repeated"];
	/** While set, a change waits for it. */
	holding: Promise<void> | null = null;
	/** How far the server's clock is ahead of the device's. */
	ahead = 0;
	/** Reads of these do not come back. */
	private stuck = new Set<string>();
	hold(name: "entries") {
		this.stuck.add(name);
	}
	watchers = new Set<NotesDbWatcher>();
	pageSize = 100;
	rangeLimit = 500;
	/** The server's time zone, in which days are counted; by default that of the device. */
	zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
	hasText = false;
	/** The database that `entryByPage` names; by default the one that was read. */
	databaseId = "";
	private read = DB_ID;
	/** Told of an entry's page, so that the fake tree can show it. */
	onPage?: (pageId: string, entry: DbEntry) => void;
	private seen = new Map<string, NotesDbApplied>();
	/** Kept columns and views, newest first. */
	versions: NotesDbVersionContent[] = [];
	/** The lines of each entry's history, newest first. */
	changes = new Map<string, NotesDbEntryChange[]>();
	deletedPageSize = 100;

	/** Keeps the columns and views as they are now. */
	keep(
		reason: NotesDbVersionReason = "edit",
		name: string | null = null,
		at = Date.now(),
	): NotesDbVersionContent {
		const version: NotesDbVersionContent = {
			id: fakeId(),
			at,
			device: "Laptop",
			reason,
			name,
			size: hashOf(this.schema).length,
			schema: this.schema,
		};
		this.versions.unshift(version);
		return version;
	}

	private note(
		touched: {
			entry: string;
			field: string;
			before: NotesDbEntryChange["before"];
			after: NotesDbEntryChange["after"];
		}[],
		device: string,
	) {
		for (const { entry, field, before, after } of touched) {
			if (field === "sort") continue;
			const lines = this.changes.get(entry) ?? [];
			const line = { at: Date.now(), device, field, before, after };
			this.changes.set(entry, [{ seq: ++seq, ...line }, ...lines]);
		}
	}

	history: NotesDbApi["history"] = {
		entry: async (input: NotesDbEntryInput) => {
			this.record("history.entry", input);
			return this.changes.get(input.entryId) ?? [];
		},
		deleted: async (
			input: NotesDbDeletedInput,
		): Promise<NotesDbDeletedPage> => {
			this.record("history.deleted", input);
			const all = this.entryList()
				.filter((e) => e.deletedAt !== null)
				.sort((a, b) => (b.deletedAt as number) - (a.deletedAt as number));
			const from = Number(input.cursor ?? 0);
			const to = from + this.deletedPageSize;
			return {
				entries: all.slice(from, to),
				next: to < all.length ? String(to) : null,
			};
		},
		versions: async (input: NotesDbIdInput) => {
			this.record("history.versions", input);
			return this.versions.map(({ schema: _, ...info }) => info);
		},
		versionContent: async (input: NotesDbVersionInput) => {
			this.record("history.versionContent", input);
			const found = this.versions.find((v) => v.id === input.versionId);
			if (!found) throw new Error("No such version");
			return found;
		},
		keepVersion: async (input: NotesDbKeepVersionInput) => {
			this.record("history.keepVersion", input);
			const found = input.versionId
				? this.versions.find((v) => v.id === input.versionId)
				: this.keep("edit", input.name);
			if (!found) throw new Error("No such version");
			found.name = input.name;
			const { schema: _, ...info } = found;
			return info;
		},
		restoreVersion: async (
			input: NotesDbRestoreVersionInput,
		): Promise<NotesDbRestored> => {
			this.record("history.restoreVersion", input);
			const found = this.versions.find((v) => v.id === input.versionId);
			if (!found) throw new Error("No such version");
			if (input.expect && input.expect !== hashOf(this.schema))
				throw new Error(
					"The columns or views were changed meanwhile, so they were left as they are.",
				);
			const kept = this.keep("restore");
			const result = applyAll(this.state, [
				{ op: "schema.restore", schema: found.schema },
			]);
			if (!result.ok) throw new Error(result.message);
			this.state = result.state;
			this.rev += 1;
			return {
				rev: this.rev,
				inverses: [],
				skipped: [],
				entries: [],
				gone: [],
				schema: this.schema,
				keptId: kept.id,
				schemaHash: hashOf(this.schema),
			};
		},
	};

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

	/** Lists made with `fromList`, by their command id, as the server remembers them. */
	lists = new Map<
		string,
		NotesDbFromListResult & { title: string; trashed: boolean }
	>();

	async fromList(input: NotesDbFromListInput): Promise<NotesDbFromListResult> {
		this.record("fromList", input);
		let made = this.lists.get(input.commandId);
		if (!made || made.trashed) {
			const n = this.lists.size + 1;
			made = {
				id: `list${String(n).padStart(8, "0")}`,
				viewId: "viewaaaaaaaa",
				rev: 1,
				stamp: `stamp${n}`,
				title: input.title,
				trashed: false,
			};
			this.lists.set(input.commandId, made);
		}
		const { title: _, trashed: __, ...answer } = made;
		return answer;
	}

	private listOf(id: string) {
		const list = [...this.lists.values()].find((l) => l.id === id);
		if (!list) throw new Error("no such list");
		return list;
	}

	async discardList(input: NotesDbDiscardListInput) {
		this.record("discardList", { id: input.id, stamp: input.stamp });
		const list = this.listOf(input.id);
		const untouched = !list.trashed && list.stamp === input.stamp;
		if (untouched) list.trashed = true;
		return { trashed: untouched };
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
			timeZone: this.zone,
			serverName: "neo-host",
		};
	}

	async entries(input: NotesDbEntriesInput): Promise<NotesDbPage> {
		this.record("entries", input);
		if (this.stuck.has("entries")) await new Promise(() => {});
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
			{ timeZone: this.zone, now: Date.now() },
		);
		if (
			input.group === "due" ||
			(input.group === undefined && view?.kind === "todo")
		) {
			const now = Date.now() + this.ahead;
			const day = new Intl.DateTimeFormat("sv-SE", {
				timeZone: this.zone,
			}).format(now);
			return {
				rev: this.rev,
				total: all.length,
				next: null,
				sums: {},
				day,
				timeZone: this.zone,
				now,
				...pageOfGroups(
					groupDue(this.schema, all, {
						timeZone: this.zone,
						today: day,
						now,
					}),
					{
						perGroup:
							input.groupKey === undefined
								? Math.min(input.perGroup ?? 100, this.pageSize)
								: undefined,
						closed: input.closed,
						groupKey: input.groupKey,
						cursor: input.cursor,
						limit: Math.min(input.limit ?? 100, this.pageSize),
					},
				),
			};
		}
		const from = Number(input.cursor ?? 0);
		const limit = Math.min(input.limit ?? 100, this.pageSize);
		const sums: Record<string, number> = {};
		for (const [ref, fn] of Object.entries(view?.sums ?? {})) {
			const value = sumColumn(this.schema, all, ref, fn);
			if (value !== null) sums[ref] = value;
		}
		if (
			view?.groupBy &&
			(input.perGroup !== undefined || input.groupKey !== undefined)
		) {
			const context = { timeZone: this.zone, now: Date.now() };
			let groups = groupEntries(this.schema, all, view.groupBy, context);
			if (view.kind === "board")
				groups = boardGroups(this.schema, groups, view.groupBy);
			return {
				rev: this.rev,
				total: all.length,
				next: null,
				sums,
				...pageOfGroups(groups, {
					limit,
					cursor: input.cursor,
					...(input.perGroup === undefined
						? {}
						: { perGroup: Math.min(input.perGroup, this.pageSize) }),
					...(input.groupKey === undefined ? {} : { groupKey: input.groupKey }),
				}),
			};
		}
		return {
			rev: this.rev,
			entries: all.slice(from, from + limit),
			total: all.length,
			next: from + limit < all.length ? String(from + limit) : null,
			sums,
		};
	}

	async range(input: NotesDbRangeInput): Promise<NotesDbRange> {
		this.record("range", input);
		if (this.stuck.has("range")) await new Promise(() => {});
		const view = this.schema.views.find((v) => v.id === input.view);
		const now = Date.now() + this.ahead;
		const matching = queryEntries(
			this.schema,
			this.state.entries.values(),
			{
				filter: input.filter ?? view?.filter,
				extra: input.extra,
				search: input.search,
			},
			{ timeZone: this.zone, now },
		);
		const found = entriesInRange(matching, input.column, {
			from: input.from,
			to: input.to,
			timeZone: this.zone,
		});
		const limit = Math.min(input.limit ?? 500, this.rangeLimit);
		const dayOf = dayCounter(this.zone);
		return {
			rev: this.rev,
			entries: found.entries.slice(0, limit),
			more: found.entries.length > limit,
			undated: found.undated,
			...(input.without
				? {
						without: matching
							.filter((e) => !spanOf(e.values[input.column], dayOf))
							.sort(compareOwnOrder)
							.slice(0, input.without),
					}
				: {}),
			now,
			day: dayOfInstant(now, this.zone),
			timeZone: this.zone,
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
		const commands = input.commands as DbCommand[];
		if (
			commands.some(
				(c) => c.op === "column.delete" || c.op === "column.changeType",
			)
		)
			this.keep("deletion");
		this.state = result.state;
		let { inverses } = result;
		let renumbered: NotesDbApplied["renumbered"];
		// New keys for an own order whose keys grew too long, as the server gives them.
		const grown = result.touched.entries.some(
			(id) => (this.state.entries.get(id)?.sort.length ?? 0) > LONG_SORT_KEY,
		);
		if (grown) {
			const short = shortenSorts(this.state.entries.values(), inverses);
			for (const entry of short.moved) {
				this.state = { ...this.state, entries: this.state.entries.set(entry) };
				result.touched.entries.push(entry.id);
			}
			({ inverses, renumbered } = short);
		}
		this.rev += 1;
		this.note(result.touched.changes, "This device");
		const entries: DbEntry[] = [];
		const gone: string[] = [];
		for (const id of new Set(result.touched.entries)) {
			const entry = this.state.entries.get(id);
			if (entry) entries.push(entry);
			else gone.push(id);
		}
		const applied: NotesDbApplied = {
			rev: this.rev,
			inverses,
			skipped: result.skipped,
			entries,
			gone,
			...(result.touched.schema ? { schema: this.state.schema } : {}),
			...(renumbered ? { renumbered } : {}),
			...(this.repeats ? { repeated: this.repeats } : {}),
		};
		this.repeats = undefined;
		this.seen.set(input.commandId, applied);
		this.emit({
			rev: this.rev,
			commandId: input.commandId,
			device: "this",
			schema: applied.schema,
			entries,
			gone,
			renumbered,
		});
		return applied;
	}

	/** As the server: done means the tick or the choice; unticking puts the choice before back. */
	private before = new Map<string, unknown>();
	async tick(input: NotesDbTickInput): Promise<NotesDbApplied> {
		await this.holding;
		this.record("tick", input);
		const done = dbDone(this.schema);
		if (!done.ok) throw new Error(done.message);
		const entry = this.state.entries.get(input.entryId);
		if (!entry) throw new Error("This entry is not there any more.");
		if (entry.deletedAt !== null) throw new Error("This entry was deleted.");
		const is = entry.values[done.column.id] === (done.option ?? true);
		if (is === input.done)
			return {
				rev: this.rev,
				inverses: [],
				skipped: [],
				entries: [entry],
				gone: [],
			};
		if (input.done)
			this.before.set(entry.id, entry.values[done.column.id] ?? null);
		const value = input.done
			? (done.option ?? true)
			: done.option === undefined
				? false
				: (this.before.get(entry.id) ?? null);
		return this.change({
			id: input.id,
			commandId: input.commandId,
			commands: [
				{ op: "entry.set", entry: entry.id, column: done.column.id, value },
			],
		});
	}

	/** A change as another device makes it. */
	remote(commands: DbCommand[]) {
		const result = applyAll(this.state, commands);
		if (!result.ok) throw new Error(result.message);
		this.state = result.state;
		this.rev += 1;
		this.note(result.touched.changes, "Other device");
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
