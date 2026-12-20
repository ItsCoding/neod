import { createHash } from "node:crypto";
import {
	type ComposeEntry,
	composeIndex,
	type SourceFiles,
} from "@neo/catalog";
import { sniffImage } from "./readme/fetch.js";
import { mockPng } from "./readme/mock.js";
// Catalog templates on this box: a shallow, sparse checkout in neo's state folder, read as data. The URL is fixed
// and no input reaches git's arguments. Only regular files are read, through no link, and only small ones.

import { constants } from "node:fs";
import {
	lstat,
	mkdir,
	open,
	readdir,
	realpath,
	rm,
	utimes,
	writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
	CATALOG_REPOSITORIES,
	type CatalogFormat,
	type CatalogSource,
	NeoError,
} from "@neo/shared";
import {
	type GitExec,
	gitEnv,
	isCommitId,
	localConfigArgs,
	runGit,
} from "../git/git.js";

export const COOLIFY_URL = CATALOG_REPOSITORIES.coolify.url;

const MAX_BYTES = 256 * 1024;
const MAX_FILES = 2000;
const ICON = /^svgs\/[A-Za-z0-9][A-Za-z0-9._-]{0,120}\.(svg|png)$/;
const TIMEOUT_MS = 10 * 60_000;

export interface Checkout {
	commit: string;
	templates: {
		file: string;
		text: string;
		input?: SourceFiles;
		icon?: string;
	}[];
	/** An icon of the source, by the manifest's path; null when there is none that neo serves. */
	icon(path: string): Promise<Buffer | null>;
}

export interface FetchDeps {
	/** `<neo state>/catalog/coolify`. */
	dir: string;
	exec: GitExec;
	signal?: AbortSignal;
	/** The mock host reads neo's test templates instead and never starts git. */
	mock?: boolean;
}

/** The content of a regular file of at most 256 KiB; null for anything else (a link, a folder, too large). */
async function readSmall(path: string): Promise<Buffer | null> {
	try {
		const handle = await open(
			path,
			constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
		);
		try {
			const stat = await handle.stat();
			if (!stat.isFile() || stat.size > MAX_BYTES) return null;
			return await handle.readFile();
		} finally {
			await handle.close();
		}
	} catch {
		return null;
	}
}

/** `root/rel`, or null when a part of `rel` is a link: a checkout must not point outside itself. */
async function inside(root: string, rel: string): Promise<string | null> {
	try {
		const path = join(root, rel);
		return (await realpath(path)) === join(await realpath(root), rel)
			? path
			: null;
	} catch {
		return null;
	}
}

async function templatesIn(folder: string | null) {
	if (!folder) return [];
	const entries = await readdir(folder, { withFileTypes: true });
	const out: Checkout["templates"] = [];
	for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
		if (!entry.isFile() || !/\.ya?ml$/.test(entry.name)) continue;
		const content = await readSmall(join(folder, entry.name));
		if (content) out.push({ file: entry.name, text: content.toString("utf8") });
		if (out.length >= MAX_FILES) break;
	}
	return out;
}

/** The test templates of `@neo/catalog`. */
const mockRoot = (): string =>
	fileURLToPath(
		new URL(
			"../test-fixtures",
			pathToFileURL(createRequire(import.meta.url).resolve("@neo/catalog")),
		),
	);

export const sources = {
	coolify: {
		...CATALOG_REPOSITORIES.coolify,
		patterns: [
			"/templates/compose/*.yaml",
			"/templates/compose/*.yml",
			"/public/svgs/*.png",
		],
	},
	runtipi: {
		...CATALOG_REPOSITORIES.runtipi,
		patterns: [
			"/apps/*/config.json",
			"/apps/*/docker-compose.*",
			"/apps/*/data/**",
			"/apps/*/metadata/logo.jpg",
		],
	},
	casaos: {
		...CATALOG_REPOSITORIES.casaos,
		patterns: ["/Apps/*/docker-compose.yml", "/Apps/*/icon.png"],
	},
	umbrel: {
		...CATALOG_REPOSITORIES.umbrel,
		patterns: [
			"/*/umbrel-app.yml",
			"/*/docker-compose.yml",
			"/*/exports.sh",
			"/*/hooks",
			"/*/hooks/**",
		],
	},
	linuxserver: {
		...CATALOG_REPOSITORIES.linuxserver,
		patterns: ["/Apps/*/docker-compose.yml", "/Apps/*/icon.png"],
	},
	geiserx: {
		...CATALOG_REPOSITORIES.geiserx,
		patterns: [
			"/apps/*/config.json",
			"/apps/*/docker-compose.*",
			"/apps/*/data/**",
			"/apps/*/metadata/logo.jpg",
		],
	},
	dokploy: {
		...CATALOG_REPOSITORIES.dokploy,
		patterns: [
			"/blueprints/*/docker-compose.yml",
			"/blueprints/*/template.toml",
			"/blueprints/*/meta.json",
			"/blueprints/*/*.png",
		],
	},
	caprover: {
		...CATALOG_REPOSITORIES.caprover,
		patterns: ["/public/v5/apps/*.yml", "/public/v5/logos/*.png"],
	},
	haxxnet: {
		...CATALOG_REPOSITORIES.haxxnet,
		patterns: [
			"/examples/*/docker-compose.yml",
			"/examples/*/docker-compose.yaml",
			"/examples/*/compose.yml",
			"/examples/*/README.md",
			"/README.md",
		],
	},
} satisfies Record<CatalogSource, { patterns: string[] }>;
export type ActiveSource = CatalogSource;
export const activeSources = Object.keys(sources) as ActiveSource[];
const cache = (dir: string) => dir + "-icons";
/** The icons one source may put into the cache in one refresh (the prune after all sources keeps 32 MiB in all). */
export const ICON_BYTES_PER_SOURCE = 16 * 1024 * 1024;
export function checkoutIcons(
	o: Pick<FetchDeps, "dir" | "mock">,
): Checkout["icon"] {
	return async (path) => {
		if (o.mock && path === "svgs/demo-gallery.svg")
			return mockPng(32, 32, [120, 80, 40]);
		if (!/^[a-f0-9]{64}$/.test(path)) return null;
		const file = join(cache(o.dir), path);
		const bytes = await readSmall(file);
		if (bytes) await utimes(file, new Date(), new Date()).catch(() => {});
		return bytes;
	};
}
export async function pruneIcons(dir: string, known: Set<string>) {
	const folder = cache(dir);
	const entries = await readdir(folder, { withFileTypes: true }).catch(
		() => [],
	);
	const files = [];
	for (const e of entries)
		if (e.isFile()) {
			const file = join(folder, e.name);
			const stat = await lstat(file);
			files.push({ file, key: e.name, size: stat.size, time: stat.mtimeMs });
		}
	let size = 0;
	for (const f of files.sort((a, b) => b.time - a.time)) {
		if (known.has(f.key)) size += f.size;
		if (!known.has(f.key) || size > 32 * 1024 * 1024)
			await rm(f.file, { force: true });
	}
}
async function seedsIn(root: string, input: SourceFiles) {
	const files: NonNullable<SourceFiles["seeds"]> = [];
	let bytes = 0;
	async function walk(rel: string, depth: number) {
		const path = join(root, rel);
		const stat = await lstat(path).catch((e: NodeJS.ErrnoException) => {
			if (e.code !== "ENOENT") throw e;
			return null;
		});
		if (!stat) return;
		if (depth > 10 || files.length >= 128 || bytes > 1048576) {
			input.incomplete = true;
			return;
		}
		if (stat.isDirectory()) {
			for (const entry of (await readdir(path)).sort())
				await walk(rel + "/" + entry, depth + 1);
		} else {
			const data = stat.isFile() ? await readSmall(path) : null;
			if (data) bytes += data.length;
			if (!data || bytes > 1048576) input.incomplete = true;
			else files.push({ path: rel, base64: data.toString("base64") });
		}
	}
	await walk("data", 0);
	input.seeds = files;
}
/** The logo of a CapRover app: `public/v5/logos/<id>.png`, beside the apps folder (the icon route serves no SVG). */
const capRoverLogo = (t: Checkout["templates"][number]) =>
	`public/v5/logos/${t.file.replace(/\.yml$/, "")}.png`;
/** The logo `meta.json` names, if it is a `.png` file of the template's own folder (the icon route serves no SVG). */
function dokployLogo(
	catalogPath: string,
	t: Checkout["templates"][number],
): string | undefined {
	try {
		const logo = (JSON.parse(t.input?.meta ?? "") as { logo?: unknown }).logo;
		return typeof logo === "string" &&
			/^[A-Za-z0-9][A-Za-z0-9._-]{0,80}\.png$/.test(logo)
			? `${catalogPath}/${t.file}/${logo}`
			: undefined;
	} catch {
		return undefined;
	}
}
/** The index of a plain Compose repository: its top-level README, read once. No README, no entries. */
async function readComposeIndex(
	root: string,
	catalogPath: string,
): Promise<Map<string, ComposeEntry>> {
	const text = await readCheckoutFile(root, "README.md");
	return text ? composeIndex(text.toString("utf8"), catalogPath) : new Map();
}

/** A plain Compose repository: one folder per app, read as its compose file and its README (the app has no logo); an index entry goes in as the app's meta. */
async function composeFolders(
	folder: string,
	signal: AbortSignal | undefined,
	index: ReadonlyMap<string, ComposeEntry>,
): Promise<Checkout["templates"]> {
	const templates: Checkout["templates"] = [];
	let bytes = 0;
	for (const entry of (await readdir(folder, { withFileTypes: true })).sort(
		(a, b) => a.name.localeCompare(b.name),
	)) {
		signal?.throwIfAborted();
		if (
			!entry.isDirectory() ||
			!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,80}$/.test(entry.name)
		)
			continue;
		const dir = join(folder, entry.name);
		const compose =
			(await readSmall(join(dir, "docker-compose.yml"))) ??
			(await readSmall(join(dir, "docker-compose.yaml"))) ??
			(await readSmall(join(dir, "compose.yml")));
		if (!compose) continue;
		const readme = await readSmall(join(dir, "README.md"));
		const input: SourceFiles = {
			id: entry.name,
			config: readme?.toString("utf8") ?? "",
			compose: compose.toString("utf8"),
		};
		const listed = index.get(entry.name);
		if (listed) input.meta = JSON.stringify(listed);
		bytes += Buffer.byteLength(JSON.stringify(input));
		if (bytes > 48 * 1024 * 1024 || templates.length >= MAX_FILES)
			throw new NeoError("UNAVAILABLE", "Catalog exceeds the size limit");
		templates.push({ file: entry.name, text: "", input });
	}
	return templates;
}
/** CapRover's one-click apps: one YAML file per app (`<id>.yml`), read whole as the app's compose and settings. */
async function capRoverFiles(
	folder: string,
	signal?: AbortSignal,
): Promise<Checkout["templates"]> {
	const templates: Checkout["templates"] = [];
	let bytes = 0;
	for (const entry of (await readdir(folder, { withFileTypes: true })).sort(
		(a, b) => a.name.localeCompare(b.name),
	)) {
		signal?.throwIfAborted();
		if (
			!entry.isFile() ||
			!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,80}\.yml$/.test(entry.name)
		)
			continue;
		const text = await readSmall(join(folder, entry.name));
		if (!text) continue;
		const input: SourceFiles = {
			id: entry.name.slice(0, -".yml".length),
			config: "",
			compose: text.toString("utf8"),
		};
		bytes += Buffer.byteLength(JSON.stringify(input));
		if (bytes > 48 * 1024 * 1024 || templates.length >= MAX_FILES)
			throw new NeoError("UNAVAILABLE", "Catalog exceeds the size limit");
		templates.push({ file: entry.name, text: "", input });
	}
	return templates;
}
export function readSource(
	root: string,
	source: ActiveSource,
	signal?: AbortSignal,
): Promise<Checkout["templates"]> {
	const spec = sources[source];
	return readFormat(root, spec.format, spec.catalogPath, signal);
}

/** The templates of one format under `catalogPath` of a checkout, read as data. Any repository can be read this way. */
export async function readFormat(
	root: string,
	format: CatalogFormat,
	catalogPath: string,
	signal?: AbortSignal,
): Promise<Checkout["templates"]> {
	if (!(await lstat(root)).isDirectory()) return [];
	const folder = await inside(root, catalogPath);
	if (!folder) return [];
	if (format === "coolify") return templatesIn(folder);
	if (format === "caprover") return capRoverFiles(folder, signal);
	if (format === "compose")
		return composeFolders(
			folder,
			signal,
			await readComposeIndex(root, catalogPath),
		);
	const templates: Checkout["templates"] = [];
	let bytes = 0;
	for (const entry of (await readdir(folder, { withFileTypes: true })).sort(
		(a, b) => a.name.localeCompare(b.name),
	)) {
		signal?.throwIfAborted();
		if (
			!entry.isDirectory() ||
			!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,80}$/.test(entry.name)
		)
			continue;
		const dir = join(folder, entry.name);
		const read = async (name: string) =>
			(await readSmall(join(dir, name)))?.toString("utf8");
		const json =
			format === "runtipi" ? await read("docker-compose.json") : undefined;
		const compose =
			json ??
			(await read("docker-compose.yml")) ??
			(await read("docker-compose.yaml"));
		const config =
			format === "umbrel"
				? await read("umbrel-app.yml")
				: format === "runtipi"
					? await read("config.json")
					: format === "dokploy"
						? await read("template.toml")
						: undefined;
		const input: SourceFiles = {
			id: entry.name,
			config: config ?? "",
			compose: compose ?? "",
			yamlOnly: json === undefined,
		};
		if (format === "umbrel") {
			if (!compose && !config) continue;
			const present = async (name: string) =>
				lstat(join(dir, name)).then(
					() => true,
					(e: NodeJS.ErrnoException) => e.code !== "ENOENT",
				);
			input.scripts = (await present("exports.sh")) || (await present("hooks"));
		}
		if (format === "dokploy") {
			const meta = await read("meta.json");
			if (!compose && !config && !meta) continue;
			if (meta !== undefined) input.meta = meta;
		}
		if (json) await seedsIn(dir, input);
		bytes += Buffer.byteLength(JSON.stringify(input));
		if (bytes > 48 * 1024 * 1024 || templates.length >= MAX_FILES)
			throw new NeoError("UNAVAILABLE", "Catalog exceeds the size limit");
		templates.push({ file: entry.name, text: "", input });
	}
	return templates;
}
async function checkSize(root: string) {
	let bytes = 0,
		count = 0;
	async function walk(path: string, depth: number) {
		for (const e of await readdir(path, { withFileTypes: true })) {
			const file = join(path, e.name);
			count++;
			bytes += (await lstat(file)).size;
			if (count > 30000 || depth > 32 || bytes > 128 * 1024 * 1024)
				throw new NeoError("UNAVAILABLE", "Catalog checkout too large");
			if (e.isDirectory()) await walk(file, depth + 1);
		}
	}
	await walk(root, 0);
}
/** The environment of every catalog git call: neo's fixed one, without a home folder, over https only. */
const hardenedEnv = (): Record<string, string> => ({
	...gitEnv(),
	HOME: "",
	GIT_ALLOW_PROTOCOL: "https",
});

/**
 * The hardened checkout of one branch or tag: a shallow, blobless clone with no tags, no submodules and no hooks, then
 * only `patterns` checked out. `root` must not exist and `hooks` must be an empty folder. Returns the commit id.
 */
export async function sparseCheckout(o: {
	url: string;
	branch: string;
	patterns: string[];
	root: string;
	hooks: string;
	exec: GitExec;
	signal: AbortSignal;
}): Promise<string> {
	// the checkout is measured every half second while git writes it: a repository that fills the disk is stopped, not waited for
	const limit = new AbortController();
	const signal = AbortSignal.any([limit.signal, o.signal]);
	let checking = false;
	const timer = setInterval(async () => {
		if (checking) return;
		checking = true;
		try {
			await checkSize(o.root);
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code !== "ENOENT") limit.abort();
		} finally {
			checking = false;
		}
	}, 500);
	async function git(tree: boolean, args: string[]) {
		signal.throwIfAborted();
		const env = {
			...hardenedEnv(),
			...(tree ? { GIT_DIR: join(o.root, ".git"), GIT_WORK_TREE: o.root } : {}),
		};
		const options = localConfigArgs().map((v) =>
			v.startsWith("core.hooksPath=") ? "core.hooksPath=" + o.hooks : v,
		);
		const result = await runGit(o.exec, [...options, ...args], {
			env,
			timeoutMs: TIMEOUT_MS,
			signal,
			...(tree ? { cwd: o.root } : {}),
		});
		await checkSize(o.root);
		return result.stdout.trim();
	}
	try {
		await git(false, [
			"clone",
			"--depth",
			"1",
			"--filter=blob:none",
			"--no-checkout",
			"--no-tags",
			"--no-recurse-submodules",
			"--branch",
			o.branch,
			"--",
			o.url,
			o.root,
		]);
		await git(true, ["sparse-checkout", "set", "--no-cone", ...o.patterns]);
		await git(true, ["checkout"]);
		const commit = await git(true, ["rev-parse", "HEAD"]);
		if (!isCommitId(commit))
			throw new NeoError("UNAVAILABLE", "Missing source revision");
		return commit;
	} catch (e) {
		// the caller's own stop or timeout is theirs to report; the size limit is ours
		if (limit.signal.aborted && !o.signal.aborted)
			throw new NeoError("UNAVAILABLE", "Checkout exceeded disk limit");
		throw e;
	} finally {
		clearInterval(timer);
	}
}

/** The default branch of an https repository (`ls-remote --symref`, under the same environment as a checkout). */
export async function defaultBranch(
	url: string,
	exec: GitExec,
	signal: AbortSignal,
): Promise<string> {
	const result = await runGit(
		exec,
		[...localConfigArgs(), "ls-remote", "--symref", "--", url, "HEAD"],
		{ env: hardenedEnv(), timeoutMs: TIMEOUT_MS, signal },
	);
	const name = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(result.stdout)?.[1];
	if (!name || !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(name))
		throw new NeoError("UNAVAILABLE", "The default branch is not readable");
	return name;
}

/** A regular file of at most 256 KiB under `root/rel`, read through no link; null for anything else. */
export async function readCheckoutFile(
	root: string,
	rel: string,
): Promise<Buffer | null> {
	const path = await inside(root, rel);
	return path ? readSmall(path) : null;
}

export async function fetchSource(
	source: ActiveSource,
	deps: FetchDeps,
): Promise<Checkout> {
	const icon = checkoutIcons(deps);
	if (deps.mock ?? process.env.NEO_HOST === "mock")
		return {
			commit: "0".repeat(40),
			templates:
				source === "coolify"
					? await templatesIn(join(mockRoot(), "coolify"))
					: await readSource(join(mockRoot(), source), source),
			icon,
		};
	const spec = sources[source];
	const root = deps.dir + "-" + source + ".new";
	const hooks = root + "-empty-hooks";
	await mkdir(dirname(root), { recursive: true, mode: 0o700 });
	await rm(root, { recursive: true, force: true });
	await rm(hooks, { recursive: true, force: true });
	await mkdir(hooks, { mode: 0o700 });
	const signal = AbortSignal.any([
		AbortSignal.timeout(TIMEOUT_MS),
		...(deps.signal ? [deps.signal] : []),
	]);
	try {
		const commit = await sparseCheckout({
			url: spec.url,
			branch: spec.branch,
			patterns: spec.patterns,
			root,
			hooks,
			exec: deps.exec,
			signal,
		});
		const templates = await readSource(root, source, signal);
		await mkdir(cache(deps.dir), { recursive: true, mode: 0o700 });
		// the icons of one source stay below a budget, so that a hostile source cannot fill the cache before the prune
		let iconBytes = 0;
		for (const t of templates) {
			signal.throwIfAborted();
			const logo =
				spec.format === "casaos"
					? spec.catalogPath + "/" + t.file + "/icon.png"
					: spec.format === "runtipi"
						? spec.catalogPath + "/" + t.file + "/metadata/logo.jpg"
						: spec.format === "dokploy"
							? dokployLogo(spec.catalogPath, t)
							: spec.format === "caprover"
								? capRoverLogo(t)
								: t.text
										.split("\n")
										.find((l) => l.startsWith("# logo:"))
										?.slice(7)
										.trim();
			if (!logo || (spec.format === "coolify" && !ICON.test(logo))) continue;
			const path = await inside(
				root,
				spec.format === "coolify" ? "public/" + logo : logo,
			);
			const data = path ? await readSmall(path) : null;
			if (!data || !sniffImage(data)) continue;
			const hash = createHash("sha256").update(data).digest("hex");
			const file = join(cache(deps.dir), hash);
			// only bytes this refresh adds count: a logo the cache already holds costs nothing, so the same apps keep their icon
			const cached = await lstat(file).then(
				() => true,
				() => false,
			);
			if (!cached) {
				if (iconBytes + data.length > ICON_BYTES_PER_SOURCE) continue;
				iconBytes += data.length;
				await writeFile(file, data, { flag: "wx", mode: 0o600 }).catch(
					(e: NodeJS.ErrnoException) => {
						if (e.code !== "EEXIST") throw e;
					},
				);
			}
			t.icon = hash;
		}
		return { commit, templates, icon };
	} catch (e) {
		deps.signal?.throwIfAborted();
		throw new NeoError(
			"UNAVAILABLE",
			signal.aborted
				? "Catalog fetch timed out"
				: e instanceof NeoError
					? e.message
					: "Catalog checkout could not be read",
		);
	} finally {
		await rm(root, { recursive: true, force: true });
		await rm(hooks, { recursive: true, force: true });
	}
}
export const fetchCoolify = (deps: FetchDeps) => fetchSource("coolify", deps);
