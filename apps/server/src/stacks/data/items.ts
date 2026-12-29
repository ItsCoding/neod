import { lstatSync } from "node:fs";
import { isAbsolute, normalize, relative } from "node:path";
import type { ComposeModel } from "@neo/host";
import {
	MOUNT_ROOT,
	type StackDataFixed,
	type StackDataId,
	type StackDataKind,
	stackDataId,
	VolumeName,
} from "@neo/shared";
import { isInside } from "../layout.js";
import type { NeoMount } from "../override.js";
import { realPath } from "../risk.js";

// What of an app counts as its data (docs/storage-order.md): the named volumes Docker keeps itself, and the folders inside the stack's
// own folder that a container has. Everything else stays where it is and is named with the reason. The answer comes from the model
// Compose resolved, never from a request.

type Obj = Record<string, unknown>;
const isObj = (value: unknown): value is Obj =>
	typeof value === "object" && value !== null && !Array.isArray(value);

export interface DataUse {
	service: string;
	target: string;
	readOnly: boolean;
}

/** A piece of data neod can move. */
export interface DataPiece {
	id: StackDataId;
	kind: StackDataKind;
	/** The volume's name in the compose file, or the folder's path inside the stack's folder. */
	key: string;
	uses: DataUse[];
	/** Where the compose file has it: the volume by Docker's name, or the folder by its whole path. */
	volume: string | null;
	source: string | null;
}

export interface DataOf {
	pieces: DataPiece[];
	fixed: StackDataFixed[];
	/** Every folder and file of the host a container gets, by its whole path. */
	binds: string[];
	/** The files and folders the compose file itself reads. */
	reads: string[];
	/** Every volume it names, by Docker's name; `key` is the name in the file. */
	volumes: { key: string; volume: string }[];
}

/** `closed`: neod may not look there, which says nothing about what is in it. */
export type FolderLook = "folder" | "file" | "link" | "missing" | "closed";

export interface DataSource {
	/** The stack's own folder, when it is neod's to keep; null: the owner keeps it (a folder of theirs, or a git checkout). */
	projectDir: string | null;
	/** Where the compose file lies; also the owner's folder. */
	baseDir: string;
	git: boolean;
	/** The folders and volumes added in the panel. */
	mounts: readonly NeoMount[];
	/** What neod has put elsewhere: how the folder it came from looks now does not matter. */
	placed?: ReadonlySet<StackDataId>;
	look?: (path: string) => FolderLook;
}

/** Views of the host that containers get and that nobody calls data. */
const HOST_VIEWS = ["/etc", "/proc", "/sys", "/dev", "/run", "/var/run"];

export function lookAtFolder(path: string): FolderLook {
	if (realPath(path) !== path) return "link";
	try {
		return lstatSync(path).isDirectory() ? "folder" : "file";
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT"
			? "missing"
			: "closed";
	}
}

/** Nothing is in the folder, or there is none. One that cannot be read counts as having something in it. */
export function folderIsEmpty(
	path: string,
	read: (path: string) => string[],
): boolean {
	try {
		return read(path).length === 0;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT";
	}
}

/** The name of a piece on screen. */
export const pieceName = (piece: { kind: StackDataKind; key: string }) =>
	piece.kind === "folder" ? `./${piece.key}` : piece.key;

export const WHY = {
	external:
		"It is not only this app's: the compose file takes a volume that is made elsewhere, and other apps may use it too.",
	driver: "Another program keeps this volume, not Docker itself.",
	options:
		"The compose file says itself where this volume lies (a share, for example).",
	share: "It lies on a NAS share.",
	unnamed:
		"It has no name in the compose file, so Docker makes a new one when the app is made anew.",
	twice: "The compose file has two names for this one volume.",
	name: "neod cannot work with this name.",
	whole: "It is the app's own folder, with its compose file and settings.",
	file: "It is a single file, not a folder.",
	link: "It is a link, or lies behind one.",
	closed:
		"neod may not look into the folder it lies in, so it cannot tell what is there.",
	mountOptions: "The compose file mounts it with options of its own.",
	nested: "Another folder of this app lies inside it, or it lies inside one.",
	read: "The compose file itself reads files from it.",
	git: "It comes from the git repository, which updates it there.",
	yours: "You keep this folder yourself.",
} as const;

/** Every absolute path the model names outside of the services' mounts: build folders, env files, configs, secrets. */
function pathsRead(model: ComposeModel): string[] {
	const found: string[] = [];
	const walk = (value: unknown, depth: number): void => {
		if (depth > 12) return;
		if (typeof value === "string") {
			if (value.startsWith("/")) found.push(normalize(value));
		} else if (Array.isArray(value)) for (const v of value) walk(v, depth + 1);
		else if (isObj(value))
			for (const v of Object.values(value)) walk(v, depth + 1);
	};
	for (const service of Object.values(model.services))
		if (isObj(service))
			for (const key of [
				"build",
				"env_file",
				"label_file",
				"extends",
				"develop",
			])
				walk(service[key], 0);
	walk(model.configs, 0);
	walk(model.secrets, 0);
	return found;
}

export function dataOf(model: ComposeModel, from: DataSource): DataOf {
	const look = from.look ?? lookAtFolder;
	const fixed = new Map<string, StackDataFixed>();
	const stay = (kind: StackDataKind, name: string, reason: string): void => {
		if (!fixed.has(`${kind}:${name}`))
			fixed.set(`${kind}:${name}`, { kind, name: name.slice(0, 300), reason });
	};
	const volumes = new Map<string, DataUse[]>();
	const folders = new Map<string, { uses: DataUse[]; plain: boolean }>();
	const outside = (source: string): void => {
		if (HOST_VIEWS.some((at) => source === at || isInside(at, source))) return;
		stay(
			"folder",
			source,
			isInside(MOUNT_ROOT, source) ? WHY.share : from.git ? WHY.git : WHY.yours,
		);
	};
	for (const [service, raw] of Object.entries(model.services)) {
		const mounts = isObj(raw) && Array.isArray(raw.volumes) ? raw.volumes : [];
		for (const v of mounts) {
			if (!isObj(v) || typeof v.target !== "string") continue;
			const use = { service, target: v.target, readOnly: v.read_only === true };
			if (v.type === "volume") {
				if (typeof v.source !== "string" || v.source === "")
					stay("volume", `${service}: ${v.target}`, WHY.unnamed);
				else volumes.set(v.source, [...(volumes.get(v.source) ?? []), use]);
			} else if (v.type === "bind" && typeof v.source === "string") {
				const source = normalize(v.source).replace(/(.)\/+$/, "$1");
				const at = folders.get(source) ?? { uses: [], plain: true };
				at.uses.push(use);
				const options = isObj(v.bind) ? Object.keys(v.bind) : [];
				if (options.some((o) => o !== "create_host_path")) at.plain = false;
				folders.set(source, at);
			}
		}
	}
	const added: string[] = [];
	for (const m of from.mounts) {
		const use = { service: m.service, target: m.target, readOnly: m.readOnly };
		if (m.kind === "volume")
			volumes.set(m.source, [...(volumes.get(m.source) ?? []), use]);
		else if (m.kind === "nfs-volume") stay("volume", m.source, WHY.share);
		else {
			added.push(normalize(m.source));
			outside(m.source);
		}
	}

	const pieces: DataPiece[] = [];
	const declared = isObj(model.volumes) ? model.volumes : {};
	const project = model.name ?? "";
	const nameOf = (key: string): string => {
		const def = declared[key];
		return isObj(def) && typeof def.name === "string"
			? def.name
			: `${project}_${key}`;
	};
	for (const [key, uses] of volumes) {
		const def = isObj(declared[key]) ? (declared[key] as Obj) : {};
		const volume = nameOf(key);
		const options = isObj(def.driver_opts) ? Object.keys(def.driver_opts) : [];
		const reason = def.external
			? WHY.external
			: typeof def.driver === "string" && !["", "local"].includes(def.driver)
				? WHY.driver
				: options.length > 0
					? WHY.options
					: !VolumeName.safeParse(volume).success
						? WHY.name
						: [...volumes.keys()].some((k) => k !== key && nameOf(k) === volume)
							? WHY.twice
							: null;
		if (reason) stay("volume", key, reason);
		else
			pieces.push({
				id: stackDataId("volume", key),
				kind: "volume",
				key,
				uses,
				volume,
				source: null,
			});
	}

	const read = pathsRead(model);
	const own = from.projectDir;
	for (const [source, { uses, plain }] of folders) {
		if (own === null || !(source === own || isInside(own, source))) {
			if (!isInside(from.baseDir, source) || own !== null) outside(source);
			else
				stay(
					"folder",
					`./${relative(from.baseDir, source)}`,
					from.git ? WHY.git : WHY.yours,
				);
			continue;
		}
		const key = relative(own, source);
		const meets = (other: string) =>
			other !== source && (isInside(source, other) || isInside(other, source));
		const at =
			source === own || from.placed?.has(stackDataId("folder", key))
				? "folder"
				: look(source);
		const reason =
			source === own
				? WHY.whole
				: at === "file"
					? WHY.file
					: at === "link"
						? WHY.link
						: at === "closed"
							? WHY.closed
							: !plain
								? WHY.mountOptions
								: [...folders.keys()].some(meets)
									? WHY.nested
									: read.some((p) => p === source || isInside(source, p))
										? WHY.read
										: /[\0\n\r]/.test(key) || key.length > 300
											? WHY.name
											: null;
		if (reason) stay("folder", key === "" ? "." : `./${key}`, reason);
		else
			pieces.push({
				id: stackDataId("folder", key),
				kind: "folder",
				key,
				uses,
				volume: null,
				source,
			});
	}
	// two names with one id: neither is moved, so that no copy is ever taken for the other's
	const ids = pieces.map((p) => p.id);
	const clash = new Set(ids.filter((id, i) => ids.indexOf(id) !== i));
	for (const p of pieces)
		if (clash.has(p.id)) stay(p.kind, pieceName(p), WHY.name);
	return {
		pieces: pieces.filter((p) => !clash.has(p.id)),
		fixed: [...fixed.values()],
		binds: [...folders.keys(), ...added],
		reads: read,
		volumes: [...new Set([...volumes.keys(), ...Object.keys(declared)])].map(
			(key) => ({ key, volume: nameOf(key) }),
		),
	};
}

/** The stack's folder as `dataOf` needs it: only a folder neod keeps itself holds data that neod moves. */
export function dataSourceOf(
	row: { source: { kind: string } },
	layout: { projectDir: string; composeDir: string },
	ownsFolder: boolean,
	mounts: readonly NeoMount[],
	placed: ReadonlySet<StackDataId>,
): DataSource {
	const git = row.source.kind === "git";
	return {
		projectDir:
			!git && ownsFolder && isAbsolute(layout.projectDir)
				? layout.projectDir
				: null,
		baseDir: layout.composeDir,
		git,
		mounts,
		placed,
	};
}
