import { dirname, isAbsolute, resolve } from "node:path";
import type { ComposeModel } from "@neo/host";
import { isInside } from "./layout.js";
import {
	BIND_ROOTS,
	buildRefs,
	isLocalContext,
	realPath,
	refusedEither,
} from "./risk.js";

// What the `build` sections of a model name on this host, for the limit on what Compose may open (packages/host's
// docker/wall.ts). The section is read by the same code that asks the owner to approve it (risk.ts). Paths inside the stack's
// folder need no rule of their own (the folder is given); the wall takes care of that.

export interface BuildReads {
	/** Folders and files the build reads. */
	read: string[];
	/** Folders a local build cache is written to. */
	write: string[];
	/** Of `write`, those outside the stack's folder: made before the build when they are not there. */
	make: string[];
	/** The folder of a Dockerfile: the builder lists it to find the file and its ignore file. */
	list: string[];
	/** Paths neod does not let a build open (its own and the system's): never given. */
	refused: string[];
}

type Obj = Record<string, unknown>;
const isObj = (value: unknown): value is Obj =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** The top-level secret files a service's `build.secrets` names. */
function secretFiles(model: ComposeModel, service: Obj): string[] {
	const build = isObj(service.build) ? service.build : {};
	const names = Array.isArray(build.secrets) ? build.secrets : [];
	return names.flatMap((entry) => {
		const name = isObj(entry) ? entry.source : entry;
		if (typeof name !== "string") return [];
		const secret = model.secrets?.[name];
		return isObj(secret) && typeof secret.file === "string"
			? [secret.file]
			: [];
	});
}

export function buildReads(
	model: ComposeModel,
	/** `root`: the stack's folder. `base`: where its relative paths start. */
	dirs: { root: string; base: string },
): BuildReads {
	const out: BuildReads = {
		read: [],
		write: [],
		make: [],
		list: [],
		refused: [],
	};
	const add = (list: string[], path: string) => {
		if (!list.includes(path)) list.push(path);
	};
	/** The absolute path, or null when neod refuses it. */
	const allowed = (raw: string): string | null => {
		if (refusedEither(raw, dirs.base) === null) return resolve(dirs.base, raw);
		add(out.refused, resolve(dirs.base, raw));
		return null;
	};
	for (const [name, value] of Object.entries(model.services)) {
		const service = isObj(value) ? value : {};
		if (service.build === undefined || service.build === null) continue;
		for (const ref of buildRefs(name, service, dirs.base)) {
			const path = allowed(ref.raw);
			if (path === null) continue;
			if (ref.writes) {
				add(out.write, path);
				if (!isInside(dirs.root, path)) add(out.make, path);
				continue;
			}
			add(out.read, path);
			if (ref.verb === "reads the Dockerfile") {
				add(out.read, `${path}.dockerignore`);
				add(out.list, dirname(path));
			}
			// an OCI layout may be named with a tag or a digest after it
			const bare = path.replace(/(?::[^/:@]+|@[^/@]+)$/, "");
			if (ref.verb === "builds with" && bare !== path && allowed(bare))
				add(out.read, bare);
		}
		for (const file of secretFiles(model, service)) {
			const path = allowed(file);
			if (path !== null) add(out.read, path);
		}
	}
	return out;
}

/** A build input written in the stack's folder that a link leads elsewhere: where it is written, and where it leads. */
export interface PinnedLink {
	written: string;
	target: string;
}

/**
 * The model with such a link followed once, at the deploy: a build input that is written in the stack's folder and is a link
 * (or lies below one) to a place below `/srv`, `/mnt` or `/media` that is not a stack's folder is a place a build may name
 * without a question. The model that runs names that place itself, so the limit opens what was judged here, and a link that
 * is changed afterwards leads nowhere. Every other link stays as written, and the limit judges where it leads.
 */
export function pinBuildLinks(
	model: ComposeModel,
	/** `root`: the stack's folder. `base`: where its relative paths start. */
	dirs: { root: string; base: string },
	o: { stacksRoot: string; roots?: readonly string[] },
): { model: ComposeModel; pinned: PinnedLink[] } {
	const root = realPath(dirs.root);
	const stacks = realPath(o.stacksRoot);
	const tops = (o.roots ?? BIND_ROOTS).map((top) => realPath(top));
	const pinned: PinnedLink[] = [];
	/** Where a path written like this has to be named instead; null when it stays as it is. */
	const target = (written: string): string | null => {
		if (!isInside(dirs.root, written) || refusedEither(written, "/") !== null)
			return null;
		const real = realPath(written);
		if (isInside(root, real) || isInside(stacks, real)) return null;
		// below one of the folders, never one of them as a whole
		return tops.some((top) => real !== top && isInside(top, real))
			? real
			: null;
	};
	const pin = (written: string, to: string): string => {
		if (!pinned.some((link) => link.written === written))
			pinned.push({ written, target: to });
		return to;
	};
	const move = (raw: string): string => {
		const written = resolve(dirs.base, raw);
		const to = target(written);
		return to === null ? raw : pin(written, to);
	};
	const context = (value: string): string => {
		// an OCI layout may be named with a tag or a digest after it
		const layout = /^(oci-layout:(?:\/\/)?)(.+?)((?::[^/:@]+|@[^/@]+)?)$/i.exec(
			value,
		);
		if (layout) {
			const [, scheme = "", path = "", tag = ""] = layout;
			const moved = move(path);
			return moved === path ? value : `${scheme}${moved}${tag}`;
		}
		return isLocalContext(value) ? move(value) : value;
	};
	/** `name=value`, as a list entry of `additional_contexts` or `ssh` is written. */
	const after = (entry: unknown, change: (value: string) => string) => {
		if (typeof entry !== "string" || !entry.includes("=")) return entry;
		const at = entry.indexOf("=") + 1;
		return `${entry.slice(0, at)}${change(entry.slice(at))}`;
	};
	const each = (value: unknown, change: (value: string) => string): unknown => {
		if (Array.isArray(value)) return value.map((e) => after(e, change));
		if (!isObj(value)) return value;
		return Object.fromEntries(
			Object.entries(value).map(([key, path]) => [
				key,
				typeof path === "string" && path !== "" ? change(path) : path,
			]),
		);
	};
	const cache = (entry: unknown) =>
		typeof entry === "string"
			? entry.replace(
					/((?:src|dest)=)([./][^,]*)/g,
					(_, key: string, path: string) => `${key}${move(path)}`,
				)
			: entry;
	const secrets: Record<string, unknown> = { ...model.secrets };
	const services = Object.fromEntries(
		Object.entries(model.services).map(([name, value]) => {
			const service = isObj(value) ? value : {};
			if (service.build === undefined || service.build === null)
				return [name, value];
			const before = pinned.length;
			const spec: Obj = isObj(service.build)
				? { ...service.build }
				: { context: service.build };
			const written =
				typeof spec.context === "string" ? spec.context : ("." as string);
			if (isLocalContext(written)) {
				if (typeof spec.context === "string") spec.context = move(written);
				if (typeof spec.dockerfile === "string") {
					const at = resolve(dirs.base, written, spec.dockerfile);
					const to = target(at);
					// (below a context that was followed it is found by its name; only a link of its own is followed)
					const found = resolve(
						dirs.base,
						typeof spec.context === "string" ? spec.context : written,
						spec.dockerfile,
					);
					if (to !== null && to !== found) spec.dockerfile = pin(at, to);
				}
			}
			if (spec.additional_contexts !== undefined)
				spec.additional_contexts = each(spec.additional_contexts, context);
			if (spec.ssh !== undefined) spec.ssh = each(spec.ssh, move);
			for (const key of ["cache_from", "cache_to"] as const)
				if (Array.isArray(spec[key]))
					spec[key] = (spec[key] as unknown[]).map(cache);
			for (const entry of Array.isArray(spec.secrets) ? spec.secrets : []) {
				const source = isObj(entry) ? entry.source : entry;
				const secret = typeof source === "string" ? secrets[source] : undefined;
				if (
					typeof source !== "string" ||
					!isObj(secret) ||
					typeof secret.file !== "string"
				)
					continue;
				const file = move(secret.file);
				if (file !== secret.file) secrets[source] = { ...secret, file };
			}
			// a secret's file may be shared: followed for an earlier service, it needs nothing more here
			return [
				name,
				pinned.length === before ? value : { ...service, build: spec },
			];
		}),
	);
	if (pinned.length === 0) return { model, pinned };
	return {
		model: {
			...model,
			services,
			...(model.secrets ? { secrets } : {}),
		} as ComposeModel,
		pinned,
	};
}

/**
 * Compose names every local path of a model in full, except a local build cache written as a relative one: the builder
 * reads that from where it was started, which is neod's own folder. Named in full here, it lands in the stack's folder, as
 * the compose file means it and as `buildReads` gives it.
 */
export function anchorCaches(
	model: ComposeModel,
	dirs: { root: string; base: string },
): ComposeModel {
	let changed = false;
	const anchor = (entry: unknown) => {
		if (typeof entry !== "string" || !/(^|,)type=local(,|$)/.test(entry))
			return entry;
		const named = entry.replace(
			/((?:^|,)(?:src|dest)=)([^,]+)/g,
			(all, key: string, path: string) => {
				const full = resolve(dirs.base, path);
				// a path that starts with `.` was judged by neod's own check; a bare one only counts inside the folder
				return isAbsolute(path) ||
					(!path.startsWith(".") && !isInside(dirs.root, full))
					? all
					: `${key}${full}`;
			},
		);
		changed ||= named !== entry;
		return named;
	};
	const services = Object.fromEntries(
		Object.entries(model.services).map(([name, value]) => {
			const build = isObj(value) ? value.build : undefined;
			if (!isObj(value) || !isObj(build)) return [name, value];
			const spec: Obj = { ...build };
			for (const key of ["cache_from", "cache_to"] as const)
				if (Array.isArray(spec[key]))
					spec[key] = (spec[key] as unknown[]).map(anchor);
			return [name, { ...value, build: spec }];
		}),
	);
	return changed ? ({ ...model, services } as ComposeModel) : model;
}
