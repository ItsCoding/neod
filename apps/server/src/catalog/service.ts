// The App Store's catalog: refreshed from the templates, kept in SQLite, the last good copy when a refresh fails.

import {
	appCategoryOf,
	CONVERTER_VERSION,
	convertAny,
	parseYaml,
	rankedGroups,
	renderApp,
	setupsOf,
} from "@neo/catalog";
import type { ComposeModel } from "@neo/host";
import {
	type CatalogApp,
	type CatalogDetails,
	type CatalogKey,
	type CatalogPreview,
	type CatalogPreviewInput,
	type CatalogReadme,
	type CatalogSource,
	type CatalogSummary,
	type ComposeCheck,
	type ComposeValidateInput,
	catalogRepository,
	catalogVersion,
	dataDiskBindProblem,
	type EnvVarInput,
	type FolderChoice,
	NeoError,
	STANDARD_SETUP,
} from "@neo/shared";
import { z } from "zod";
import type { Db } from "../db/open.js";
import { redact } from "../jobs/redact.js";
import {
	defineJob,
	type JobContext,
	type JobService,
} from "../jobs/service.js";
import { OpQueue } from "../ops/queue.js";
import { analyzeCompose } from "../stacks/analyze.js";
import { acknowledgeable, refusedBind } from "../stacks/risk.js";
import { FEATURED, STARTERS } from "./featured.js";
import type { ActiveSource, Checkout } from "./fetch.js";
import { type Location, locationOf } from "./locations.js";
import { finished } from "./new-folders.js";
import type { ReadmeService } from "./readme/service.js";
import { repoOfApp, repoUrl, templateUrl } from "./readme/sources.js";
import { CatalogStore, type FailedTemplate, type OriginRow } from "./store.js";

const SOURCE: CatalogSource = "coolify";

/** What a manifest says of where its project lives (apps stored before the documentation was read have none). */
const manifestSource = (manifest: CatalogApp) => ({
	appId: manifest.appId,
	documentation: manifest.documentation ?? null,
	repoHints: manifest.repoHints ?? [],
	services: manifest.services,
});

/** The tags of a template and its own category (the store shows its own, coarser one), for the search. */
const searchTags = (
	manifest: Pick<CatalogApp, "category" | "tags">,
): string[] => {
	const own = manifest.category.trim();
	return own && !manifest.tags.includes(own)
		? [...manifest.tags, own]
		: manifest.tags;
};
const DAY_MS = 24 * 3600_000;
const NEW_MS = 14 * DAY_MS;
/** How often neo looks whether the daily refresh is due. */
const TICK_MS = 3600_000;

export interface CatalogDeps {
	/** The README of an app's project, fetched and kept by neo; without it the details page has no README. */
	readme?: ReadmeService;
	db: Db;
	clock: () => number;
	fetch: (signal: AbortSignal) => Promise<Checkout>;
	jobs?: JobService;
	additional?: Partial<
		Record<
			Exclude<ActiveSource, "coolify">,
			(signal: AbortSignal) => Promise<Checkout>
		>
	>;
	pruneIcons?: (keys: Set<string>) => Promise<void>;
	/** An icon file of the checkout on this box. */
	icon: (path: string) => Promise<Buffer | null>;
	onError: (error: unknown) => void;
	/** The check of the stack editor, with the variables the new stack will get. */
	validate?: (
		input: ComposeValidateInput,
		o: { env: EnvVarInput[] },
	) => Promise<ComposeCheck>;
	featured?: CatalogKey[];
	starters?: CatalogKey[];
}

export interface RefreshResult {
	/** When the catalog on this box was last refreshed. */
	updatedAt: number | null;
	/** Why the last refresh failed; the catalog shown is then the last good one. */
	stale: string | null;
	apps: number;
	failed: FailedTemplate[];
}

export interface CatalogList extends Omit<RefreshResult, "apps"> {
	/** A refresh is running (the owner's or the daily one): the page waits for it by asking again. */
	refreshing: boolean;
	apps: CatalogSummary[];
	featured: CatalogKey[];
	starters: CatalogKey[];
}

/** The app's address when the owner gave it none: its web service on the stack's own network. */
export function ownAddress(app: CatalogApp): {
	primaryUrl: string;
	primaryHost: string;
} {
	const primaryHost = app.web
		? `${app.web.service}:${app.web.port}`
		: (app.services[0]?.name ?? app.appId);
	return { primaryUrl: `http://${primaryHost}`, primaryHost };
}

/** An app that mounts a path neo refuses cannot be installed: the wizard is not offered, the stack editor is. */
function refusedMount(services: Record<string, unknown>): string | null {
	const hit = refusedBind(services);
	if (!hit) return null;
	const onDisk = dataDiskBindProblem(hit.source);
	return `${hit.service} mounts ${hit.source.slice(0, 120)}, which neod does not allow${onDisk ? `. ${onDisk}` : ""}`;
}

/** Every chosen folder lies below one of the listed locations. */
export function assertFolders(
	folders: FolderChoice[],
	locations: Location[],
): void {
	for (const { path } of folders) {
		if (path === null) continue;
		const onDisk = dataDiskBindProblem(path);
		if (onDisk) throw new NeoError("INVALID", onDisk);
		if (!locationOf(locations, path))
			throw new NeoError(
				"INVALID",
				`${path} is not a folder in one of the places neod lists`,
			);
	}
}

export class CatalogService {
	private readonly store: CatalogStore;
	private running: Promise<RefreshResult> | null = null;
	/** Why the last refresh ended without an answer of any source; null after a refresh that ran. */
	private failure: string | null = null;
	private auditClaimed = false;
	private attemptedAt = 0;
	private timer: ReturnType<typeof setInterval> | null = null;
	private readonly stopped = new AbortController();
	/** Installs, one per name at a time; a repeated `opId` gets the first one's answer. */
	readonly installs: OpQueue<"install">;

	constructor(private readonly o: CatalogDeps) {
		this.installs = new OpQueue<"install">({ clock: o.clock });
		this.store = new CatalogStore(o.db);
		o.jobs?.register(
			defineJob({
				kind: "catalog.refresh",
				params: z.object({}),
				inProcess: true,
				target: () => null,
				steps: () => this.sources().map((name) => "Refresh " + name),
				run: async (ctx) => {
					const result = await this.run(ctx);
					if (result.stale) throw Error(result.stale);
					return { apps: result.apps };
				},
			}),
		);
	}

	/** One refresh at a time: a second caller gets the running one. */
	refresh(): Promise<RefreshResult> {
		if (!this.running) {
			this.failure = null;
			this.auditClaimed = false;
		}
		this.running ??= this.startRefresh()
			.then(
				(result) => {
					this.failure = null;
					return result;
				},
				(error) => {
					// a refresh that could not even start (no source got an error of its own): the page says so
					this.failure =
						error instanceof NeoError
							? error.message
							: "Catalog refresh failed";
					throw error;
				},
			)
			.finally(() => {
				this.running = null;
			});
		return this.running;
	}

	/**
	 * The audit row of a refresh is written once, by the first owner who asks for it: a press that joins a refresh the owner
	 * did not start (the daily one, the one at start) writes it, a second press during the same refresh does not.
	 */
	claimAudit(): boolean {
		if (this.auditClaimed) return false;
		this.auditClaimed = true;
		return true;
	}

	/** An app of the App Store that is being installed or changed, if one is. */
	busyWith(): string | null {
		return this.installs.active();
	}

	/** A refresh is running (the owner's or the daily one). */
	get refreshing(): boolean {
		return this.running !== null;
	}

	private sources(): ActiveSource[] {
		return [
			"coolify",
			...(Object.keys(this.o.additional ?? {}) as ActiveSource[]),
		];
	}
	private async startRefresh() {
		if (!this.o.jobs) return this.run();
		const job = await this.o.jobs.start("catalog.refresh", {});
		const view = await finished(this.o.jobs, job.id);
		if (view.state === "cancelled" || view.state === "interrupted")
			throw new NeoError("UNAVAILABLE", "Catalog refresh interrupted");
		const result = this.status();
		if (view.state !== "succeeded" && !result.stale)
			throw new NeoError("UNAVAILABLE", "Catalog refresh failed");
		return result;
	}
	private status(): RefreshResult {
		const sources = this.sources().map((name) => ({
			name,
			row: this.store.source(name),
		}));
		const times = sources.flatMap(({ row }) =>
			row?.fetchedAt ? [row.fetchedAt] : [],
		);
		return {
			updatedAt: times.length ? Math.max(...times) : null,
			apps: this.store.activeCount(),
			stale:
				sources
					.flatMap(({ name, row }) =>
						row?.error ? [name + ": " + row.error] : [],
					)
					.join(" · ") || null,
			failed: sources.flatMap(({ name, row }) =>
				(row?.failed ?? []).map((f) => ({
					reason: f.reason,
					file: name === "coolify" ? f.file : name + "/" + f.file,
				})),
			),
		};
	}
	private async run(ctx?: JobContext<object>): Promise<RefreshResult> {
		this.attemptedAt = this.o.clock();
		const signal = ctx
			? AbortSignal.any([ctx.signal, this.stopped.signal])
			: this.stopped.signal;
		const sources = this.sources();
		if (this.o.additional) this.store.pruneDisabled(sources);
		const reasonOf = (text: string) =>
			redact(text.slice(0, 1024))
				.replace(/[\p{Cc}\p{Cf}]/gu, " ")
				.slice(0, 200);
		for (const [index, source] of sources.entries()) {
			if (signal.aborted) break;
			ctx?.step(index, "running");
			const failed: FailedTemplate[] = [];
			try {
				const format = catalogRepository(source).format;
				const fetch =
					source === "coolify" ? this.o.fetch : this.o.additional?.[source];
				if (!fetch) throw Error();
				const checkout = await fetch(signal);
				const apps = new Map<string, CatalogApp>();
				for (const [i, t] of checkout.templates.entries()) {
					await new Promise((resolve) => setImmediate(resolve));
					signal.throwIfAborted();
					if (i % 50 === 0)
						ctx?.progress(
							Math.floor(
								(100 * (index + i / checkout.templates.length)) /
									sources.length,
							),
							"Converting " +
								source +
								" (" +
								i +
								"/" +
								checkout.templates.length +
								")",
						);
					const file = t.file.replace(/[\p{Cc}\p{Cf}]/gu, " ").slice(0, 120);
					// the key the app had, so that a template that starts failing keeps its last good version
					const key = `${source}.${(t.input?.id ?? t.file.replace(/\.ya?ml$/, "")).toLowerCase().replaceAll(".", "-")}`;
					try {
						const app = convertAny(format, t, refusedMount, source);
						if ("skip" in app)
							failed.push({ file, key, reason: reasonOf(app.skip) });
						else if (app.source !== source || apps.has(app.key))
							failed.push({
								file,
								key,
								reason: "another template has this name",
							});
						else {
							const repository = catalogRepository(source);
							app.templateFile =
								repository.format === "coolify"
									? `${repository.catalogPath}/${t.file}`
									: repository.format === "runtipi"
										? `${repository.catalogPath}/${t.file}/${t.input?.yamlOnly ? "docker-compose.yml" : "docker-compose.json"}`
										: repository.format === "casaos"
											? `${repository.catalogPath}/${t.file}/docker-compose.yml`
											: repository.format === "dokploy" ||
													repository.format === "caprover" ||
													repository.format === "compose"
												? `${repository.catalogPath}/${t.file}`
												: `${t.file}/docker-compose.yml`;
							// Static ranking only. Review and install recheck the resolved stack.
							const check = analyzeCompose(
								parseYaml(app.compose) as unknown as ComposeModel,
								{
									projectDir: "/srv/stacks/neo-catalog-preview",
									nasMounts: [],
									warnings: [],
								},
							);
							app.extraPermissions = acknowledgeable(check.risks).length > 0;
							app.icon = t.icon ?? (this.o.jobs ? null : app.icon);
							apps.set(app.key, app);
						}
					} catch {
						failed.push({ file, key, reason: "adapter failed" });
					}
				}
				const before = this.store.activeCount(source);
				if (!apps.size || apps.size < before / 2)
					throw new NeoError(
						"UNAVAILABLE",
						"Only " +
							apps.size +
							" apps converted, keeping the previous catalog",
					);
				signal.throwIfAborted();
				this.store.replace({
					source,
					commit: checkout.commit,
					apps: [...apps.values()],
					failed,
					now: this.o.clock(),
				});
				ctx?.step(index, "done");
			} catch (error) {
				if (signal.aborted) break;
				const reason =
					error instanceof NeoError
						? reasonOf(error.message)
						: "Catalog refresh failed";
				this.o.onError(new Error(source + ": " + reason));
				this.store.setError(source, reason, failed);
				ctx?.step(index, "failed");
			}
		}
		const current = this.store.apps().filter((a) => !a.removed);
		await this.o.readme
			?.prune(new Set(current.map((a) => a.key)))
			.catch(this.o.onError);
		await this.o
			.pruneIcons?.(
				new Set(
					current.flatMap((a) => (a.manifest.icon ? [a.manifest.icon] : [])),
				),
			)
			.catch(this.o.onError);
		return this.status();
	}
	list(): CatalogList {
		return this.grouped().list;
	}

	/** The list, and the tile's key for every key that is in one of its groups. */
	private grouped(): { list: CatalogList; aliases: Map<string, string> } {
		const now = this.o.clock();
		const installed = new Set(this.store.installed().map((o) => o.key));
		const status = this.status();
		const rows = this.store
			.apps()
			.filter((row) => !row.removed || installed.has(row.key));
		const byKey = new Map(rows.map((r) => [r.key, r]));
		const aliases = new Map<string, string>();
		const manifests = rows.map((r) => r.manifest);
		const setups = setupsOf(manifests);
		const apps = rankedGroups(manifests, setups)
			.map((group): CatalogSummary => {
				const active = group.filter((a) => !byKey.get(a.key)?.removed);
				const manifest = active[0] ?? group[0];
				if (!manifest) throw Error("Empty catalog group");
				const key = manifest.key;
				const firstSeen = Math.min(
					...group.map((a) => byKey.get(a.key)?.firstSeen ?? 0),
				);
				for (const a of group) aliases.set(a.key, key);
				const choices = active.map((a) => ({
					key: a.key,
					source: a.source,
					level: a.level,
					extraPermissions: a.extraPermissions,
					unmaintained: a.unmaintained,
					upstreamVersion: a.upstreamVersion,
					setup: setups.get(a.key)?.setup ?? STANDARD_SETUP,
				}));
				return {
					...(choices.length > 1 ? { choices } : {}),
					key,
					source: manifest.source,
					name:
						(group.length > 1 ? setups.get(key)?.title : null) ?? manifest.name,
					summary: manifest.summary,
					category: appCategoryOf(manifest),
					// the template's own category stays searchable
					tags: searchTags(manifest),
					icon: manifest.icon,
					level: manifest.level,
					extraPermissions: manifest.extraPermissions,
					unmaintained: manifest.unmaintained,
					firstSeen,
					isNew: firstSeen > 0 && now - firstSeen < NEW_MS,
					installed: group.some((a) => installed.has(a.key)),
				};
			})
			.sort((a, b) => a.name.localeCompare(b.name));
		const list = {
			apps,
			updatedAt: status.updatedAt,
			// a refresh that could not even start has no source with an error of its own: the page still says why
			stale: status.stale ?? this.failure,
			featured: [
				...new Set(
					(this.o.featured ?? FEATURED).map((k) => aliases.get(k) ?? k),
				),
			],
			starters: [
				...new Set(
					(this.o.starters ?? STARTERS).map((k) => aliases.get(k) ?? k),
				),
			],
			failed: status.failed,
			refreshing: this.refreshing,
		};
		return { list, aliases };
	}

	/** The stored manifest, also of an app that has left the catalog. */
	get(key: CatalogKey): CatalogApp {
		const row = this.store.app(key);
		if (!row) throw new NeoError("NOT_FOUND", "That app is not in the catalog");
		return row.manifest;
	}

	/** What the details page gets: the manifest with the store's category (as the list has it), the searchable tags and the links. */
	details(key: CatalogKey): CatalogDetails {
		const manifest = this.get(key);
		const repo = repoOfApp(manifestSource(manifest));
		const { extraFiles, ...visible } = manifest;
		const { list, aliases } = this.grouped();
		const tile = list.apps.find((a) => a.key === aliases.get(key));
		return {
			...visible,
			name: tile?.name ?? manifest.name,
			installed: this.store.installed().some((o) => o.key === key),
			// what the install writes into the project: the owner sees the paths and sizes before it, not the content
			...(extraFiles?.length
				? {
						files: extraFiles.map((f) => ({
							path: f.path,
							bytes: Buffer.from(f.base64, "base64").length,
						})),
					}
				: {}),
			// an app that left the catalog is no choice, so it has none
			choices: tile?.choices?.some((c) => c.key === key)
				? tile.choices
				: undefined,
			category: appCategoryOf(manifest),
			tags: searchTags(manifest),
			links: {
				repo: repo ? repoUrl(repo) : null,
				documentation: manifest.documentation ?? null,
				template: templateUrl(manifest.source, manifest.templateFile ?? null),
			},
		};
	}

	/** The kept READMEs and their images, for the route that serves the images. */
	get readmeService(): ReadmeService | undefined {
		return this.o.readme;
	}

	/** The project's README, fetched by neo (not by the browser) and kept for a day; a state the page words when there is none. */
	async readme(key: CatalogKey): Promise<CatalogReadme> {
		const manifest = this.get(key);
		const repo = repoOfApp(manifestSource(manifest));
		if (!this.o.readme)
			return {
				state: repo ? "offline" : "no-source",
				markdown: "",
				images: [],
				base: null,
				fetchedAt: null,
				stale: false,
				truncated: false,
			};
		return this.o.readme.readme({
			key,
			repo,
			documentation: manifest.documentation ?? null,
		});
	}

	/** Whether the app is still in the catalog. */
	available(key: CatalogKey): boolean {
		return this.store.app(key)?.removed === false;
	}

	/** The stored manifest of an app the wizard may install: still in the catalog and not manual. */
	installable(key: CatalogKey): CatalogApp {
		const app = this.get(key);
		if (!this.available(key))
			throw new NeoError("INVALID", `${app.name} has left the catalog`);
		if (app.level === "manual")
			throw new NeoError(
				"INVALID",
				`${app.name} is set up by hand: ${app.manualReason ?? "open it in the stack editor"}`,
			);
		// converted by an older neo (a refresh after the update has not reached it, or its template stopped converting): it may
		// lack what the rules now do, a closed desktop port among them
		if (app.converterVersion < CONVERTER_VERSION)
			throw new NeoError(
				"UNAVAILABLE",
				`${app.name} was prepared by an older neod: refresh the catalog first`,
			);
		return app;
	}

	/**
	 * The check of the stack editor on what would be installed. No generated value is made: the secrets are placeholders, so
	 * nothing secret leaves the server.
	 */
	async preview(
		input: CatalogPreviewInput,
		locations: Location[],
	): Promise<CatalogPreview> {
		const validate = this.o.validate;
		if (!validate) throw new NeoError("UNAVAILABLE", "Docker is not enabled");
		const app = this.installable(input.key);
		assertFolders(input.folders, locations);
		const rendered = renderApp(
			app,
			{
				values: input.values,
				confirmedEmpty: input.confirmedEmpty,
				folders: input.folders,
				address: ownAddress(app),
			},
			(bytes) => new Uint8Array(bytes),
		);
		const check = await validate(
			{ name: input.name, text: rendered.compose },
			{
				env: rendered.env.map((e) =>
					e.kind === "secret" ? { ...e, value: "placeholder" } : e,
				),
			},
		);
		// The file the review shows and the stack editor takes over: variables stay variables, no value is in it.
		return {
			...check,
			compose: rendered.compose,
			version: catalogVersion(app),
		};
	}

	/** A failure that no caller gets (the clean-up after a failed install): the server's log. */
	report(error: unknown): void {
		this.o.onError(error);
	}

	/** The commit of the last good refresh. */
	commit(key?: CatalogKey): string {
		if (key) return this.store.app(key)?.upstreamCommit ?? "";
		return this.store.source(SOURCE)?.commit ?? "";
	}

	icon(path: string): Promise<Buffer | null> {
		return this.o.icon(path);
	}

	origin(stackId: string): OriginRow | null {
		return this.store.origin(stackId);
	}

	addOrigin(row: OriginRow): void {
		this.store.addOrigin(row);
	}

	removeOrigin(stackId: string): void {
		this.store.removeOrigin(stackId);
	}

	/** Refreshes now when the last one is a day old, and once a day after that. */
	start(): void {
		const tick = () => {
			const last = Math.max(
				Math.min(
					...this.sources().map((s) => this.store.source(s)?.fetchedAt ?? 0),
				),
				this.attemptedAt,
			);
			if (this.o.clock() - last >= DAY_MS) this.refresh().catch(this.o.onError);
		};
		this.timer = setInterval(tick, TICK_MS);
		this.timer.unref();
		if (
			this.o.jobs?.list({ kind: "catalog.refresh" })[0]?.state ===
				"interrupted" ||
			// a source whose apps all come from an older converter (after an update of neo) has none of what the new rules make of
			// them, the desktop mark among it: convert them now, not at the next daily refresh. A source that converted at least one
			// app since keeps the old rows of the templates that no longer convert, and is not asked for again at every start.
			this.convertedByOlderOnly()
		)
			this.refresh().catch(this.o.onError);
		else tick();
	}

	private convertedByOlderOnly(): boolean {
		const current = new Map<string, boolean>();
		for (const a of this.store.apps())
			if (!a.removed)
				current.set(
					a.source,
					(current.get(a.source) ?? false) ||
						a.manifest.converterVersion >= CONVERTER_VERSION,
				);
		return [...current.values()].some((has) => !has);
	}

	async stop(): Promise<void> {
		if (this.timer) clearInterval(this.timer);
		this.timer = null;
		this.stopped.abort();
		await this.running?.catch(() => {});
	}
}
