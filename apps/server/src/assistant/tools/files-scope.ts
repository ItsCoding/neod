import { posix } from "node:path";
import {
	ImageProjectName,
	NeoError,
	StackFilePath,
	StackName,
} from "@neo/shared";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { BOX_TEXT } from "../../stacks/boxes.js";
import { type ToolCtx, ToolFailure } from "../registry.js";

// Where the Assistant's file tools may work, and what they may not touch there (spec 3.8, docs/assistant-runbook.md "Stack and
// image-project files"). A tool names a scope, never a path of the host; this module turns it into the folder the Files service
// sees, and keeps the rules that the Files service itself does not know:
//  - `compose.yaml` and `.env` of a stack belong to the compose and env tools;
//  - the files of a git stack come from the repository, so they are read-only;
//  - a bind-mounted path of a running service is live data: it is only written when the call says so (and then always asks).
// The confinement inside the folder (links, `..`, the unit of a stack or of an image project) is the helpers': the roots helper's
// units for the Stacks place, and for a directory stack elsewhere the folder this module names in `confineTo`.

/** One stack, or one image project. */
export const FilesScope = z.union([
	z.strictObject({ stack: StackName }),
	z.strictObject({ imageProject: ImageProjectName }),
]);
export type FilesScope = z.infer<typeof FilesScope>;

/** A path below the scope's folder: relative and normalised, or the empty string for the folder itself. */
export const ScopePath = z.union([z.literal(""), StackFilePath]);
export type ScopePath = z.infer<typeof ScopePath>;

export interface ResolvedScope {
	/** How the scope is called in results: "stack web", "image project hello". */
	label: string;
	/** The folder, absolute, as the Files service sees it. */
	root: string;
	kind: "stack-inline" | "stack-git" | "stack-directory" | "image-project";
	/** Why nothing may be written here, or null. */
	readOnlyReason: string | null;
	/** Names at the root of the folder that no file tool may change. */
	protectedNames: string[];
	/** Paths below the folder that a running service has bind-mounted; `.` is the folder itself. */
	liveData: string[];
	/** The compose file of the stack cannot be read: which files are in use is not known, so all count as live data. */
	unread?: true;
	/**
	 * The folder every call of the scope asks the file helper to stay in, or null. Stacks and image projects in the Stacks place
	 * are units of the roots helper, which confines links itself; a directory stack may lie anywhere below /srv, /mnt and
	 * /opt/stacks, where the login user's helper follows links, so its calls carry the folder (`files/confinement.ts`).
	 */
	confineTo: string | null;
	/** "The app was loaded back from <share>." when this call loaded an offloaded app back: the tool tells the model. */
	loadedBack?: string;
}

const GIT_REASON =
	"The files of a git stack come from its repository and are replaced on each deploy.";
const STACKS_UNAVAILABLE = "The Stacks folder is not available";
/** Images live in `<stacks folder>/.images/<name>` (`IMAGE_PROJECTS.FOLDER`). */
const IMAGES_FOLDER = ".images";
const MESSAGE_PATH_CHARS = 80;
/** What is said of a stack whose files cannot be told apart, in place of calling them live data. */
export const UNREAD_FILES =
	"neod cannot read the compose file, so it cannot tell which files are in use";

/** The code a refusal of a router carries, whether it comes as the `NeoError` itself or wrapped in a tRPC error. */
export function neoCode(error: unknown): string | undefined {
	if (error instanceof NeoError) return error.code;
	if (error instanceof TRPCError) {
		return error.cause instanceof NeoError ? error.cause.code : error.code;
	}
	return undefined;
}

export const isNotFound = (error: unknown): boolean =>
	neoCode(error) === "NOT_FOUND";

const stripSlashes = (path: string) =>
	path.length > 1 ? path.replace(/\/+$/, "") : path;

/** The bind-mounted paths inside `projectDir`, relative to it (`.` for the folder itself), once each. */
function liveDataOf(
	projectDir: string,
	services: { mounts: { kind: string; source: string | null }[] }[],
): string[] {
	const base = stripSlashes(projectDir);
	const found = new Set<string>();
	for (const service of services) {
		for (const mount of service.mounts) {
			if (mount.kind !== "bind" || mount.source === null) continue;
			const source = stripSlashes(mount.source);
			let relative: string;
			if (source === base) relative = ".";
			else if (source.startsWith(`${base}/`))
				relative = source.slice(base.length + 1);
			else continue;
			if (relative.split("/").some((part) => part === "" || part === ".."))
				continue;
			found.add(relative);
		}
	}
	return [...found].sort();
}

/** The real path of a directory stack's folder; a folder that fails the rule of its creation now is a short failure. */
async function directoryFolder(
	caller: ToolCtx["caller"],
	name: string,
): Promise<string> {
	try {
		return stripSlashes((await caller.stacks.directoryFolder({ name })).path);
	} catch (error) {
		if (isNotFound(error)) throw new ToolFailure(`There is no stack ${name}`);
		if (neoCode(error) === "INVALID") {
			const cause = error instanceof TRPCError ? error.cause : error;
			throw new ToolFailure((cause as Error).message);
		}
		throw error;
	}
}

/**
 * The folder, the mode and the rules of a scope. A stack or project that is not there fails with a short message; every other
 * failure (a login that is too old, the router's own refusals) goes up unchanged.
 */
export async function resolveScope(
	caller: ToolCtx["caller"],
	scope: FilesScope,
): Promise<ResolvedScope> {
	const stacksFolder = async (): Promise<string> => {
		const home = await caller.files.home();
		const place = home.places.find((p) => p.id === "stacks");
		if (!place?.available) throw new ToolFailure(STACKS_UNAVAILABLE);
		return stripSlashes(place.path);
	};
	if ("imageProject" in scope) {
		const name = scope.imageProject;
		// A store lookup: `get` would run Docker (images and containers) on every file call.
		const found = await caller.imageProjects.exists({ name });
		if (!found.exists)
			throw new ToolFailure(`There is no image project ${name}`);
		// An app: one that was offloaded to a share is loaded back first (the call waits), and the call counts as activity (the idle
		// stop of its dev stack and the offload read it).
		let loadedBack: string | undefined;
		if (found.app) {
			const loaded = await caller.apps.ensureLocal({ name });
			if (loaded.note) loadedBack = loaded.note;
			await caller.apps.touch({ name });
		}
		// An app below another folder (the apps folder setting) is outside the Stacks place, like a directory stack: its calls carry
		// the folder, which the file helper holds them to.
		const custom = found.folder ?? null;
		return {
			label: `image project ${name}`,
			root:
				custom !== null
					? stripSlashes(custom)
					: `${await stacksFolder()}/${IMAGES_FOLDER}/${name}`,
			kind: "image-project",
			readOnlyReason: null,
			protectedNames: [],
			liveData: [],
			confineTo: custom !== null ? stripSlashes(custom) : null,
			...(loadedBack ? { loadedBack } : {}),
		};
	}
	const name = scope.stack;
	let detail: Awaited<ReturnType<typeof caller.stacks.get>>;
	try {
		detail = await caller.stacks.get({ name });
	} catch (error) {
		if (isNotFound(error)) throw new ToolFailure(`There is no stack ${name}`);
		throw error;
	}
	// its folder is on that box: the one of the same path here is not it
	if (detail.box) throw new ToolFailure(BOX_TEXT.files("another computer"));
	// which of its files are live data cannot be told then
	if (detail.unanswered !== undefined)
		throw new ToolFailure(
			`${detail.unanswered} does not answer (is the server of that share reachable?), so neod cannot tell which files of ${name} are in use`,
		);
	// An inline or git stack lives in the Stacks place under its name (the Files app may see the place at another path than
	// the stack's `projectDir`); a directory stack's folder is wherever its source says, by its real path (final review I-1): a
	// folder that is a link inside the roots works, the helper refuses a link at any level swapped in after this, and a folder
	// that now leads out of the roots is refused here.
	const root =
		detail.source === "directory"
			? await directoryFolder(caller, name)
			: `${await stacksFolder()}/${name}`;
	const composeName =
		posix.dirname(detail.composeFile) === stripSlashes(detail.projectDir)
			? posix.basename(detail.composeFile)
			: "compose.yaml";
	return {
		label: `stack ${name}`,
		root,
		kind:
			detail.source === "git"
				? "stack-git"
				: detail.source === "directory"
					? "stack-directory"
					: "stack-inline",
		readOnlyReason: detail.source === "git" ? GIT_REASON : null,
		protectedNames: [composeName, ".env"],
		// with a compose file that cannot be read, which files a service writes is not known: all of them count
		...(detail.servicesUnread ? { unread: true as const } : {}),
		liveData: detail.servicesUnread
			? ["."]
			: liveDataOf(detail.projectDir, detail.services),
		confineTo: detail.source === "directory" ? root : null,
	};
}

/** The absolute path of `path` in the scope's folder. A path that is not a plain relative one is refused (the schema did that first). */
export function toAbsolute(scope: ResolvedScope, path: string): string {
	if (!ScopePath.safeParse(path).success) {
		throw new ToolFailure("That path is not inside the folder of the scope");
	}
	const root = stripSlashes(scope.root);
	return path === "" ? root : `${root}/${path}`;
}

/** `""` and `.` are the scope's folder. */
const normal = (path: string) => (path === "." ? "" : path);
const shown = (path: string) =>
	path === "" || path === "."
		? "the folder"
		: path.length > MESSAGE_PATH_CHARS
			? `${path.slice(0, MESSAGE_PATH_CHARS)}...`
			: path;

/** True when `path` is a live-data path or lies inside one. */
export function isLiveData(scope: ResolvedScope, path: string): boolean {
	const p = normal(path);
	return scope.liveData.some((live) => {
		const l = normal(live);
		return l === "" || p === l || p.startsWith(`${l}/`);
	});
}

/** Throws unless every one of `paths` may be written in the scope, with a sentence the model can act on. */
export function checkWrite(
	scope: ResolvedScope,
	paths: string[],
	options: { liveData: boolean },
): void {
	if (scope.readOnlyReason !== null)
		throw new ToolFailure(scope.readOnlyReason);
	for (const raw of paths) {
		const path = normal(raw);
		// The folder itself, as the place things are made in or taken away from (an extract into it, a delete of it) would
		// reach the names it holds.
		if (path === "" && scope.protectedNames.length > 0) {
			throw new ToolFailure(
				`The top folder of a stack holds ${scope.protectedNames.join(" and ")}, which the file tools do not change; use a subfolder`,
			);
		}
		if (scope.protectedNames.includes(path)) {
			throw new ToolFailure(
				path === ".env"
					? ".env is read-only here"
					: `${path} is owned by the stack_update tool`,
			);
		}
		if (options.liveData) continue;
		const touchesLive = scope.liveData.some((live) => {
			const l = normal(live);
			// the path is the live path, inside it, or holds it (a folder that is moved or deleted takes it along)
			return (
				l === "" ||
				path === "" ||
				path === l ||
				path.startsWith(`${l}/`) ||
				l.startsWith(`${path}/`)
			);
		});
		if (touchesLive) {
			throw new ToolFailure(
				scope.unread
					? `${UNREAD_FILES}; repeat the call with liveData: true to ask the owner to change ${shown(path)}`
					: `${shown(path)} is live data of a running service; repeat the call with liveData: true to ask the owner`,
			);
		}
	}
}
