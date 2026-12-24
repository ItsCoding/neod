import { dirname, resolve } from "node:path";
import type { ComposeModel } from "@neo/host";
import { isInside } from "./layout.js";
import { buildRefs, refusedEither } from "./risk.js";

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
