import {
	ANONYMOUS_VOLUME,
	type BackupItemView,
	bindKey,
	type ChangeSet,
	type ItemConfig,
	inPlaceRestoreProblem,
	MachineName,
	NEO_SELF_CONTENTS,
	type RestorePointView,
	type RestoreRequest,
	serverInPlaceProblem,
	volumeTitle,
} from "@neo/shared";

// The logic of the restore sheet, apart from the screens: what the owner can choose for each kind of item, what each choice says
// in true words, when a step is ready, and the request that goes to the server. No React here.

/** Where copies of folders and neo's files are made (the restore area Files can open). */
export const RESTORED_DIR = "/var/lib/neo/restored";
/**
 * Where the swap of a restore of neo keeps what it replaced: `<restore area>/neo-before-<date>` (the job's result says the exact
 * folder; this is the words before there is one).
 */
export const NEO_KEPT_ASIDE = `${RESTORED_DIR}/neo-before-…`;

/** What a restore of neo in place replaces: everything a backup of neo holds except the configuration file, which is kept to compare. */
const lowerFirst = (text: string): string =>
	text.charAt(0).toLowerCase() + text.slice(1);
export const NEO_REPLACED: string = NEO_SELF_CONTENTS.included
	// the configuration is only kept to compare; of Memory's conversations only what is missing is put back
	.filter((c) => c.id !== "config" && c.id !== "memory")
	.map((c) => lowerFirst(c.label))
	.join(", ");

export type RestoreWhat = RestoreRequest["what"];

/** The bind mounts of a stack's configuration, by the key they have inside a backup. */
function bindsByKey(
	config: ItemConfig | undefined,
): Map<string, { source: string; problem: string | null; file: boolean }> {
	const out = new Map<
		string,
		{ source: string; problem: string | null; file: boolean }
	>();
	if (config?.kind === "stack")
		for (const b of config.bindMounts)
			out.set(bindKey(b.source), {
				source: b.source,
				problem: b.problem ?? null,
				file: b.file === true,
			});
	return out;
}

/** What a bind mount of a backup is called: its folder on the host when the stack still binds it, else the name it has in the backup. */
export function bindLabel(config: ItemConfig | undefined, key: string): string {
	return bindsByKey(config).get(key)?.source ?? key;
}

export type RestoreDraft = {
	pointId: string | null;
	what: RestoreWhat;
	/** Everything but machines: as a copy, or over what is there. */
	mode: "copy" | "in-place";
	/** Machines: as a new machine, or over the machine. */
	vm: "new" | "over";
	name: string;
	start: boolean;
	/** A new machine: it runs beside the first one, so it gets a name, a machine ID and SSH host keys of its own. */
	ownIdentity: boolean;
	/** Restore the UEFI and TPM state (off: a fresh TPM for a new machine, the current one stays over the machine). */
	firmware: boolean;
	/** Over the machine: keep the old disks as a safety copy. On by default. */
	keepOld: boolean;
	pool: string | null;
	/** A new machine: the box it is made on; null until the owner chose one (then `shownBox` says which, and that one is sent). */
	box: string | null;
	confirm: string;
	/** A stack restored in place from a backup taken while it ran: load its database dumps after the files (B5). */
	loadDumps: boolean;
};

export type RestoreInitial = { pointId?: string; paths?: string[] };

export function initialDraft(
	item: BackupItemView,
	initial: RestoreInitial = {},
): RestoreDraft {
	return {
		pointId: initial.pointId ?? null,
		what:
			initial.paths && initial.paths.length > 0
				? { kind: "paths", paths: initial.paths }
				: { kind: "whole" },
		mode: "copy",
		vm: "new",
		name: `${item.name}-restored`,
		start: false,
		ownIdentity: false,
		firmware: true,
		keepOld: true,
		pool: null,
		box: null,
		confirm: "",
		loadDumps: true,
	};
}

/**
 * The databases whose dump a whole stack restore in place offers to load after the files: those of a backup that was taken while the
 * stack ran (its database files are only as good as after a crash). A backup made with the stack stopped has consistent files, and
 * a restore to a copy has no database to load into.
 */
export function dumpsOffered(
	item: BackupItemView,
	draft: RestoreDraft,
	point: RestorePointView | undefined,
): string[] {
	if (
		item.kind !== "stack" ||
		draft.what.kind !== "whole" ||
		draft.mode !== "in-place" ||
		!point?.dumps ||
		point.filesStopped
	)
		return [];
	return point.dumps;
}

/** What is loaded after the files: the offered dumps when the owner left the choice on. */
export const dumpsAfterFiles = (
	item: BackupItemView,
	draft: RestoreDraft,
	point: RestorePointView | undefined,
): string[] => (draft.loadDumps ? dumpsOffered(item, draft, point) : []);

export type MachineFacts = {
	id: string;
	/** The box the machine is on now ("local" is this server). */
	box: string;
	state: string;
	snapshotCount: number;
	tpm: boolean;
	firmware: string;
	name: string;
	/** The server's word that a move keeps an original of this machine. */
	keptOriginal?: boolean;
};

/**
 * The box a new machine is made on: the one the owner chose, else the box the machine of the backup is on, else this server. It is what
 * the sheet shows and what it sends, so that a box that goes away meanwhile is refused and never swapped for another one.
 */
export function shownBox(
	chosen: string | null,
	machine: Pick<MachineFacts, "box"> | undefined,
	boxes: readonly { id: string }[],
): string {
	const id = chosen ?? machine?.box ?? "local";
	// a box that is not in the list (removed meanwhile) cannot be shown; with no list there is nothing to choose from
	return boxes.length === 0 || boxes.some((b) => b.id === id) ? id : "local";
}

/** " on <box>" for the result of a restored machine, or nothing with one box only. */
export function madeOn(
	id: string,
	machine: Pick<MachineFacts, "box"> | undefined,
	boxes: readonly { id: string; name: string }[],
	/** What the owner named this server; absent while it has no name of its own. */
	serverName?: string,
): string {
	if (
		id === "local" &&
		boxes.length === 0 &&
		(machine?.box ?? "local") === "local"
	)
		return "";
	if (id === "local") return ` on ${serverName ?? "this server"}`;
	return ` on ${boxes.find((b) => b.id === id)?.name ?? "the other box"}`;
}

/** Why a restore over the machine is not offered, or null when it is. */
export function overBlocker(machine: MachineFacts | undefined): string | null {
	if (!machine) return "The machine no longer exists.";
	if (machine.state !== "stopped") return `Shut down ${machine.name} first.`;
	if (machine.snapshotCount > 0)
		return `${machine.name} has snapshots, which belong to the disks that are replaced. Delete them first, or restore as a new machine.`;
	return null;
}

export const NAME_HINT =
	"Use lower-case letters, digits and hyphens, starting with a letter (31 characters at most).";

export const nameProblem = (name: string): string | null =>
	MachineName.safeParse(name).success ? null : NAME_HINT;

export const isMachine = (item: BackupItemView) => item.kind === "machine";

/** An item of another server (B6): restored back onto that server, over SSH. */
export const isServer = (item: BackupItemView) =>
	item.kind === "server-folders" ||
	item.kind === "server-project" ||
	item.kind === "server-container";

/** What is stopped around an in-place restore of a server item: a compose project or a container (a folders item stops nothing). */
export const stoppedWord = (
	item: BackupItemView,
): "project" | "container" | null =>
	item.kind === "server-project"
		? "project"
		: item.kind === "server-container"
			? "container"
			: null;

/** Where a restore as a copy puts a folder of a server, and where an in-place restore keeps what it replaced (both next to it). */
export const SERVER_COPY = "<path>.neo-restored-<date>";
export const SERVER_ASIDE = "<path>.neo-before-restore-<date>";

/** True when the draft replaces data that exists now: a typed name is asked for then. */
export function replaces(item: BackupItemView, draft: RestoreDraft): boolean {
	return isMachine(item) ? draft.vm === "over" : draft.mode === "in-place";
}

/** The word that must be typed to confirm a replace: the item's full name. */
export const confirmName = (item: BackupItemView): string => item.name;

export type WhatOption = {
	id: string;
	what: RestoreWhat;
	title: string;
	desc: string;
};

/** A path of a stack's backup as it is shown: a volume without a name of its own by its service and path, never its random name. */
function stackPathLabel(
	path: string,
	points: readonly (RestorePointView | undefined)[],
): string {
	return path.replace(
		/^\/data\/([0-9a-f]{64})(?=\/|$)/,
		(_, name: string) =>
			points.flatMap((p) => p?.unnamed ?? []).find((v) => v.name === name)
				?.label ?? "unnamed volume",
	);
}

/** What the owner can restore from one backup of this item. */
export function whatOptions(
	item: BackupItemView,
	config: ItemConfig | undefined,
	paths: readonly string[] = [],
	point?: RestorePointView,
): WhatOption[] {
	const out: WhatOption[] = [];
	const files: WhatOption[] =
		paths.length > 0
			? [
					{
						id: "paths",
						what: { kind: "paths", paths: [...paths] },
						title: "Files from Browse",
						desc: `${paths.length} ${paths.length === 1 ? "file or folder" : "files and folders"} picked: ${paths
							.slice(0, 3)
							.map((p) =>
								item.kind === "stack" ? stackPathLabel(p, [point]) : p,
							)
							.join(", ")}${paths.length > 3 ? ", …" : ""}`,
					},
				]
			: [];
	switch (item.kind) {
		case "machine":
			return [
				{
					id: "whole",
					what: { kind: "whole" },
					title: "The whole machine",
					desc: "A machine is always restored whole: its disks, UEFI and TPM state and settings, as of the chosen backup.",
				},
			];
		case "neo":
			return [
				{
					id: "whole",
					what: { kind: "whole" },
					title: "neod as a whole",
					desc: "The database, the settings, the stack files and the notes files of this backup.",
				},
				...files,
			];
		case "stack": {
			const stack = config?.kind === "stack" ? config : undefined;
			// what the chosen backup holds; today's settings only until there is one
			const named =
				point?.volumes ??
				(stack?.volumes ?? [])
					.filter((v) => v.enabled && !v.nfs && !v.mount)
					.map((v) => v.name);
			const projectDir = point?.projectDir ?? stack?.projectDir;
			// a volume without a name of its own is what the chosen backup holds, not what today's app has
			const unnamed = point?.unnamed ?? [];
			// the bind mounts this backup holds (older backups hold none)
			const binds = point?.binds ?? [];
			const count = named.length + unnamed.length;
			// what only the server can tell (places of today's volumes) comes with the backup; nothing of it is judged here
			const lacking = point?.lacking ?? [];
			out.push({
				id: "whole",
				what: { kind: "whole" },
				title: "The whole stack",
				desc: `${count > 0 ? `${count === 1 ? "1 volume" : `${count} volumes`}` : "No volumes"}${binds.length > 0 ? `, ${binds.length === 1 ? "1 bind mount" : `${binds.length} bind mounts`}` : ""}${projectDir ? " and the project folder." : "."}${lacking.length > 0 ? ` Not in this backup: ${lacking.join(", ")}.` : ""}`,
			});
			for (const name of named)
				out.push({
					id: `volume:${name}`,
					what: { kind: "volume", name },
					title: `Volume ${name}`,
					desc: "Only this volume.",
				});
			for (const volume of unnamed)
				out.push({
					id: `volume:${volume.name}`,
					what: { kind: "volume", name: volume.name },
					title: `Volume ${volume.label}`,
					desc: volume.blocked
						? "Only this volume. It can only be restored as a copy now."
						: "Only this volume.",
				});
			if (projectDir)
				out.push({
					id: "project-dir",
					what: { kind: "project-dir" },
					title: "The project folder",
					desc: "compose.yaml, .env and the files next to them.",
				});
			const known = bindsByKey(config);
			for (const key of binds) {
				const mine = known.get(key);
				out.push({
					id: `bind:${key}`,
					what: { kind: "bind", key },
					title: `Bind mount ${mine?.source ?? key}`,
					desc: mine
						? mine.file
							? "Only this host file."
							: "Only this host folder."
						: "The stack does not bind this folder any more: it can only be restored as a copy.",
				});
			}
			return [...out, ...files];
		}
		case "server-container":
		case "server-project": {
			const project =
				config?.kind === "server-project" || config?.kind === "server-container"
					? config
					: undefined;
			// the folder is in the backup when the item has it switched on, unless this backup says it holds none (Coolify's
			// deployment folder was gone when it ran; older backups do not say, and follow the item)
			const projectDir =
				project && "projectDir" in project && point?.projectDir !== false
					? project.projectDir
					: null;
			const volumes = (project?.volumes ?? []).filter((v) => v.enabled);
			const binds = (project?.bindMounts ?? []).filter((b) => b.enabled);
			out.push({
				id: "whole",
				what: { kind: "whole" },
				title:
					item.kind === "server-container"
						? "The whole container"
						: "The whole project",
				desc: [
					volumes.length > 0
						? `${volumes.length === 1 ? "1 volume" : `${volumes.length} volumes`}`
						: null,
					binds.length > 0
						? `${binds.length === 1 ? "1 bind mount" : `${binds.length} bind mounts`}`
						: null,
					projectDir?.enabled ? "the project folder" : null,
				]
					.filter(Boolean)
					.join(", "),
			});
			for (const volume of volumes)
				out.push({
					id: `volume:${volume.name}`,
					what: { kind: "volume", name: volume.name },
					title: ANONYMOUS_VOLUME.test(volume.name)
						? volumeTitle(volume)
						: `Volume ${volume.name}`,
					// two containers of one service have the same title: the start of the long name tells them apart
					desc: ANONYMOUS_VOLUME.test(volume.name)
						? `Only this volume (${volume.name.slice(0, 12)}).`
						: "Only this volume.",
				});
			if (projectDir?.enabled)
				out.push({
					id: "project-dir",
					what: { kind: "project-dir" },
					title: "The project folder",
					desc: `${projectDir.path}: compose.yaml, .env and the files next to them.`,
				});
			return [...out, ...files];
		}
		default:
			return [
				{
					id: "whole",
					what: { kind: "whole" },
					title:
						item.kind === "host-folders" || item.kind === "server-folders"
							? "All folders"
							: "Everything in this backup",
					desc: "Every folder of the item, as of the chosen backup.",
				},
				...files,
			];
	}
}

export function whatWords(
	item: BackupItemView,
	what: RestoreWhat,
	config?: ItemConfig,
	point?: RestorePointView,
): string {
	if (isMachine(item)) return "The whole machine";
	switch (what.kind) {
		case "whole":
			return item.kind === "neo"
				? "neod as a whole"
				: item.kind === "stack"
					? "The whole stack"
					: item.kind === "server-project"
						? "The whole project"
						: item.kind === "server-container"
							? "The whole container"
							: "All folders";
		case "volume": {
			if (!ANONYMOUS_VOLUME.test(what.name)) return `Volume ${what.name}`;
			if (item.kind === "stack") {
				const label =
					point?.unnamed?.find((v) => v.name === what.name)?.label ??
					(config?.kind === "stack"
						? config.volumes.find((v) => v.name === what.name)?.label
						: undefined);
				return label ? `Volume ${label}` : "An unnamed volume";
			}
			const volume =
				config?.kind === "server-project" || config?.kind === "server-container"
					? config.volumes.find((v) => v.name === what.name)
					: undefined;
			return volumeTitle(volume ?? { name: what.name });
		}
		case "project-dir":
			return "The project folder";
		case "bind":
			return `Bind mount ${bindLabel(config, what.key)}`;
		case "dump":
			return "The database dump";
		case "paths":
			return `${what.paths.length} ${what.paths.length === 1 ? "file or folder" : "files and folders"}`;
	}
}

/** Whether the restore touches only part of the item (a volume, the project folder, picked files). */
export const isPart = (what: RestoreWhat) =>
	what.kind === "volume" ||
	what.kind === "project-dir" ||
	what.kind === "bind" ||
	what.kind === "paths";

/** The text of "As a copy" for this kind and choice. */
export function copyText(
	item: BackupItemView,
	what: RestoreWhat,
	point?: RestorePointView,
	config?: ItemConfig,
): string {
	// a volume that is on the NAS now is copied onto this computer's disk: "next to the original" would not be true of it
	const onNas = (
		what.kind === "volume"
			? [what.name]
			: what.kind === "whole"
				? (point?.volumes ?? [])
				: []
	).filter(
		(name) =>
			config?.kind === "stack" &&
			config.volumes.some((v) => v.name === name && v.nfs),
	);
	// an unnamed volume has another name after a redeploy; when neod cannot tell which is which, the copy stays here
	const unplaced =
		stoppedWord(item) && what.kind !== "project-dir"
			? ` An unnamed volume that neod cannot place on the server any more is copied into the restore area of this host instead (${RESTORED_DIR}); the files there belong to neod, not to their owners on the server.`
			: "";
	if (isServer(item) && what.kind === "paths")
		return `On the server it came from, next to the original: each picked file or folder is written as ${SERVER_COPY}. The originals are not touched. Safe. With root or passwordless sudo on the server, owners and modes are restored as they were; otherwise everything written belongs to the SSH user neod logs in as.${unplaced}`;
	if (isServer(item))
		return `On the server it came from, next to the original: each folder is written as ${SERVER_COPY}. The originals are not touched. Safe. Owners and modes are restored when neod has root or passwordless sudo there; otherwise the files belong to the SSH user.${stoppedWord(item) && what.kind === "whole" ? ` The ${stoppedWord(item)} is not stopped.` : ""}${unplaced}`;
	if (item.kind === "neo")
		return `Into a folder you can open in Files: ${RESTORED_DIR}. Nothing in neod changes.`;
	if (item.kind === "host-folders" || what.kind === "paths")
		return `Into a new folder in the restore area, which you can open in Files: ${RESTORED_DIR}. Nothing existing is touched. Safe.`;
	if (what.kind === "bind")
		return `Into a new folder in the restore area, which you can open in Files: ${RESTORED_DIR}/${item.name}-bind-…-<date>. The host folder is not touched, and nothing is written next to it. Safe.`;
	if (what.kind === "volume" && onNas.length > 0)
		return `The volume ${what.name} stays on the NAS, untouched. The copy is a new volume on this computer's disk, called ${what.name}-restored-<date>, and needs room there.`;
	if (what.kind === "volume")
		return `Next to the original, which is not touched. Safe. The new volume is ${ANONYMOUS_VOLUME.test(what.name) ? "named after the service and the path, ending in -restored-<date>" : `called ${what.name}-restored-<date>`}.`;
	if (what.kind === "project-dir")
		return `Next to the original, which is not touched. Safe. The new folder is called ${item.name}.restored-<date>, next to the project folder.`;
	const binds = what.kind === "whole" ? (point?.binds?.length ?? 0) : 0;
	return `Next to the original, which is not touched. Safe. New volumes called …-restored-<date>${point?.projectDir !== false ? ` and a new folder called ${item.name}.restored-<date>` : ""}.${binds > 0 ? ` ${binds === 1 ? "The bind mount" : "The bind mounts"} come back into new folders of the restore area (${RESTORED_DIR}/${item.name}-bind-…-<date>), never next to the host folders.` : ""}${onNas.length > 0 ? ` The copy of ${onNas.join(", ")} is made on this computer's disk, not on the NAS, and needs room there.` : ""}`;
}

/** The hidden folder an in-place restore of a stack or of folders keeps the old content in (inside the volume or folder). */
const ASIDE_WORDS = ".neo-before-restore-<date>";

/**
 * Why "In place" is not offered for this item, or null when it is. Folders are only restored in place when that cannot touch
 * what the backup does not hold (the server checks again): not a system folder, none with a place a backup never reads inside, and
 * none that leaves parts out by patterns.
 */
export function inPlaceBlocker(
	item: BackupItemView,
	config: ItemConfig | undefined,
	what?: RestoreWhat,
	point?: RestorePointView,
): string | null {
	if (isServer(item) && what?.kind === "paths") {
		// only the picked files are judged (the server checks each of them again), and a folder item that leaves parts out is a copy
		if (config?.kind === "server-folders" && config.excludes.length > 0)
			return "This item leaves parts out of its backups (exclude patterns), which an in-place restore would move aside as well. It can only be restored as a copy.";
		for (const path of what.paths) {
			const onServer = path.replace(/^\/mirror(?=\/)/, "");
			const problem = serverInPlaceProblem(onServer);
			if (problem) return `${onServer}: ${problem}.`;
		}
		return null;
	}
	if (config?.kind === "server-folders") {
		for (const path of config.paths) {
			const problem = serverInPlaceProblem(path);
			if (problem) return `${path}: ${problem}.`;
		}
		if (config.excludes.length > 0)
			return "This item leaves parts out of its backups (exclude patterns), which an in-place restore would move aside as well. It can only be restored as a copy.";
		return null;
	}
	if (
		config?.kind === "server-project" ||
		config?.kind === "server-container"
	) {
		for (const path of [
			...("projectDir" in config && config.projectDir
				? [config.projectDir.path]
				: []),
			...config.bindMounts.map((b) => b.source),
		]) {
			const problem = serverInPlaceProblem(path);
			if (problem) return `${path}: ${problem}.`;
		}
		return null;
	}
	if (what?.kind === "paths")
		return pathsBlocker(item, config, what.paths, point);
	if (what?.kind === "bind") return bindBlocker(config, what.key);
	// a backup can hold a named volume the stack has no more, or has on the NAS now: there is nothing to restore it over
	if (item.kind === "stack" && config?.kind === "stack") {
		const names =
			what?.kind === "volume"
				? [what.name]
				: what?.kind === "whole"
					? (point?.volumes ?? [])
					: [];
		for (const name of names) {
			const now = config.volumes.find((v) => v.name === name);
			if (ANONYMOUS_VOLUME.test(name) || (now && !now.nfs)) continue;
			const why = `The volume ${name} ${now ? "is on the NAS now" : "does not exist now"}`;
			return what?.kind === "whole"
				? `${why}, so the whole stack can only be restored as a copy. The other parts can be restored one by one.`
				: `${why}, so it can only be restored as a copy.`;
		}
	}
	// the server's own refusals, said here and not after the stack's name was typed
	if (what?.kind === "volume") {
		const held = point?.unnamed?.find((v) => v.name === what.name);
		if (held?.blocked) return held.blocked;
	}
	if (what?.kind === "whole" && item.kind === "stack" && point?.wholeBlocked)
		return point.wholeBlocked;
	if (item.kind !== "host-folders" || config?.kind !== "host-folders")
		return null;
	for (const path of config.paths) {
		const problem = inPlaceRestoreProblem(path);
		if (problem) return `${path}: ${problem}.`;
	}
	if (config.excludes.length > 0)
		return "This item leaves parts out of its backups (exclude patterns), which an in-place restore would move aside as well. It can only be restored as a copy.";
	return null;
}

/** Why a bind mount cannot be restored over its host folder, or null (the server checks again): only a folder the stack still binds. */
function bindBlocker(
	config: ItemConfig | undefined,
	key: string,
): string | null {
	if (config?.kind !== "stack") return null;
	const mine = bindsByKey(config).get(key);
	if (!mine)
		return "The stack does not bind this folder any more, so it can only be restored as a copy.";
	if (mine.problem)
		return `${mine.source}: ${mine.problem}. It can only be restored as a copy.`;
	if (mine.file)
		return `${mine.source} is one file, so it can only be restored as a copy.`;
	return null;
}

/**
 * Why picked files cannot be restored in place, or null (the server checks each of these again): neo's files only as a copy; a whole
 * volume, project folder or item folder is restored from What; a volume on the NAS, a folder that is no longer the item's, a
 * system folder or one with parts left out by patterns only as a copy.
 */
function pathsBlocker(
	item: BackupItemView,
	config: ItemConfig | undefined,
	paths: readonly string[],
	point?: RestorePointView,
): string | null {
	if (item.kind === "neo")
		return "Single files of neod are restored as a copy. To replace them, restore neod as a whole.";
	if (item.kind === "stack") {
		for (const path of paths) {
			const [, tree, root, ...rest] = path.split("/");
			if (tree !== "data" || !root) continue;
			if (root === "_bind") {
				const key = rest[0] ?? "";
				const word = `The bind mount ${bindLabel(config, key)}`;
				if (rest.length === 1)
					return `${word} is picked whole. Restore it from What, or pick what is inside it.`;
				const problem = bindBlocker(config, key);
				if (problem) return problem;
				continue;
			}
			const volume =
				config?.kind === "stack"
					? config.volumes.find((v) => v.name === root)
					: undefined;
			// an unnamed volume by its place, as this backup says it
			const held = point?.unnamed?.find((v) => v.name === root);
			const label = held?.label ?? volume?.label;
			const word =
				root === "_project"
					? "The project folder"
					: !ANONYMOUS_VOLUME.test(root)
						? `The volume ${root}`
						: label
							? `The volume ${label}`
							: "An unnamed volume";
			if (rest.length === 0)
				return `${word} is picked whole. Restore it from What, or pick what is inside it.`;
			if (volume?.nfs)
				return `${word} is on the NAS, so its files can only be restored as a copy.`;
			if (held?.blocked) return held.blocked;
		}
		return null;
	}
	if (item.kind !== "host-folders" || config?.kind !== "host-folders")
		return null;
	if (config.excludes.length > 0)
		return "This item leaves parts out of its backups (exclude patterns), which an in-place restore would move aside as well. It can only be restored as a copy.";
	for (const path of paths) {
		const host = path.replace(/^\/host/, "");
		const mine = config.paths
			.filter((m) => host === m || host.startsWith(`${m}/`))
			.sort((a, b) => b.length - a.length)[0];
		if (!mine)
			return `${host} is no longer a folder of this item, so it can only be restored as a copy.`;
		if (host === mine)
			return `${host} is a whole folder of the item. Restore it from What, or pick what is inside it.`;
		const problem = inPlaceRestoreProblem(mine);
		if (problem) return `${mine}: ${problem}.`;
	}
	return null;
}

/** What a restore in place of files says about the stack: it stops first only when its backups stop it too. */
function stackStopWords(
	item: BackupItemView,
	config: ItemConfig | undefined,
): string {
	if (config?.kind !== "stack")
		return `Whether ${item.name} stops follows its backup setting “Stop the stack during its backup”.`;
	return config.stopDuringBackup
		? `${item.name} is stopped first, as for its backups, and started again after: the whole stack stops for these few files.`
		: `${item.name} keeps running, as during its backups, so a program may be using a file while it is replaced.`;
}

/** The text of "In place" for this kind and choice. */
export function inPlaceText(
	item: BackupItemView,
	what: RestoreWhat,
	config?: ItemConfig,
	point?: RestorePointView,
): string {
	if (isServer(item) && what.kind === "paths")
		return `Replaces the picked files and folders on the server. Each picked file or folder is first renamed to ${SERVER_ASIDE} next to it (nothing is copied or deleted) and stays there until you delete it; then the backup's version is written in its place.${stoppedWord(item) ? ` The ${stoppedWord(item)} is stopped first and started again after (also when the copy fails).` : " Stop what uses the files first: running programs keep using the renamed ones until they are restarted."} With root or passwordless sudo on the server, owners and modes are restored as they were; otherwise the files belong to the SSH user. Not offered for system folders of the server (/etc, /var, /home and the like)${item.kind === "server-folders" ? " or for an item that leaves parts out by patterns" : ""}: restore those as a copy.`;
	if (isServer(item))
		return `Replaces the live content on the server${isPart(what) ? " you picked" : ""}. Each folder is first renamed to ${SERVER_ASIDE} next to it (nothing is copied or deleted) and stays there until you delete it; then the backup's content is written in its place.${stoppedWord(item) ? ` The ${stoppedWord(item)} is stopped first and started again after (also when the copy fails). A volume is replaced in the folder Docker keeps it in.` : " Stop what uses the folders first: running programs keep writing into the renamed folder until they are restarted."} Not offered for system folders of the server (/etc, /var, /home and the like)${item.kind === "server-folders" ? " or for an item that leaves parts out by patterns" : ""}: restore those as a copy.`;
	if (what.kind === "bind")
		return `Replaces the live content of the host folder ${bindLabel(config, what.key)}. ${item.name} is stopped first and started again after. The old content is first renamed (nothing is copied) into a hidden folder named ${ASIDE_WORDS} inside that folder, and stays there until you delete it. Not offered for one file, a folder the stack does not bind any more, a system folder or one that holds another drive or share: restore those as a copy.`;
	if (what.kind === "paths" && item.kind === "neo")
		return "Single files of neod are restored as a copy. To replace them, restore neod as a whole.";
	if (what.kind === "paths")
		return `Replaces the picked files and folders. What is there now is first moved (renamed, nothing is copied) into a hidden folder named ${ASIDE_WORDS} at the top of the ${item.kind === "stack" ? "volume or project folder" : "folder"} it is in, under the same path, and stays there until you delete it. ${item.kind === "stack" ? stackStopWords(item, config) : "Programs, containers and machines that use these files keep the old ones open until they are restarted."}`;
	if (item.kind === "neo")
		return `Replaces ${NEO_REPLACED} with those of the backup (neod's configuration file stays as it is; the backup's copy is kept next to the old data). Of Memory’s conversations only what is missing is put back; nothing there is written over, and what you deleted since stays deleted. neod stops and starts again; everything since this backup is lost. You sign in again. The stacks that are running are stopped first and started again after neod is back, from the restored folders. What is replaced is first kept in ${NEO_KEPT_ASIDE}, so you can go back.`;
	if (item.kind === "host-folders")
		return `Replaces the live files${isPart(what) ? " you picked" : ""}. The old files are first renamed into a hidden folder named ${ASIDE_WORDS} inside each folder (nothing is copied), and stay there until you delete them. Stop what uses the folder first: running programs, containers and machines keep writing into the renamed files until they are restarted. Not offered for system folders or folders that hold another drive, a share or parts left out of the backup: restore those as a copy.`;
	const binds = what.kind === "whole" ? (point?.binds?.length ?? 0) : 0;
	// a backup without the project folder restores none: it is not named
	const project = point?.projectDir !== false;
	return `Replaces the live content. ${item.name} is stopped first and started again after. The old content is kept aside in a hidden folder named ${ASIDE_WORDS} inside each volume${project ? " and inside the project folder" : ""}, and stays until you delete it.${what.kind === "whole" ? ` The whole stack is restored part by part, one after the other (${project ? "the project folder, then " : ""}each volume${binds > 0 ? ", then each bind mount" : ""}), and each part stops the stack and starts it again.` : ""}${binds > 0 ? ` A bind mount is restored over its host folder the same way (the old content is renamed into ${ASIDE_WORDS} inside the folder); one that the stack does not bind any more, or that is one file or a system folder, comes back as a copy in the restore area (${RESTORED_DIR}/${item.name}-bind-…-<date>) instead.` : ""}`;
}

/** The warning under the choice "In place": what is lost and what is kept. */
export function inPlaceWarning(
	item: BackupItemView,
	when: string,
	what?: RestoreWhat,
	config?: ItemConfig,
	point?: RestorePointView,
): { title: string; text: string } {
	if (isServer(item) && what?.kind === "paths")
		return {
			title: "The picked files on the server are replaced",
			text: `Each picked file or folder is renamed to ${SERVER_ASIDE} next to it first, and stays there until you delete it. Anything written to them after ${when} is only in the renamed one.`,
		};
	if (isServer(item))
		return {
			title: "The live content on the server is replaced",
			text: `The old content is renamed to ${SERVER_ASIDE} next to each folder first, and stays there until you delete it. Anything written after ${when} is only in the renamed folder.`,
		};
	if (what?.kind === "bind")
		return {
			title: "The live folder is replaced",
			text: `Changes made in the host folder after ${when} are replaced by the backup's content. The old content is renamed into a hidden folder named ${ASIDE_WORDS} inside the folder first, and stays there until you delete it. ${item.name} is stopped and started again.`,
		};
	if (what?.kind === "paths")
		return {
			title: "The picked files are replaced",
			text: `Changes made to these files after ${when} are replaced by the backup's versions. What is there now is moved into a hidden folder named ${ASIDE_WORDS} at the top of the ${item.kind === "stack" ? "volume or project folder" : "folder"} first, and stays there until you delete it. ${item.kind === "stack" ? stackStopWords(item, config) : ""}`.trim(),
		};
	if (item.kind === "neo")
		return {
			title: "neod is replaced by this backup",
			text: `Anything you did in neod after ${when} is gone, including newer settings, stack files and notes files. What is replaced stays in ${NEO_KEPT_ASIDE}, so you can go back. The stacks that are running are stopped and started again. The repository itself is not changed.`,
		};
	if (item.kind === "host-folders")
		return {
			title: "The live files are replaced",
			text: `The old files are renamed into a hidden folder named ${ASIDE_WORDS} inside each folder first, and stay there until you delete them.`,
		};
	return {
		title: "The live content is replaced",
		text: `The old content is kept aside in a hidden folder named ${ASIDE_WORDS} inside each volume${point?.projectDir !== false ? " and the project folder" : ""}, and stays until you delete it.`,
	};
}

export function whereWords(
	item: BackupItemView,
	draft: RestoreDraft,
	config?: ItemConfig,
	point?: RestorePointView,
): string {
	if (isMachine(item))
		return draft.vm === "new"
			? `A new machine, ${draft.name}`
			: `Over the machine ${item.name}`;
	if (isServer(item) && draft.what.kind === "paths")
		return draft.mode === "copy"
			? `On the server, next to each picked file or folder: ${SERVER_COPY}`
			: "In place on the server: each picked file or folder is replaced; the old one is renamed first";
	if (isServer(item))
		return draft.mode === "copy"
			? `On the server, next to the original: ${SERVER_COPY}`
			: stoppedWord(item)
				? `In place on the server: the ${stoppedWord(item)} is stopped, replaced and started again; the old content is renamed first`
				: "In place on the server: the live folders are replaced; the old ones are renamed first";
	if (draft.mode === "copy")
		return item.kind === "neo" ||
			item.kind === "host-folders" ||
			draft.what.kind === "bind" ||
			draft.what.kind === "paths"
			? `A folder in the restore area: ${RESTORED_DIR}/…`
			: draft.what.kind === "volume"
				? `A new volume, ${ANONYMOUS_VOLUME.test(draft.what.name) ? "named after the service and the path, ending in " : draft.what.name}-restored-<date>`
				: draft.what.kind === "project-dir"
					? `A new folder, ${item.name}.restored-<date>`
					: `New volumes named …-restored-<date>${point?.projectDir !== false ? " and a new folder" : ""}`;
	if (draft.what.kind === "paths")
		return item.kind === "stack" && config?.kind === "stack"
			? config.stopDuringBackup
				? `In place: ${item.name} is stopped, the picked files are replaced (the old ones are moved aside first) and it starts again`
				: `In place: the picked files are replaced while ${item.name} keeps running; the old ones are moved aside first`
			: "In place: the picked files are replaced; the old ones are moved aside first";
	if (draft.what.kind === "bind")
		return `In place: ${item.name} is stopped, the host folder is replaced (the old content is renamed into ${ASIDE_WORDS} inside it first) and ${item.name} starts again`;
	if (item.kind === "neo")
		return "In place: neod stops and starts again; what is replaced is kept first";
	if (item.kind === "host-folders")
		return "In place: the live files are replaced; the old ones are moved aside first";
	return `In place: ${item.name} is stopped, replaced and started again`;
}

export function goLabel(item: BackupItemView, draft: RestoreDraft): string {
	if (isMachine(item))
		return draft.vm === "over"
			? `Restore over ${item.name}`
			: "Restore as new machine";
	return draft.mode === "in-place" ? "Restore in place" : "Restore as a copy";
}

/** The rows of the confirm step. */
export function confirmRows(
	item: BackupItemView,
	draft: RestoreDraft,
	pointLabel: string,
	config?: ItemConfig,
	dumps: readonly string[] = [],
	point?: RestorePointView,
): [string, string][] {
	const rows: [string, string][] = [
		["From", `${item.name} · ${pointLabel}`],
		["What", whatWords(item, draft.what, config, point)],
		["Where", whereWords(item, draft, config, point)],
	];
	if (isMachine(item)) {
		rows.push([
			"UEFI and TPM state",
			draft.firmware
				? "Restored"
				: draft.vm === "over"
					? "The current state stays"
					: "A fresh TPM",
		]);
		if (draft.vm === "over")
			rows.push([
				"Safety copy",
				draft.keepOld
					? "The old disks are kept, detached"
					: "None: the current disks are deleted",
			]);
		else rows.push(["Start afterwards", draft.start ? "Yes" : "No"]);
		return rows;
	}
	if (draft.mode === "in-place" && draft.what.kind === "paths") {
		rows.push([
			"Old content",
			`Moved into ${ASIDE_WORDS} at the top of the ${item.kind === "stack" ? "volume or project folder" : "folder"}, under the same path`,
		]);
		if (item.kind === "stack" && config?.kind === "stack")
			rows.push([
				"The stack",
				config.stopDuringBackup
					? `${item.name} is stopped for the restore and started again`
					: `${item.name} keeps running`,
			]);
		return rows;
	}
	if (draft.mode === "in-place" && draft.what.kind === "bind")
		rows.push([
			"Old content",
			`Renamed into ${ASIDE_WORDS} inside the host folder`,
		]);
	else if (draft.mode === "in-place")
		rows.push([
			item.kind === "neo" ? "Kept copy" : "Old content",
			item.kind === "neo"
				? `What is replaced, in ${NEO_KEPT_ASIDE}`
				: isServer(item)
					? `Renamed to ${SERVER_ASIDE} next to each folder`
					: item.kind === "host-folders"
						? `Renamed into ${ASIDE_WORDS} inside each folder`
						: `Moved aside to ${ASIDE_WORDS} inside each volume and folder`,
		]);
	if (dumps.length > 0)
		rows.push([
			"Databases",
			`After the files, the dump of ${dumps.join(", ")} is loaded into the database (the other services are stopped meanwhile)`,
		]);
	return rows;
}

/** Why a step cannot go on yet, or null when it can. */
export function stepProblem(
	step: "backup" | "what" | "where" | "changes" | "confirm",
	item: BackupItemView,
	draft: RestoreDraft,
	ctx: {
		blocker: string | null;
		overBlock: string | null;
		/** Why "In place" is not possible for this item (see `inPlaceBlocker`). */
		inPlaceBlock?: string | null;
	},
): string | null {
	if (step === "backup") {
		if (ctx.blocker) return ctx.blocker;
		return draft.pointId ? null : "Choose a backup.";
	}
	if (step === "what" || step === "changes") return null;
	if (step === "where") {
		if (!isMachine(item))
			return draft.mode === "in-place" ? (ctx.inPlaceBlock ?? null) : null;
		if (draft.vm === "new") return nameProblem(draft.name);
		return ctx.overBlock;
	}
	if (!isMachine(item) && draft.mode === "in-place" && ctx.inPlaceBlock)
		return ctx.inPlaceBlock;
	if (replaces(item, draft) && draft.confirm.trim() !== confirmName(item))
		return `Type ${confirmName(item)} to confirm.`;
	if (isMachine(item) && draft.vm === "over" && ctx.overBlock)
		return ctx.overBlock;
	return null;
}

/** The request for the server, or null while the draft is not complete. */
export function buildRequest(
	item: BackupItemView,
	draft: RestoreDraft,
	options: { poolChoice: boolean; loadDumps?: boolean },
): RestoreRequest | null {
	if (!draft.pointId) return null;
	const pool =
		options.poolChoice && draft.pool
			? { pool: draft.pool as never }
			: ({} as Record<string, never>);
	const firmware = draft.firmware ? ("restore" as const) : ("fresh" as const);
	if (isMachine(item)) {
		return {
			itemId: item.id,
			pointId: draft.pointId,
			what: { kind: "whole" },
			where:
				draft.vm === "new"
					? {
							vm: "new",
							name: draft.name,
							...(draft.box ? { box: draft.box as never } : {}),
							start: draft.start,
							...(draft.ownIdentity ? { ownIdentity: true } : {}),
							firmware,
							...pool,
						}
					: { vm: "over", keepOld: draft.keepOld, firmware, ...pool },
			...(draft.vm === "over" ? { confirm: draft.confirm.trim() } : {}),
		};
	}
	return {
		itemId: item.id,
		pointId: draft.pointId,
		what:
			draft.what.kind === "whole" &&
			draft.mode === "in-place" &&
			options.loadDumps
				? { kind: "whole", loadDumps: true }
				: draft.what,
		where: draft.mode,
		...(draft.mode === "in-place" ? { confirm: draft.confirm.trim() } : {}),
	};
}

/** "3 new, 2 changed, 1 removed"; a count the comparison cannot know (what was deleted from live data) is left out. */
export function changeCounts(set: ChangeSet): string {
	const parts = [`${set.new} new`, `${set.modified} changed`];
	if (set.removed !== null) parts.push(`${set.removed} removed`);
	return parts.join(", ");
}

/** A changed path as the owner knows it: the backup of a server keeps its files below `/mirror`, which is not a folder on the server. */
export function changePathLabel(
	item: BackupItemView,
	path: string,
	points: readonly RestorePointView[] = [],
): string {
	if (item.kind === "stack") return stackPathLabel(path, points);
	if (!isServer(item)) return path;
	if (path.startsWith("/mirror/")) return path.slice("/mirror".length);
	if (path.startsWith("/dumps/")) return `Database dump ${path.slice(7)}`;
	return path;
}

/** How many changes the list does not show (it holds at most 500; the counts are of everything). */
export function changesNotShown(set: ChangeSet): number {
	return Math.max(
		0,
		set.new + set.modified + (set.removed ?? 0) - set.entries.length,
	);
}

/** What the Changes step says first: what the comparison is for, by where the restore goes. */
export function changesLead(item: BackupItemView, draft: RestoreDraft): string {
	if (isMachine(item))
		return "A machine is restored whole. Here is how big each of its disks is in this backup and in the newest one.";
	if (draft.mode === "copy")
		return "As a copy nothing that exists now is changed. The lists show how this backup differs from the newest one and from the data now, so you know what the copy will hold.";
	return draft.what.kind === "paths"
		? "In place, the picked files are replaced by this backup's versions. The lists show what has changed since, which is lost from the live files; the old ones are kept aside as the last step says."
		: "In place, what differs below goes back to how it was in this backup. Anything that changed since is replaced; the old content is kept aside as the last step says.";
}

/** Newest first; the first is the one the sheet starts on. */
export function sortedPoints(
	points: readonly RestorePointView[],
): RestorePointView[] {
	return [...points].sort((a, b) => b.at - a.at);
}
