import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import type { DockerDriver } from "@neo/host";
import {
	ANONYMOUS_VOLUME,
	type BackupItemView,
	type BrowseInput,
	type BrowseResult,
	type ChangesInput,
	type ChangesView,
	type DownloadLinkInput,
	type DownloadLinkView,
	NeoError,
	SnapshotSelection,
} from "@neo/shared";
import type { Db } from "../../db/open.js";
import { isNeoState } from "../../jobs/kinds/volume-backup.js";
import type { StackRow } from "../../stacks/store.js";
import { checkBind } from "../docker/binds.js";
import {
	resticFailure,
	resticRun,
	resticSnapshots,
	SnapshotListError,
} from "../docker/restic.js";
import type { DockerBackupService } from "../docker/service.js";
import {
	checkHostFolder,
	hostFolderDenied,
	type RealPath,
} from "../folders/paths.js";
import type { ItemsService } from "../items/service.js";
import { parseManifest, type ServerManifest } from "../servers/manifest.js";
import {
	HOST_TREE,
	leaveProblem,
	STACK_BINDS,
	STACK_PROJECT,
	STACK_TREE,
} from "./access.js";
import { bindAccessProblem } from "./bind-access.js";
import {
	type PointSource,
	resolvePoint,
	type Snapshot,
	snapshotOf,
} from "./resolve.js";
import {
	DiffParser,
	DryRunParser,
	folderListing,
	type LsNode,
	parseLsLine,
} from "./restic-json.js";
import {
	MANIFEST_SNAPSHOT_PATH,
	serverListProblem,
	serverTakeProblem,
	unmunge,
} from "./server-access.js";
import { linesOf, repoKeyOf, SnapshotIndexes } from "./snapshot-index.js";
import { resticStream, type StreamSetup } from "./stream.js";
import { tarEntries, type ZipItem, zipStream } from "./tar-zip.js";
import { DownloadTokens } from "./tokens.js";

// Browse a backup, download from it and "what changed since": the read side of milestone B4. Everything starts at an item and one of
// the item's own restore points (`resolve.ts`); nothing here reads a snapshot id from a request.

const LIST_MS = 2 * 60_000;
const COMPARE_MS = 10 * 60_000;
/** A restic that prints more lines than this was cut by the runner (`KEEP_LINES` of `restic.ts`). */
const LINES_CUT = 20_000;
const CACHE_MAX = 200;
const CACHE_MS = 10 * 60_000;
/** The whole listing of a snapshot may take this long. */
const BUILD_MS = 30 * 60_000;
const BUILD_RETRY_MS = 10 * 60_000;
const BUILD_QUEUE_MAX = 8;
const PRUNE_MS = 60 * 60_000;

export interface BrowseDeps {
	items: ItemsService;
	/** The one repository's service: its facts, snapshots and the stack facts the comparisons need. */
	restic: Pick<
		DockerBackupService,
		| "configured"
		| "resticSetup"
		| "snapshotsWithTag"
		| "shareMount"
		| "mountsOf"
		| "bindsOf"
		| "bindEnv"
		| "volumePlan"
		| "movedFolders"
		| "planReader"
	>;
	/** For the streams of downloads. */
	docker: Pick<DockerDriver, "runOnceStream">;
	stacks: { byId(id: string): StackRow | null };
	projectDirOf(row: StackRow): string;
	clock: () => number;
	db?: Db;
	realpath?: RealPath;
	/** How long a listing is kept (default 10 minutes). */
	cacheMs?: number;
	/**
	 * Per-snapshot indexes on disk: the first folder request of a snapshot starts listing the whole snapshot once, and every folder of
	 * it is then answered from the index. Absent: every folder is listed on its own, as it always was. `dir` defaults to a folder next
	 * to restic's cache.
	 */
	index?: { dir?: string; maxEntries?: number; maxBytes?: number };
	onError?: (what: string, error: unknown) => void;
}

interface Listing {
	nodes: LsNode[];
	more: boolean;
	at: number;
}

/** A download that is ready to send. */
export interface OpenedDownload {
	itemId: string;
	/** The name the browser saves it as (not yet made safe for a header). */
	name: string;
	contentType: string;
	/** Bytes, when known in advance (a single file). */
	size: number | null;
	body: Readable;
	/** The client went away: stop restic and remove its container. */
	abort(): void;
}

const dirOf = (path: string): string => {
	const at = path.lastIndexOf("/");
	return at <= 0 ? "/" : path.slice(0, at);
};
const baseOf = (path: string): string => path.slice(path.lastIndexOf("/") + 1);
const isServerKind = (kind: string): boolean =>
	kind === "server-folders" ||
	kind === "server-project" ||
	kind === "server-container";

export class BrowseService {
	readonly tokens: DownloadTokens;
	private readonly cache = new Map<string, Listing>();
	private readonly inflight = new Map<string, Promise<Listing>>();
	private readonly manifests = new Map<string, Promise<ServerManifest>>();
	private idx: SnapshotIndexes | null = null;
	/** Snapshots whose index is waiting or being made. */
	private readonly building = new Set<string>();
	private readonly buildQueue: string[] = [];
	private buildBusy = false;
	private readonly buildFailed = new Map<string, number>();
	private lastPrune = Number.NEGATIVE_INFINITY;

	constructor(private readonly d: BrowseDeps) {
		this.tokens = new DownloadTokens({ clock: d.clock });
	}

	private get src(): PointSource {
		return {
			items: this.d.items,
			snapshotsWithTag: (tag) => this.d.restic.snapshotsWithTag(tag),
		};
	}

	private denied(): string[] {
		return hostFolderDenied(this.d.restic.shareMount());
	}

	private need(): void {
		if (!this.d.restic.configured())
			throw new NeoError(
				"UNAVAILABLE",
				"The backup repository is not set up yet (Backups › Storage)",
			);
	}

	/** What a server item's snapshot says it holds (its manifest); kept per snapshot, which never changes. */
	private manifestOf(snapshotId: string): Promise<ServerManifest> {
		const kept = this.manifests.get(snapshotId);
		if (kept) return kept;
		const work = (async () => {
			const setup = await this.d.restic.resticSetup();
			const out = await resticRun(
				setup,
				["dump", snapshotId, MANIFEST_SNAPSHOT_PATH],
				{
					readOnlyRepo: true,
					raw: { maxBytes: 256 * 1024 },
					signal: AbortSignal.timeout(LIST_MS),
				},
			);
			const manifest = out.code === 0 ? parseManifest(out.text ?? "") : null;
			if (!manifest)
				throw new NeoError(
					"UNAVAILABLE",
					"That backup does not say which folders of the server it holds",
				);
			return manifest;
		})();
		this.manifests.set(snapshotId, work);
		work.catch(() => this.manifests.delete(snapshotId));
		for (const old of [...this.manifests.keys()].slice(0, -CACHE_MAX))
			this.manifests.delete(old);
		return work;
	}

	// ---- listing ----

	// ---- the index of a snapshot ----

	private async indexes(): Promise<{
		idx: SnapshotIndexes;
		repo: string;
	} | null> {
		const cfg = this.d.index;
		if (!cfg) return null;
		const setup = await this.d.restic.resticSetup();
		this.idx ??= new SnapshotIndexes({
			dir: cfg.dir ?? join(dirname(setup.cacheDir), "browse-index"),
			clock: this.d.clock,
			...(cfg.maxEntries !== undefined ? { maxEntries: cfg.maxEntries } : {}),
			...(cfg.maxBytes !== undefined ? { maxBytes: cfg.maxBytes } : {}),
			...(this.d.onError ? { onError: this.d.onError } : {}),
		});
		return { idx: this.idx, repo: repoKeyOf(setup.repoDir) };
	}

	/**
	 * Has the snapshot listed whole in the background, one at a time (and not more than a few waiting). Nothing waits for it: until it
	 * is done every folder is listed on its own. A snapshot that failed is not tried again for a while.
	 */
	queueBuild(snapshotId: string): void {
		if (!this.d.index || this.building.has(snapshotId)) return;
		const failed = this.buildFailed.get(snapshotId);
		if (failed !== undefined && this.d.clock() - failed < BUILD_RETRY_MS)
			return;
		if (this.buildQueue.length >= BUILD_QUEUE_MAX) return;
		this.building.add(snapshotId);
		this.buildQueue.push(snapshotId);
		void this.pump();
	}

	/** After a backup run succeeded: its snapshot gets its index now, so that the first browse is already fast. */
	async prewarm(itemId: string, snapshotId: string): Promise<void> {
		if (!this.d.index || !this.d.restic.configured()) return;
		const point = await resolvePoint(this.src, itemId, snapshotId).catch(
			() => null,
		);
		if (point) this.queueBuild(point.snapshotId);
	}

	/** Resolves when the queue of index builds is empty (tests). */
	async idle(): Promise<void> {
		while (this.buildBusy || this.buildQueue.length > 0)
			await new Promise((resolve) => setTimeout(resolve, 5));
	}

	private async pump(): Promise<void> {
		if (this.buildBusy) return;
		this.buildBusy = true;
		try {
			for (let id = this.buildQueue.shift(); id; id = this.buildQueue.shift()) {
				try {
					await this.buildIndex(id);
				} catch (error) {
					this.buildFailed.set(id, this.d.clock());
					this.d.onError?.("the index of a backup could not be made", error);
				} finally {
					this.building.delete(id);
				}
			}
		} finally {
			this.buildBusy = false;
		}
	}

	private async buildIndex(snapshotId: string): Promise<void> {
		const ix = await this.indexes();
		if (!ix) return;
		const { idx, repo } = ix;
		if (idx.has(repo, snapshotId) || idx.tooBig(repo, snapshotId)) return;
		const builder = idx.begin(repo, snapshotId);
		if (!builder) return;
		let stream: Awaited<ReturnType<typeof resticStream>> | undefined;
		try {
			const setup: StreamSetup = {
				...(await this.d.restic.resticSetup()),
				docker: this.d.docker,
			};
			stream = await resticStream(
				setup,
				["ls", "--json", snapshotId, "--recursive"],
				AbortSignal.timeout(BUILD_MS),
			);
			for await (const line of linesOf(stream.stdout)) {
				if (builder.add(line)) continue;
				// more entries than the cap: this snapshot is listed folder by folder, as before
				stream.kill();
				builder.abort();
				idx.markTooBig(repo, snapshotId);
				return;
			}
			const end = await stream.done;
			if (end.code !== 0)
				throw new Error(resticFailure(end.stderr.split("\n"), end.code ?? 1));
			builder.commit();
			void this.pruneIndexes();
		} catch (error) {
			builder.abort();
			throw error;
		} finally {
			stream?.kill();
		}
	}

	/** Removes the indexes of snapshots that are gone from the repository (at most once an hour). */
	private async pruneIndexes(): Promise<void> {
		const now = this.d.clock();
		if (now - this.lastPrune < PRUNE_MS) return;
		this.lastPrune = now;
		try {
			const ix = await this.indexes();
			if (!ix) return;
			let listed: Awaited<ReturnType<typeof resticSnapshots>>;
			try {
				listed = await resticSnapshots(await this.d.restic.resticSetup(), [], {
					signal: AbortSignal.timeout(LIST_MS),
				});
			} catch (error) {
				// restic itself failed: try again in an hour; a list that could not be read is reported, and nothing is removed
				if (error instanceof SnapshotListError && error.reason === "restic")
					return;
				throw error;
			}
			const ids = new Set(listed.map((s) => s.id));
			// an empty answer is more likely a failure than a repository without any backup: nothing is removed on it
			if (ids.size > 0) ix.idx.prune({ repo: ix.repo, ids });
		} catch (error) {
			this.d.onError?.("old backup indexes could not be cleared", error);
		}
	}

	/** The listing of one folder of a snapshot: from its index when it has one, else from the cache while it is fresh (10 minutes). */
	private async list(snapshotId: string, path: string): Promise<Listing> {
		// a repository that cannot be reached is the listing's own error to tell, not the index's
		const ix = await this.indexes().catch(() => null);
		if (ix) {
			const hit = ix.idx.children(ix.repo, snapshotId, path);
			if (hit)
				return {
					nodes: hit.self ? [hit.self, ...hit.nodes] : hit.nodes,
					more: hit.more,
					at: this.d.clock(),
				};
			// no index yet: it is made in the background, and this folder is listed on its own, so that the first click is not slower
			this.queueBuild(snapshotId);
			void this.pruneIndexes();
		}
		const key = `${snapshotId}\0${path}`;
		const now = this.d.clock();
		const hit = this.cache.get(key);
		if (hit && now - hit.at < (this.d.cacheMs ?? CACHE_MS)) return hit;
		const running = this.inflight.get(key);
		if (running) return running;
		const work = (async () => {
			const setup = await this.d.restic.resticSetup();
			// the lines are read whole: a node line with a long path is longer than the 2000 characters `lines` keeps, and a cut
			// line is no JSON, so the entry would silently be missing from the folder
			const nodes: LsNode[] = [];
			let seen = 0;
			const out = await resticRun(setup, ["ls", snapshotId, path], {
				readOnlyRepo: true,
				json: true,
				signal: AbortSignal.timeout(LIST_MS),
				onFullLine: (line) => {
					if (seen++ >= LINES_CUT) return;
					const node = parseLsLine(line);
					if (node) nodes.push(node);
				},
			});
			if (out.code !== 0)
				throw new NeoError("UNAVAILABLE", resticFailure(out.lines, out.code));
			const made: Listing = {
				nodes,
				more: seen >= LINES_CUT,
				at: this.d.clock(),
			};
			this.cache.set(key, made);
			for (const old of [...this.cache.keys()].slice(0, -CACHE_MAX))
				this.cache.delete(old);
			return made;
		})().finally(() => this.inflight.delete(key));
		this.inflight.set(key, work);
		return work;
	}

	/** What is at `path`: its own node (from the parent's listing, or by asking for the path itself), or null when it is not there. */
	private async nodeOf(
		snapshotId: string,
		path: string,
	): Promise<LsNode | null> {
		const parent = await this.list(snapshotId, dirOf(path));
		const inParent = parent.nodes.find((n) => n.path === path);
		if (inParent || !parent.more) return inParent ?? null;
		// the parent's listing was cut short: ask for the path itself (restic prints its own node first)
		const own = await this.list(snapshotId, path);
		return own.nodes.find((n) => n.path === path) ?? null;
	}

	async browse(input: BrowseInput): Promise<BrowseResult> {
		this.need();
		const point = await resolvePoint(this.src, input.id, input.pointId);
		const server = isServerKind(point.kind)
			? await this.manifestOf(point.snapshotId)
			: null;
		if (server) {
			const problem = serverListProblem(server, input.path);
			if (problem) throw new NeoError("INVALID", problem);
		}
		if (point.kind === "stack") {
			const bound = await bindAccessProblem(
				this.d.restic,
				point.item.name,
				input.path,
			);
			if (bound) throw new NeoError("INVALID", bound);
		}
		const found = await this.list(point.snapshotId, input.path);
		if (input.path !== "/") {
			const self = found.nodes.find((n) => n.path === input.path);
			if (!self)
				throw new NeoError("NOT_FOUND", "That folder is not in this backup");
			if (self.type !== "dir")
				throw new NeoError("INVALID", "That is not a folder");
		}
		const view = folderListing(found.nodes, input.path, found.more);
		if (server) {
			// only what the manifest holds is shown, links as what they pointed to on the server
			view.entries = view.entries
				.filter(
					(e) =>
						e.path === "/dumps" ||
						e.path === "/mirror" ||
						(e.path.startsWith("/dumps/")
							? serverTakeProblem(server, e.path) === null
							: serverListProblem(server, e.path) === null),
				)
				.map((e) =>
					e.target === undefined ? e : { ...e, target: unmunge(e.target) },
				);
		}
		return { path: input.path, ...view };
	}

	// ---- download ----

	/** Checks the picked paths against the item and the snapshot; the nodes of the paths, in the order given. */
	private async checkPicked(
		itemId: string,
		pointId: string,
		paths: string[],
	): Promise<{
		item: BackupItemView;
		snapshotId: string;
		nodes: LsNode[];
	}> {
		this.need();
		const picked = SnapshotSelection.safeParse(paths);
		if (!picked.success)
			throw new NeoError("INVALID", "Those are not paths of a backup");
		const point = await resolvePoint(this.src, itemId, pointId);
		const kind = point.kind;
		if (
			kind !== "stack" &&
			kind !== "host-folders" &&
			kind !== "neo" &&
			!isServerKind(kind)
		)
			throw new NeoError("INVALID", "Nothing can be downloaded from that item");
		const server = isServerKind(kind)
			? await this.manifestOf(point.snapshotId)
			: null;
		const nodes: LsNode[] = [];
		for (const path of picked.data) {
			const problem = server
				? serverTakeProblem(server, path)
				: leaveProblem(
						kind as "stack" | "host-folders" | "neo",
						path,
						this.denied(),
					);
			if (problem) throw new NeoError("INVALID", problem);
			if (kind === "stack") {
				const bound = await bindAccessProblem(
					this.d.restic,
					point.item.name,
					path,
				);
				if (bound) throw new NeoError("INVALID", bound);
			}
			const node = await this.nodeOf(point.snapshotId, path);
			if (!node)
				throw new NeoError(
					"NOT_FOUND",
					`${baseOf(path)} is not in this backup`,
				);
			if (node.type !== "file" && node.type !== "dir")
				throw new NeoError(
					"INVALID",
					`${node.name} is a link or a special file; it cannot be downloaded`,
				);
			nodes.push(node);
		}
		return { item: point.item, snapshotId: point.snapshotId, nodes };
	}

	/** A one-time link (60 seconds, this session only) to download the picked files, or a zip of them. */
	async downloadLink(
		session: string,
		input: DownloadLinkInput,
	): Promise<DownloadLinkView> {
		const { nodes } = await this.checkPicked(
			input.id,
			input.pointId,
			input.paths,
		);
		const { token, expiresAt } = this.tokens.issue(session, {
			itemId: input.id,
			pointId: input.pointId,
			paths: nodes.map((n) => n.path),
		});
		return { url: `/api/backups/download/${token}`, expiresAt };
	}

	/**
	 * Uses a token: it is spent at once, whatever follows. The item, the point and every path are checked again as for a link (the
	 * backup may have been deleted since). Resolves when restic has produced its first byte, so that a failure before any byte is an
	 * error answer and not an empty download.
	 */
	async openDownload(
		session: string,
		token: string,
		signal?: AbortSignal,
	): Promise<OpenedDownload> {
		const grant = this.tokens.redeem(session, token);
		if (!grant)
			throw new NeoError(
				"NOT_FOUND",
				"That download is not ready any more; start it again",
			);
		const { item, snapshotId, nodes } = await this.checkPicked(
			grant.itemId,
			grant.pointId,
			grant.paths,
		);
		const setup: StreamSetup = {
			...(await this.d.restic.resticSetup()),
			docker: this.d.docker,
		};
		const only = nodes.length === 1 ? nodes[0] : undefined;
		// a folder of a server is zipped here, entry by entry (links and special files are left out): the folder itself comes from
		// restic as a tar and never as restic's own zip, which would keep a link of the mirror as a link
		const fromServer = isServerKind(item.kind);
		if (only && !(fromServer && only.type === "dir")) {
			const isFile = only.type === "file";
			const stream = await resticStream(
				setup,
				isFile
					? ["dump", snapshotId, only.path]
					: ["dump", "--archive", "zip", snapshotId, only.path],
				signal,
			);
			const body = await firstByteOrFail(stream);
			return {
				itemId: item.id,
				name: isFile ? only.name : `${only.name}.zip`,
				contentType: isFile ? "application/octet-stream" : "application/zip",
				size: isFile ? only.size : null,
				body,
				abort: () => stream.kill(),
			};
		}
		const aborts: (() => void)[] = [];
		const source = zipStream(
			selectionItems(setup, snapshotId, nodes, signal, aborts),
		);
		return {
			itemId: item.id,
			name: only ? `${only.name}.zip` : `${item.name} backup.zip`,
			contentType: "application/zip",
			size: null,
			body: Readable.from(source),
			abort: () => {
				for (const stop of aborts) stop();
			},
		};
	}

	// ---- what changed ----

	async changes(input: ChangesInput): Promise<ChangesView> {
		this.need();
		const item = this.d.items.get(input.id);
		if (item.kind === "machine")
			return this.machineChanges(item, input.pointId);
		const point = await resolvePoint(this.src, input.id, input.pointId);
		const picked = input.paths ? SnapshotSelection.parse(input.paths) : [];
		// the picked paths narrow what is shown: a part of the backup that is withheld cannot be asked for
		if (point.kind === "neo")
			for (const path of picked) {
				const problem = leaveProblem("neo", path);
				if (problem) throw new NeoError("INVALID", problem);
			}
		const server = isServerKind(point.kind)
			? await this.manifestOf(point.snapshotId)
			: null;
		if (server)
			for (const path of picked) {
				const problem = serverTakeProblem(server, path);
				if (problem) throw new NeoError("INVALID", problem);
			}
		const notes: string[] = [];
		const isNewest = point.newest?.snapshotId === point.snapshotId;
		const empty = {
			new: 0,
			modified: 0,
			removed: 0,
			entries: [],
			truncated: false,
		};
		let between: ChangesView["betweenPoints"] = null;
		let since: ChangesView["sinceNewest"] = null;
		if (point.newest) {
			if (isNewest) between = empty;
			else {
				try {
					const setup = await this.d.restic.resticSetup();
					// every line is read as it comes: the runner keeps only the first 20,000, and a big comparison prints more
					const parser = new DiffParser(
						picked,
						// what neo's backup holds but never gives out is not shown in a list of changes either
						point.kind === "neo"
							? (path) => leaveProblem("neo", path) !== null
							: server
								? (path) => serverTakeProblem(server, path) !== null
								: null,
					);
					const out = await resticRun(
						setup,
						["diff", point.snapshotId, point.newest.snapshotId],
						{
							readOnlyRepo: true,
							json: true,
							onFullLine: (line) => parser.feed(line),
							signal: AbortSignal.timeout(COMPARE_MS),
						},
					);
					if (out.code !== 0)
						throw new Error(
							resticFailure(
								[...out.lines, ...(parser.lastError ? [parser.lastError] : [])],
								out.code,
							),
						);
					between = parser.result();
					// restic compares by path, and a redeploy gives a volume without a name a new one
					// a single container's volume is called by its place alone, the first of two by "(container 1)" too
					const at = (label: string) =>
						/\(container \d+\)$/.test(label) ? label : `${label} (container 1)`;
					const now = point.newest.unnamed ?? [];
					const replaced = (point.unnamed ?? []).filter(
						(was) =>
							!now.some((v) => v.name === was.name) &&
							now.some((v) => at(v.label) === at(was.label)),
					);
					// one note for all of them, cut to what the answer takes (five notes of 300 characters)
					if (replaced.length > 0) {
						const which = replaced
							.map((v) => v.label)
							.join(", ")
							.slice(0, 200);
						notes.push(
							replaced.length === 1
								? `${which} has a new volume since then, so its files count as removed and new.`
								: `${which} have new volumes since then, so their files count as removed and new.`,
						);
					}
					if (point.kind === "neo")
						notes.push(
							"Parts of neod's backup that hold its secrets are not listed.",
						);
				} catch (error) {
					notes.push(
						`The backups could not be compared: ${error instanceof Error ? error.message : "restic failed"}`.slice(
							0,
							280,
						),
					);
				}
			}
			const dry = await this.dryRun(
				point.item,
				point.newest.snapshotId,
				picked,
			);
			since = dry.set;
			notes.push(...dry.notes);
		}
		return {
			newestPointId: point.newest?.pointId ?? null,
			isNewest,
			sinceNewest: since,
			betweenPoints: between,
			disks: null,
			notes: notes.slice(0, 5),
		};
	}

	/** A machine has no files in its backups: its disks, as they were in this backup and in the newest. */
	private async machineChanges(
		item: BackupItemView,
		pointId: string,
	): Promise<ChangesView> {
		const driver = this.d.items.registry.get("machine");
		const points = await this.d.items.points(item.id);
		const point = points.find((p) => p.pointId === pointId);
		if (!point || !driver?.diskSizes)
			throw new NeoError("NOT_FOUND", "That backup is not part of this item");
		const newest = points[0];
		const here = await driver.diskSizes(item.id, point.pointId);
		const latest =
			newest && newest.pointId !== point.pointId
				? await driver.diskSizes(item.id, newest.pointId)
				: here;
		return {
			newestPointId: newest?.pointId ?? null,
			isNewest: newest?.pointId === point.pointId,
			sinceNewest: null,
			betweenPoints: null,
			disks: here.map((d) => ({
				name: d.name,
				bytes: d.bytes,
				newestBytes: latest.find((l) => l.name === d.name)?.bytes ?? null,
				virtualSize: d.virtualSize,
			})),
			notes: [
				"A machine is restored whole: its disks are compared by size, not file by file.",
			],
		};
	}

	/** The live data against the newest backup: a dry run of a backup that saves nothing. */
	private async dryRun(
		item: BackupItemView,
		newestId: string,
		picked: string[],
	): Promise<{ set: ChangesView["sinceNewest"]; notes: string[] }> {
		const notes: string[] = [];
		if (isServerKind(item.kind))
			return {
				set: null,
				notes: [
					"What is on the server now is not compared: its files are copied here only while a backup runs.",
				],
			};
		if (item.kind === "neo")
			return {
				set: null,
				notes: [
					"neod's data is copied only while a backup runs, so there is nothing to compare it with now.",
				],
			};
		try {
			const newest = await snapshotOf(this.src, item, newestId);
			const mounts: {
				source: string;
				target: string;
				readOnly: boolean;
				type: "volume" | "bind";
			}[] = [];
			if (item.kind === "host-folders") {
				for (const path of newest.paths) {
					if (!path.startsWith(`${HOST_TREE}/`)) continue;
					const host = path.slice(HOST_TREE.length);
					try {
						mounts.push({
							source: await checkHostFolder(
								host,
								this.denied(),
								this.d.realpath,
							),
							target: path,
							readOnly: true,
							type: "bind",
						});
					} catch {
						notes.push(
							`${host} is not read any more, so it is left out of the comparison.`,
						);
					}
				}
			} else {
				await this.stackMounts(item, newest, mounts, notes);
			}
			if (mounts.length === 0)
				return {
					set: null,
					notes: [
						...notes,
						"There is nothing of this backup left to compare with.",
					],
				};
			const setup = await this.d.restic.resticSetup();
			const parser = new DryRunParser(picked);
			const out = await resticRun(
				setup,
				[
					"backup",
					"--dry-run",
					"--verbose",
					"--parent",
					newestId,
					"--host",
					"neo",
					"--one-file-system",
					...newest.excludes.map((e) => `--exclude=${e}`),
					...mounts.map((m) => m.target),
				],
				{
					readOnlyRepo: true,
					json: true,
					mounts,
					onFullLine: (line) => parser.feed(line),
					signal: AbortSignal.timeout(COMPARE_MS),
				},
			);
			if (out.code !== 0)
				throw new Error(
					resticFailure(
						[...out.lines, ...(parser.lastError ? [parser.lastError] : [])],
						out.code,
					),
				);
			notes.push(
				"Files that are gone now are not listed: only a comparison of two backups sees them.",
			);
			const set = parser.result();
			if (set.truncated && !parser.sawSummary)
				notes.push(
					"restic did not finish its summary, so these counts are at least what they say.",
				);
			return { set, notes };
		} catch (error) {
			return {
				set: null,
				notes: [
					...notes,
					`The data now could not be compared: ${error instanceof Error ? error.message : "restic failed"}`.slice(
						0,
						280,
					),
				],
			};
		}
	}

	/** The live volumes and the project folder of a stack that the newest backup holds, read-only; never a volume that is gone (Docker would make it). */
	private async stackMounts(
		item: BackupItemView,
		newest: Snapshot,
		mounts: {
			source: string;
			target: string;
			readOnly: boolean;
			type: "volume" | "bind";
		}[],
		notes: string[],
	): Promise<void> {
		const mine = await this.d.restic.mountsOf(item.name);
		const row = this.d.stacks.byId(item.id.replace(/^stack-/, ""));
		const read = row ? this.d.restic.planReader(row) : undefined;
		for (const path of newest.paths) {
			if (path === STACK_PROJECT) {
				const dir = row ? this.d.projectDirOf(row) : null;
				if (
					!dir ||
					isNeoState(dir) ||
					!mine.some((m) => m.id === "project" && m.backupable)
				)
					notes.push(
						"The project folder is not there now, so it is left out of the comparison.",
					);
				else
					mounts.push({
						source: dir,
						target: path,
						readOnly: true,
						type: "bind",
					});
			} else if (path.startsWith(`${STACK_BINDS}/`)) {
				// a bind mount: only where the stack still binds it and a backup may still take it
				const key = path.slice(STACK_BINDS.length + 1);
				const bound = (await this.d.restic.bindsOf(item.name)).find(
					(b) => b.key === key,
				);
				try {
					if (!bound || bound.problem) throw new Error("not bound");
					const checked = await checkBind(
						bound.source,
						this.d.restic.bindEnv(),
						{
							...(this.d.realpath ? { realpath: this.d.realpath } : {}),
						},
					);
					mounts.push({
						source: checked.real,
						target: path,
						readOnly: true,
						type: "bind",
					});
				} catch {
					notes.push(
						`The bind mount ${bound?.source ?? key} is not read now, so it is left out of the comparison.`,
					);
				}
			} else if (path.startsWith(`${STACK_TREE}/`)) {
				const name = path.slice(STACK_TREE.length + 1);
				// an unnamed volume is compared with the one the service has at its path now
				const plan = row
					? await this.d.restic
							.volumePlan(row, newest.id, name, true)
							.catch(() => null)
					: null;
				const source =
					plan?.place || plan?.data !== undefined
						? plan.into
						: mine.some((m) => m.id === `volume:${name}` && m.backupable)
							? name
							: null;
				if (source)
					mounts.push({
						source,
						target: path,
						readOnly: true,
						type: "volume",
					});
				else
					notes.push(
						`${ANONYMOUS_VOLUME.test(name) ? "An unnamed volume" : `The volume ${name}`} is not there now, so it is left out of the comparison.`,
					);
			}
		}
	}
}

/** Reads the first chunk of a stream; a restic that failed before any byte is an error, not an empty download. */
async function firstByteOrFail(
	stream: Awaited<ReturnType<typeof resticStream>>,
): Promise<Readable> {
	const it = stream.stdout[Symbol.asyncIterator]();
	const first = await it.next();
	if (first.done) {
		const end = await stream.done;
		if (end.code !== 0)
			throw new NeoError(
				"UNAVAILABLE",
				resticFailure(end.stderr.split("\n"), end.code ?? 1),
			);
		return Readable.from([]);
	}
	return Readable.from(
		(async function* () {
			try {
				yield first.value;
				for (;;) {
					const next = await it.next();
					if (next.done) break;
					yield next.value;
				}
				const end = await stream.done;
				// a download that ends in an error must not look complete
				if (end.code !== 0)
					throw new Error(resticFailure(end.stderr.split("\n"), end.code ?? 1));
			} finally {
				stream.kill();
			}
		})(),
	);
}

/** One entry name of the zip: a name that no earlier top-level entry has taken (`a.txt`, `a (2).txt`, `a (3).txt`). */
function freeName(name: string, taken: Set<string>): string {
	if (!taken.has(name)) return name;
	const dot = name.lastIndexOf(".");
	const [stem, ext] =
		dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
	for (let n = 2; ; n += 1) {
		const next = `${stem} (${n})${ext}`;
		if (!taken.has(next)) return next;
	}
}

/**
 * The entries of the zip of a selection: a file as one entry of its own name, a folder as its own name and everything below it. Each
 * path is dumped on its own (`restic dump` takes one path), a folder as a tar stream whose entries are renamed to sit below the
 * folder's name whichever way restic names them (with the path in the snapshot, or without it).
 */
async function* selectionItems(
	setup: StreamSetup,
	snapshotId: string,
	nodes: LsNode[],
	signal: AbortSignal | undefined,
	aborts: (() => void)[],
): AsyncGenerator<ZipItem> {
	const taken = new Set<string>();
	for (const node of nodes) {
		const top = freeName(node.name, taken);
		taken.add(top);
		if (node.type === "file") {
			const stream = await resticStream(
				setup,
				["dump", snapshotId, node.path],
				signal,
			);
			aborts.push(() => stream.kill());
			yield { name: top, mtime: node.mtime, body: checked(stream) };
			continue;
		}
		const stream = await resticStream(
			setup,
			["dump", "--archive", "tar", snapshotId, node.path],
			signal,
		);
		aborts.push(() => stream.kill());
		const inside = node.path.replace(/^\//, "");
		yield { name: top, dir: true, mtime: node.mtime };
		for await (const entry of tarEntries(stream.stdout)) {
			if (entry.type === "other") continue;
			let name = entry.name;
			if (name === inside) continue;
			if (name.startsWith(`${inside}/`)) name = name.slice(inside.length + 1);
			else if (name === node.name) continue;
			else if (name.startsWith(`${node.name}/`))
				name = name.slice(node.name.length + 1);
			yield {
				name: `${top}/${name}`,
				dir: entry.type === "dir",
				mtime: entry.mtime,
				body: entry.body,
			};
		}
		const end = await stream.done;
		if (end.code !== 0)
			throw new Error(resticFailure(end.stderr.split("\n"), end.code ?? 1));
	}
}

/** The bytes of a dump; the zip stops with restic's own words when the dump failed. */
async function* checked(
	stream: Awaited<ReturnType<typeof resticStream>>,
): AsyncGenerator<Buffer> {
	for await (const chunk of stream.stdout) yield chunk;
	const end = await stream.done;
	if (end.code !== 0)
		throw new Error(resticFailure(end.stderr.split("\n"), end.code ?? 1));
}
