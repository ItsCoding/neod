// An in-memory stand-in for the `notes.*` procedures, with the server's rules that the app relies on (a folder cannot go into
// itself, trashed notes cannot be changed, positions are renumbered). For tests of the app.
import {
	NOTES_VERSIONS_DEFAULTS,
	type NoteNode,
	type NotesShares,
	type NotesVersionsSettings,
	type NoteVersionContent,
	type NoteVersionInfo,
} from "@neo/shared";
import { FakeNotesDbApi } from "./db/fake-db-api";
import type { NotesApi, StatusView } from "./queries";
import { FakeThingsApi } from "./things/fake-api";

export type FakeCall = { name: string; input: unknown };

export class FakeNotesApi implements NotesApi {
	nodes: NoteNode[];
	calls: FakeCall[] = [];
	statusValue: StatusView = {
		storage: { kind: "nas", share: "nas1", warning: null, freeBytes: null },
		backup: { lastOk: null, lastError: null, pending: 0 },
		filesBytes: 0,
	};
	statusFails = false;
	sharesValue: NotesShares = {
		chosen: null,
		shares: [
			{ name: "nas1", mounted: true },
			{ name: "nas2", mounted: false },
		],
	};
	/** Kept versions of all pages, newest first. */
	versionRows: NoteVersionContent[] = [];
	versionSettings: NotesVersionsSettings = { ...NOTES_VERSIONS_DEFAULTS };
	things = new FakeThingsApi();
	mentions: NotesApi["mentions"] = {
		naming: async () => ({ pages: [], reading: false }),
	};
	/** A neod without the Terminal, unless a test says otherwise. */
	terminal: NotesApi["terminal"] = {
		available: async () => false,
		sessions: async () => [],
		targets: async () => [],
		create: async () => ({ id: "fresh" }),
	};
	db = new FakeNotesDbApi(
		{ titleName: "Name", columns: [], views: [], roles: {} },
		[],
		(node) => {
			this.nodes.push({ ...node, sort: this.siblings(node.parentId).length });
		},
	);
	/** While set, rename, move, trash and restore wait for it (a slow server: the screen must not wait with it). */
	holding: Promise<void> | null = null;
	/** Set to make the next call of that name fail. */
	failNext = new Map<string, Error>();
	/** The last width choice: a new page starts with it. */
	private lastFullWidth = false;
	private seq = 0;
	private clock = 1_000;

	constructor(nodes: NoteNode[] = []) {
		this.nodes = nodes.map((n) => ({ ...n }));
	}

	private record(name: string, input?: unknown) {
		this.calls.push({ name, input });
		const failure = this.failNext.get(name);
		if (failure) {
			this.failNext.delete(name);
			throw failure;
		}
	}

	called(name: string) {
		return this.calls.filter((c) => c.name === name).map((c) => c.input);
	}

	private get(id: string) {
		const node = this.nodes.find((n) => n.id === id);
		if (!node) throw new Error("Not found");
		return node;
	}

	private live(id: string) {
		const node = this.get(id);
		if (node.trashedAt !== null) throw new Error("Not found");
		return node;
	}

	private below(id: string): string[] {
		const out = [id];
		for (let i = 0; i < out.length; i++) {
			for (const n of this.nodes) if (n.parentId === out[i]) out.push(n.id);
		}
		return out;
	}

	private siblings(parentId: string | null) {
		return this.nodes
			.filter((n) => n.parentId === parentId && n.trashedAt === null)
			.sort((a, b) => a.sort - b.sort);
	}

	async tree() {
		this.record("tree");
		return this.nodes.map((n) => ({ ...n, tags: [...n.tags] }));
	}

	async create(input: {
		parentId: string | null;
		kind: "folder" | "page";
		title: string;
	}) {
		this.record("create", input);
		if (input.parentId) {
			const parent = this.live(input.parentId);
			if (parent.kind !== "folder") throw new Error("Not a folder");
		}
		const node: NoteNode = {
			id: `n${String(++this.seq).padStart(11, "0")}`,
			parentId: input.parentId,
			kind: input.kind,
			title: input.title,
			sort: this.siblings(input.parentId).length,
			tags: [],
			createdAt: ++this.clock,
			updatedAt: this.clock,
			trashedAt: null,
			fullWidth: input.kind === "page" && this.lastFullWidth,
		};
		this.nodes.push(node);
		return { ...node };
	}

	async rename(input: { id: string; title: string }) {
		await this.holding;
		this.record("rename", input);
		const node = this.live(input.id);
		node.title = input.title;
		return { ...node };
	}

	async setWidth(input: { id: string; fullWidth: boolean }) {
		await this.holding;
		this.record("setWidth", input);
		const node = this.live(input.id);
		node.fullWidth = input.fullWidth;
		this.lastFullWidth = input.fullWidth;
		return { ...node };
	}

	async move(input: { id: string; parentId: string | null; index: number }) {
		await this.holding;
		this.record("move", input);
		const node = this.live(input.id);
		if (input.parentId !== null) {
			this.live(input.parentId);
			if (this.below(input.id).includes(input.parentId)) {
				throw new Error("A folder cannot be moved into itself");
			}
		}
		const others = this.siblings(input.parentId).filter(
			(n) => n.id !== input.id,
		);
		const at = Math.min(Math.max(0, input.index), others.length);
		others.splice(at, 0, node);
		node.parentId = input.parentId;
		others.forEach((n, i) => {
			n.sort = i;
		});
		return { ...node };
	}

	async trash(input: { id: string }) {
		await this.holding;
		this.record("trash", input);
		this.live(input.id);
		const stamp = ++this.clock;
		for (const id of this.below(input.id)) {
			const n = this.get(id);
			if (n.trashedAt === null) n.trashedAt = stamp;
		}
		return { ok: true };
	}

	async restore(input: { id: string }) {
		await this.holding;
		this.record("restore", input);
		const node = this.get(input.id);
		if (node.trashedAt === null) throw new Error("Not in the trash");
		const stamp = node.trashedAt;
		for (const id of this.below(input.id)) {
			const n = this.get(id);
			if (n.trashedAt === stamp) n.trashedAt = null;
		}
		const parent = node.parentId ? this.get(node.parentId) : null;
		if (parent && parent.trashedAt !== null) node.parentId = null;
		node.sort = this.siblings(node.parentId).length;
		return { ok: true };
	}

	async deleteForever(input: { id: string }) {
		this.record("deleteForever", input);
		const node = this.get(input.id);
		if (node.trashedAt === null)
			throw new Error("Only a trashed note can be deleted");
		const gone = new Set(this.below(input.id));
		this.nodes = this.nodes.filter((n) => !gone.has(n.id));
		return { ok: true };
	}

	async setTags(input: { id: string; tags: string[] }) {
		this.record("setTags", input);
		const node = this.live(input.id);
		node.tags = [...input.tags];
		return { ...node };
	}

	async search(input: { query: string; tag?: string }) {
		this.record("search", input);
		const words = input.query.toLowerCase().split(/\s+/).filter(Boolean);
		return this.nodes
			.filter((n) => n.trashedAt === null)
			.filter((n) => (input.tag ? n.tags.includes(input.tag) : true))
			.filter((n) =>
				words.every(
					(w) =>
						n.title.toLowerCase().includes(w) ||
						n.tags.some((t) => t.includes(w)),
				),
			)
			.map((n) => ({ ...n }));
	}

	private version(id: string) {
		const found = this.versionRows.find((v) => v.id === id);
		if (!found) throw new Error("No such version");
		return found;
	}

	private info({ content: _, ...info }: NoteVersionContent): NoteVersionInfo {
		return { ...info };
	}

	versions: NotesApi["versions"] = {
		list: async (input) => {
			this.record("versions.list", input);
			return this.versionRows
				.filter((v) => v.noteId === input.noteId)
				.sort((a, b) => b.at - a.at)
				.map((v) => this.info(v));
		},
		get: async (input) => {
			this.record("versions.get", input);
			return structuredClone(this.version(input.id));
		},
		keep: async (input) => {
			this.record("versions.keep", input);
			const version = this.version(input.id);
			version.name = input.name;
			return this.info(version);
		},
		unname: async (input) => {
			this.record("versions.unname", input);
			const version = this.version(input.id);
			version.name = null;
			return this.info(version);
		},
		restore: async (input) => {
			this.record("versions.restore", input);
			const { noteId } = this.version(input.id);
			const keptId = `kept${String(++this.seq).padStart(8, "0")}`;
			this.versionRows.push({
				id: keptId,
				noteId,
				at: ++this.clock,
				device: null,
				reason: "restore",
				name: null,
				size: 0,
				content: [],
			});
			return { keptId };
		},
		count: async (input) => {
			this.record("versions.count", input);
			const ids = new Set(this.below(input.noteId));
			const rows = this.versionRows.filter((v) => ids.has(v.noteId));
			return {
				count: rows.length,
				named: rows.filter((v) => v.name !== null).length,
			};
		},
		settings: async () => {
			this.record("versions.settings");
			return {
				settings: { ...this.versionSettings },
				bytes: 38_000_000,
				versions: 1214,
				pages: 86,
				named: 2,
			};
		},
		setSettings: async (input) => {
			this.record("versions.setSettings", input);
			this.versionSettings = { ...input };
			return { ok: true };
		},
	};

	async status() {
		this.record("status");
		if (this.statusFails) throw new Error("status failed");
		return this.statusValue;
	}

	async shares() {
		this.record("shares");
		return this.sharesValue;
	}

	async chooseShare(input: { share: string | null }) {
		this.record("chooseShare", input);
		this.sharesValue = { ...this.sharesValue, chosen: input.share };
		this.statusValue = {
			...this.statusValue,
			storage: input.share
				? { kind: "nas", share: input.share, warning: null, freeBytes: null }
				: {
						kind: "local",
						share: null,
						warning: "Kept on this machine's disk only",
						freeBytes: null,
					},
		};
		return this.statusValue;
	}
}

let counter = 0;
export const makeNote = (
	id: string,
	over: Partial<NoteNode> = {},
): NoteNode => ({
	id: id.padEnd(12, "0").slice(0, 12),
	parentId: null,
	kind: "page",
	title: id,
	sort: 0,
	tags: [],
	createdAt: ++counter,
	updatedAt: counter,
	trashedAt: null,
	fullWidth: false,
	...over,
});
