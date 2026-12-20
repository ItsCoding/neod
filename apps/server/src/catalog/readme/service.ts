// The README of an app's project, fetched on the server when the owner opens the details page and kept in a cache folder:
//   <dir>/<app key>/readme.json        what the page shows (the text, the images by id) and when it was fetched
//   <dir>/<app key>/<id>.<png|jpg|gif|webp>   an image, as the bytes said it is (never as a header said)
// The browser never asks a third party for anything: it gets the text from here and the images from `route.ts`. Nothing that is
// fetched is run, and nothing is written outside this folder (names are made from an id of hex digits and a fixed extension).

import { createHash } from "node:crypto";
import {
	mkdir,
	readdir,
	readFile,
	rename,
	rm,
	stat,
	utimes,
	writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import type { CatalogKey, CatalogReadme } from "@neo/shared";
import {
	FetchFailed,
	type GetDeps,
	guardedGet,
	IMAGE_TYPES,
	MAX_IMAGE_BYTES,
	MAX_README_BYTES,
	sniffImage,
	TEXT_TYPES,
} from "./fetch.js";
import { findImages, readableMarkdown } from "./markdown.js";
import {
	blobBase,
	imageHosts,
	README_HOST,
	README_NAMES,
	type Repo,
	rawBase,
	readmeUrl,
} from "./sources.js";

export const README_TTL_MS = 24 * 3600_000;
/** A project without a README is asked again after this. */
export const NONE_TTL_MS = 6 * 3600_000;
/** After a failure (offline) the next open asks again no sooner than this. */
const RETRY_MS = 60_000;
export const MAX_GALLERY = 12;
/** How many images are tried in all: the first ones may be badges or refused hosts. */
const MAX_CANDIDATES = 30;
const IMAGE_CONCURRENCY = 4;
/** One details page does not wait longer than this for the images. */
const IMAGES_DEADLINE_MS = 12_000;
/** The cache folder keeps at most this much; the apps opened longest ago go first. */
export const MAX_CACHE_BYTES = 200 * 1024 * 1024;
export const IMAGE_PATH = "/api/catalog/readme-image";

const ID = /^[0-9a-f]{16}$/;
export const isImageId = (id: string): boolean => ID.test(id);
const idOf = (url: string): string =>
	createHash("sha256").update(url).digest("hex").slice(0, 16);

interface Stored {
	/** `ok`: a README; `none`: the repository has none. */
	state: "ok" | "none";
	fetchedAt: number;
	markdown: string;
	truncated: boolean;
	images: { id: string; alt: string; ext: string }[];
	base: string | null;
}

export interface ReadmeDeps {
	/** The cache folder. */
	dir: string;
	clock: () => number;
	get?: GetDeps;
	/** The most the cache folder may hold (tests give a small one). */
	maxBytes?: number;
}

export interface ReadmeSource {
	key: CatalogKey;
	repo: Repo | null;
	documentation: string | null;
}

const EXT_TYPE: Record<string, string> = {
	png: "image/png",
	jpg: "image/jpeg",
	gif: "image/gif",
	webp: "image/webp",
};

export class ReadmeService {
	private readonly inflight = new Map<string, Promise<CatalogReadme>>();
	private readonly failedAt = new Map<string, number>();

	constructor(private readonly d: ReadmeDeps) {}

	private folder(key: string): string {
		return join(this.d.dir, key);
	}

	private async load(key: string): Promise<Stored | null> {
		try {
			const raw = JSON.parse(
				await readFile(join(this.folder(key), "readme.json"), "utf8"),
			) as Stored;
			return raw && typeof raw.fetchedAt === "number" ? raw : null;
		} catch {
			return null;
		}
	}

	private view(
		key: string,
		stored: Stored | null,
		o: { stale: boolean; state?: CatalogReadme["state"] },
	): CatalogReadme {
		if (!stored)
			return {
				state: o.state ?? "offline",
				markdown: "",
				images: [],
				base: null,
				fetchedAt: null,
				stale: false,
				truncated: false,
			};
		return {
			state: o.state ?? stored.state,
			markdown: stored.markdown,
			images: stored.images.map((i) => ({
				id: i.id,
				alt: i.alt,
				src: `${IMAGE_PATH}/${key}/${i.id}`,
			})),
			base: stored.base,
			fetchedAt: stored.fetchedAt,
			stale: o.stale,
			truncated: stored.truncated,
		};
	}

	/** What the details page shows. Never throws: whatever goes wrong becomes a state the page words. */
	async readme(source: ReadmeSource): Promise<CatalogReadme> {
		const { key, repo } = source;
		if (!repo)
			return this.view(key, null, { stale: false, state: "no-source" });
		const now = this.d.clock();
		const stored = await this.load(key);
		if (stored) {
			const ttl = stored.state === "ok" ? README_TTL_MS : NONE_TTL_MS;
			if (now - stored.fetchedAt < ttl) {
				this.touch(key);
				return this.view(key, stored, { stale: false });
			}
		}
		const last = this.failedAt.get(key);
		if (last !== undefined && now - last < RETRY_MS)
			return stored
				? this.view(key, stored, { stale: true })
				: this.view(key, null, { stale: false });
		const running = this.inflight.get(key);
		if (running) return running;
		const job = this.refresh(source, repo, stored).finally(() =>
			this.inflight.delete(key),
		);
		this.inflight.set(key, job);
		return job;
	}

	private async refresh(
		source: ReadmeSource,
		repo: Repo,
		stored: Stored | null,
	): Promise<CatalogReadme> {
		const { key } = source;
		const now = this.d.clock();
		try {
			const text = await this.fetchReadme(repo);
			const next: Stored =
				text === null
					? {
							state: "none",
							fetchedAt: now,
							markdown: "",
							truncated: false,
							images: [],
							base: null,
						}
					: await this.build(source, repo, text.markdown, text.truncated, now);
			await this.save(key, next);
			await this.prune(null, key).catch(() => {});
			this.failedAt.delete(key);
			return this.view(key, next, { stale: false });
		} catch {
			// offline or refused: what was kept stays on show, marked as old
			this.failedAt.set(key, now);
			return stored
				? this.view(key, stored, { stale: true })
				: this.view(key, null, { stale: false });
		}
	}

	/** The README text, or null when the repository has none. Throws when it could not be asked. */
	private async fetchReadme(
		repo: Repo,
	): Promise<{ markdown: string; truncated: boolean } | null> {
		let refused: unknown = null;
		for (const name of README_NAMES) {
			try {
				const got = await guardedGet(
					readmeUrl(repo, name),
					{
						allowHost: (host) => host === README_HOST,
						maxBytes: MAX_README_BYTES,
						truncate: true,
						allowType: (t) => TEXT_TYPES.has(t),
						accept: "text/plain, text/markdown",
					},
					this.d.get,
				);
				return {
					markdown: got.bytes.toString("utf8").replace(/�/g, ""),
					truncated: got.truncated,
				};
			} catch (error) {
				if (error instanceof FetchFailed && error.kind === "not-found")
					continue;
				refused = error;
				break;
			}
		}
		if (refused) throw refused;
		return null;
	}

	/** The stored form of a README: its readable text and the images that could be fetched and kept. */
	private async build(
		source: ReadmeSource,
		repo: Repo,
		markdown: string,
		truncated: boolean,
		now: number,
	): Promise<Stored> {
		const allowHost = imageHosts(source.documentation);
		const candidates = findImages(markdown, rawBase(repo))
			.filter((i) => {
				try {
					const url = new URL(i.url);
					return (
						url.protocol === "https:" && allowHost(url.hostname.toLowerCase())
					);
				} catch {
					return false;
				}
			})
			.slice(0, MAX_CANDIDATES);
		const folder = this.folder(source.key);
		await mkdir(folder, { recursive: true });
		const kept = await this.fetchImages(folder, candidates, allowHost);
		// what an earlier fetch left and this one does not name is dropped
		const names = new Set(kept.map((i) => `${i.id}.${i.ext}`));
		for (const file of await readdir(folder).catch(() => [] as string[]))
			if (file !== "readme.json" && !names.has(file))
				await rm(join(folder, file), { force: true });
		return {
			state: "ok",
			fetchedAt: now,
			markdown: readableMarkdown(markdown),
			truncated,
			images: kept,
			base: blobBase(repo),
		};
	}

	private async fetchImages(
		folder: string,
		candidates: { url: string; alt: string }[],
		allowHost: (host: string) => boolean,
	): Promise<{ id: string; alt: string; ext: string }[]> {
		const results: ({ id: string; alt: string; ext: string } | null)[] =
			candidates.map(() => null);
		const deadline = AbortSignal.timeout(IMAGES_DEADLINE_MS);
		let next = 0;
		const worker = async () => {
			while (!deadline.aborted) {
				const at = next;
				next += 1;
				const candidate = candidates[at];
				if (!candidate) return;
				if (results.filter((r) => r !== null).length >= MAX_GALLERY) return;
				try {
					const got = await guardedGet(
						new URL(candidate.url),
						{
							allowHost,
							maxBytes: MAX_IMAGE_BYTES,
							allowType: (t) => IMAGE_TYPES.has(t),
							accept: "image/png, image/jpeg, image/gif, image/webp",
						},
						this.d.get,
					);
					// the bytes decide what it is: a header that says png over something else is refused
					const kind = sniffImage(got.bytes);
					if (!kind || kind.type !== got.type) continue;
					const id = idOf(candidate.url);
					await writeFile(join(folder, `${id}.${kind.ext}.part`), got.bytes);
					await rename(
						join(folder, `${id}.${kind.ext}.part`),
						join(folder, `${id}.${kind.ext}`),
					);
					results[at] = { id, alt: candidate.alt, ext: kind.ext };
				} catch {
					// not an image neo takes (a badge, a refused host, too large, gone): it is left out of the gallery
				}
			}
		};
		await Promise.all(Array.from({ length: IMAGE_CONCURRENCY }, worker));
		return results.filter((r) => r !== null).slice(0, MAX_GALLERY);
	}

	/** Marks the app as opened now (its `readme.json` is the mark), for the order of eviction. */
	private touch(key: string): void {
		const at = new Date();
		void utimes(join(this.folder(key), "readme.json"), at, at).catch(() => {});
	}

	/**
	 * Keeps the cache small: the folders of apps that are not in `known` (the catalog as it is now; skipped when null) go, then
	 * the folders of the apps opened longest ago until the rest fits. `keep` (the app just fetched) is never the one to go.
	 */
	async prune(known: ReadonlySet<string> | null, keep?: string): Promise<void> {
		const limit = this.d.maxBytes ?? MAX_CACHE_BYTES;
		const folders: { key: string; bytes: number; at: number }[] = [];
		for (const key of await readdir(this.d.dir).catch(() => [] as string[])) {
			if (known && !known.has(key) && key !== keep) {
				await rm(join(this.d.dir, key), { recursive: true, force: true });
				continue;
			}
			let bytes = 0;
			for (const file of await readdir(join(this.d.dir, key)).catch(
				() => [] as string[],
			))
				bytes +=
					(await stat(join(this.d.dir, key, file)).catch(() => null))?.size ??
					0;
			const at =
				(await stat(join(this.d.dir, key, "readme.json")).catch(() => null))
					?.mtimeMs ?? 0;
			folders.push({ key, bytes, at });
		}
		let total = folders.reduce((n, f) => n + f.bytes, 0);
		for (const f of folders.sort((a, b) => a.at - b.at)) {
			if (total <= limit) break;
			if (f.key === keep) continue;
			await rm(join(this.d.dir, f.key), { recursive: true, force: true });
			total -= f.bytes;
		}
	}

	private async save(key: string, stored: Stored): Promise<void> {
		const folder = this.folder(key);
		await mkdir(folder, { recursive: true });
		await writeFile(join(folder, "readme.json.part"), JSON.stringify(stored));
		await rename(join(folder, "readme.json.part"), join(folder, "readme.json"));
	}

	/** A kept image for the route; null when there is none. The file name is built from checked parts only. */
	async image(
		key: CatalogKey,
		id: string,
	): Promise<{ bytes: Buffer; type: string } | null> {
		if (!ID.test(id)) return null;
		const stored = await this.load(key);
		const entry = stored?.images.find((i) => i.id === id);
		const type =
			entry && Object.hasOwn(EXT_TYPE, entry.ext)
				? EXT_TYPE[entry.ext]
				: undefined;
		if (!entry || !type) return null;
		try {
			return {
				bytes: await readFile(join(this.folder(key), `${id}.${entry.ext}`)),
				type,
			};
		} catch {
			return null;
		}
	}
}
