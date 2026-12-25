import { constants } from "node:fs";
import { access, mkdir, realpath, stat } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { NeoError } from "@neo/shared/errors";
import type { ComposeBuilds, ComposeProject, HostExec } from "../ports.js";
import { dockerEnv } from "./env.js";
import { WallError, wallDeniedError, wallSetupError } from "./errors.js";

// What Compose and a build may open. Every such call is started through `setpriv` (util-linux) with a Landlock rule list made
// for that one call: the stack's folder and what Compose needs besides. The kernel holds the call and every program it starts
// to that list. It is about opening files and listing folders; it does not limit the Docker socket.

/** `NEO_COMPOSE_WALL=off` in neo.env is the owner's switch; every other value, and none, leaves the limit on. */
export type WallMode = "on" | "off";

/** Why calls are not limited: switched off, or this server (or this process of it) cannot do it. */
export type WallOffReason =
	| "off"
	| "no-tool"
	| "old-tool"
	| "sandbox"
	| "kernel"
	| "no-effect"
	| "failed";

export type WallState =
	{ on: true } | { on: false; why: WallOffReason; detail?: string };

/** What one call may open beyond the fixed list. Absolute paths; one that is not there is left out. */
export interface WallGrant {
	/** Folders or files the call may read. */
	read: string[];
	/** Folders or files the call may read and write. */
	write: string[];
	/**
	 * Of `read` and `write`: what neod itself put there from its own places. Anything else that leads into neod's own places or
	 * another stack's folder is not given.
	 */
	own?: string[];
	/** Folders the program would make itself (a local build cache): made first, so that a rule can name them. */
	make?: string[];
	/** Folders whose names, and those of every folder below, may be listed while nothing in them may be opened. */
	list?: string[];
	/** A temporary folder of this call is made, given as `TMPDIR` and removed afterwards. */
	temp?: boolean;
	/** The call builds an image: of a stack, or of a folder. Only the words of a refusal depend on it. */
	build?: "stack" | "folder";
	/**
	 * What a build of this call reads or writes. The builder sends what it may not open as empty and says nothing, so each is
	 * judged before the call: one without a rule, or without an answer in 30 s, and the call is not started.
	 */
	must?: string[];
}

/** How paths are looked at. Tests whose Docker runs inside the dev target bring their own. */
export interface WallPaths {
	/** What is at `path` with every link followed; null when nothing is there or it cannot be looked at. */
	real(path: string): Promise<{ path: string; dir: boolean } | null>;
	/** Whether this process, which is not limited, may read it. */
	readable(path: string): Promise<boolean>;
	/** `mkdir -p`; a folder that cannot be made is left to the program to report. */
	make(path: string): Promise<void>;
	/** Whether a look at `path` was given up on and is still waiting; where looks have a time limit. */
	silent?(path: string): boolean;
}

/** A path the call was not allowed to open, by the limit. */
export interface WallDenial {
	path: string;
	/** A path written inside one of the call's folders that leads out of it: its name below that folder. */
	below?: string;
	/** Where such a path leads: said only for the build of a stack, whose owner can name that place instead. */
	target?: string;
	/** `path` leads into neod's own places or another stack's folder, so the call was not given it. */
	foreign?: true;
	/** neod itself may not read `path`, an input of a build. */
	unreadable?: true;
}

export interface ComposeWall {
	/** Asked once per process; "not there" is asked again after 10 minutes. Throws when it could not be asked. */
	state(): Promise<WallState>;
	/**
	 * The program that runs `docker <args>` with the limit of this call. `silent`: folders of the grant that did not answer and
	 * so got no rule. Throws where something of `grant.must` would be closed.
	 */
	command(
		args: string[],
		env: Record<string, string>,
		grant: WallGrant,
	): Promise<{ file: string; args: string[]; silent?: string[] }>;
	/** What a failed call was not allowed to open, when the limit was the reason; null otherwise. `inputs`: what it reads. */
	denied(
		output: string,
		env: Record<string, string>,
		grant: WallGrant,
		inputs?: readonly string[],
	): Promise<WallDenial | null>;
}

export function wallMode(env: Record<string, string | undefined>): WallMode {
	const value = env.NEO_COMPOSE_WALL?.trim().replace(/^(["'])(.*)\1$/, "$2");
	return value === "off" ? "off" : "on";
}

/** Whether a call runs without the limit where it is off: this one place decides it. */
export function runsUnlimited(why: WallOffReason): boolean {
	// On a server that cannot limit Compose it runs as it always has, and Home says so. To refuse such calls instead, set this to
	// false. "off" is the owner's own switch and always runs.
	const WHEN_IT_CANNOT_BE_DONE = true;
	return why === "off" || WHEN_IT_CANNOT_BE_DONE;
}

/** The rights of a rule: a file may only carry those of a file, or the kernel refuses the rule. */
export const WALL_RIGHTS = {
	ro: { file: "read-file", dir: "read-file,read-dir" },
	rx: { file: "read-file,execute", dir: "read-file,execute,read-dir" },
	rw: {
		file: "read-file,write-file,truncate",
		dir: "read-file,write-file,truncate,read-dir,make-dir,make-reg,make-sym,make-sock,make-fifo,remove-dir,remove-file,refer",
	},
} as const;

export type WallRight = keyof typeof WALL_RIGHTS;

/** What every call may open besides what it is given. */
export const WALL_FIXED: readonly { kind: WallRight; path: string }[] = [
	{ kind: "rx", path: "/usr" },
	...[
		"/etc/ssl/certs",
		"/etc/docker/certs.d",
		"/etc/resolv.conf",
		"/etc/hosts",
		"/etc/nsswitch.conf",
		"/etc/gai.conf",
		"/etc/ld.so.cache",
		"/etc/passwd",
		"/etc/group",
		"/etc/localtime",
		"/dev/urandom",
		// Compose and buildx read the CPU variant from it on arm64; without it they log an error and go on
		"/proc/cpuinfo",
	].map((path) => ({ kind: "ro" as const, path })),
	{ kind: "rw", path: "/dev/null" },
];

/** Never given to a call as a whole, whoever asks: each holds more than one stack's. */
const NEVER_EXACT = [
	"/",
	"/etc",
	"/var",
	"/var/lib",
	"/var/lib/neo",
	"/var/lib/neo/stacks",
	"/srv",
	"/srv/stacks",
	"/mnt",
	"/mnt/neo",
	"/opt",
	"/home",
	"/root",
	"/run",
	"/tmp",
];
/** Nor anything below these. */
const NEVER_BELOW = ["/etc/neo"];

/** neod's own places: given only for what neod itself put there (`WallGrant.own`), never for where a path leads. */
const NEOD_PLACES = ["/var/lib/neo", "/opt/neo", "/etc/neo"];
/** Below it, each folder is one stack's. */
const STACKS_ROOT = "/srv/stacks";
/**
 * neod's folders on a NAS (`<neo share>/<box>/{backups,machines,images}`), by their shape: which share and folders those are is
 * a setting this process does not read. Only a link that leads there is judged by it.
 */
const NAS_NEOD =
	/^\/mnt\/neo\/[^/]+\/[^/]+\/(?:backups|machines|images)(?:\/|$)/;

/** The folders that decide what a call is never given. */
export interface WallPlaces {
	/** Never given as a whole. */
	never: string[];
	stacks: string[];
	neod: string[];
}

export function wallPlaces(
	o: {
		/** Where this server's stacks and their state are (`NEO_STACKS_ROOT`, `NEO_STACKS_STATE`). */
		stacksRoot?: string;
		stateRoot?: string;
		never?: readonly string[];
	} = {},
): WallPlaces {
	const given = (path: string | undefined) =>
		path === undefined ? [] : [resolve(path)];
	const stacks = given(o.stacksRoot);
	const state = given(o.stateRoot);
	return {
		never: [
			...NEVER_EXACT,
			...stacks,
			...state,
			...(o.never ?? []).map((p) => resolve(p)),
		],
		stacks: [STACKS_ROOT, ...stacks],
		neod: [...NEOD_PLACES, ...state],
	};
}

/** Whether `path` is written below the folder `folder` (links are not followed). */
const below = (folder: string, path: string): boolean => {
	const from = resolve(folder);
	const at = resolve(path);
	return at !== from && at.startsWith(from === "/" ? "/" : `${from}/`);
};

/** How long a look at a path may take. */
export const PATH_ANSWER_MS = 5000;

/** How long a build waits for a folder it needs: a sleeping NAS may need 10 to 20 s to wake its disks. */
export const BUILD_ANSWER_MS = 30_000;

let unanswered = 0;
/** Looks that have not answered yet: each holds a thread of this process, and `process.exit` waits for every thread. */
export const pendingLooks = (): number => unanswered;
/** `look`, counted in `pendingLooks` until it answers. */
export function counted<T>(look: Promise<T>): Promise<T> {
	unanswered++;
	return look.finally(() => {
		unanswered--;
	});
}

/**
 * A look at the disk that gives up: a share whose server is gone never answers (NFS `hard` mounts), and the thread that asked
 * stays with it. One look per path is under way at a time, and nothing below a path that has not answered is asked.
 */
function limitedLook<T>(
	look: (path: string) => Promise<T>,
	none: T,
	ms: number,
): ((path: string) => Promise<T>) & { late(path: string): boolean } {
	const waiting = new Map<string, { answer: Promise<T>; since: number }>();
	// (a timer may fire a moment before its time by the clock)
	const overdue = (since: number) => Date.now() - since >= ms - 10;
	const late = (path: string): boolean =>
		[...waiting].some(
			([other, { since }]) =>
				overdue(since) && (other === path || below(other, path)),
		);
	const ask = (path: string): Promise<T> => {
		for (const [other, { since }] of waiting)
			if (Date.now() - since >= ms && below(other, path))
				return Promise.resolve(none);
		let asked = waiting.get(path);
		if (!asked) {
			const answer = counted(look(path)).finally(() => waiting.delete(path));
			asked = { answer, since: Date.now() };
			waiting.set(path, asked);
		}
		const { answer, since } = asked;
		return new Promise((done, failed) => {
			const timer = setTimeout(
				() => done(none),
				Math.max(0, since + ms - Date.now()),
			);
			answer.then(done, failed).finally(() => clearTimeout(timer));
		});
	};
	return Object.assign(ask, { late });
}

/** `paths` with every look limited: a path that does not answer is as one that is not there. */
export const limitedPaths = (
	paths: WallPaths,
	ms = PATH_ANSWER_MS,
): WallPaths => {
	const real = limitedLook((path) => paths.real(path), null, ms);
	return {
		real,
		readable: limitedLook((path) => paths.readable(path), false, ms),
		make: limitedLook((path) => paths.make(path), undefined, ms),
		silent: real.late,
	};
};

const diskPaths: WallPaths = {
	async real(path) {
		try {
			const real = await realpath(path);
			return { path: real, dir: (await stat(real)).isDirectory() };
		} catch {
			return null;
		}
	},
	async readable(path) {
		try {
			await access(path, constants.R_OK);
			return true;
		} catch {
			return false;
		}
	},
	async make(path) {
		await mkdir(path, { recursive: true, mode: 0o700 }).catch(() => {});
	},
};

export const nodeWallPaths: WallPaths = limitedPaths(diskPaths);

/**
 * What a call for this project may open: the stack's folder (read and write; for a git stack the checkout, not only the folder
 * of the compose file), and to read, the folders it names and each file it is called with.
 */
export function projectGrant(project: ComposeProject): WallGrant {
	const folder = project.root ?? project.directory;
	const inside =
		resolve(folder) === resolve(project.directory) ||
		below(folder, project.directory);
	// neod's own: its folders for this stack, and the files it calls Compose with
	const own = [...(project.reads ?? []), ...project.files, ...project.envFiles];
	return {
		write: inside ? [folder] : [folder, project.directory],
		read: [...own, ...(project.also ?? [])],
		own,
	};
}

/**
 * The grant of an `up`: the project's, and what the build sections name (`builds`), of which everything that is there has to
 * be readable (`must`).
 */
export function upGrant(
	project: ComposeProject,
	builds?: ComposeBuilds,
): WallGrant {
	const grant = projectGrant(project);
	return {
		...grant,
		read: [...grant.read, ...(builds?.read ?? [])],
		write: [...grant.write, ...(builds?.write ?? [])],
		make: builds?.make ?? [],
		list: builds?.list ?? [],
		// every `up`, not only with `--build`: Compose builds a missing image by itself
		temp: true,
		...(builds ? { must: [...builds.read, ...builds.write] } : {}),
	};
}

interface Rule {
	kind: WallRight | "list";
	path: string;
	dir: boolean;
}

/** The stack folder below a stacks root that holds `path`; null when it is in none. */
const stackOf = (roots: readonly string[], path: string): string | null => {
	const root = roots.find((r) => below(r, path));
	return root === undefined ? null : (relative(root, path).split("/")[0] ?? "");
};

/** `places` under their own names and under where those lead. */
async function followed(
	places: WallPlaces,
	paths: WallPaths,
): Promise<WallPlaces> {
	const both = async (list: string[]) => {
		const out = new Set(list);
		for (const path of list) {
			const at = await paths.real(path);
			if (at) out.add(at.path);
		}
		return [...out];
	};
	return {
		never: await both(places.never),
		stacks: await both(places.stacks),
		neod: await both(places.neod),
	};
}

const isNever = (places: WallPlaces, path: string): boolean =>
	places.never.includes(path) ||
	NEVER_BELOW.some((root) => path === root || below(root, path));

/**
 * Whether what is written as `written` and leads to `real` is neod's or another stack's: then only neod's own naming of it
 * (`own`) gets it.
 */
function isForeign(
	written: string,
	real: string,
	own: readonly string[],
	places: WallPlaces,
): boolean {
	if (own.some((path) => written === path || below(path, written)))
		return false;
	const there = stackOf(places.stacks, real);
	if (there !== null) return stackOf(places.stacks, written) !== there;
	if (written !== real && NAS_NEOD.test(real)) {
		// a stack folder of such a name, moved below the share's `docker` folder, has the same shape and is the stack's, and
		// so is a plain path inside it: written below the stack folder as it lies below the moved one. A link inside differs
		const [, , , , above, name = "", ...tail] = real.split("/");
		if (
			above !== "docker" ||
			!places.stacks.some((root) => written === join(root, name, ...tail))
		)
			return true;
	}
	return places.neod.some((root) => real === root || below(root, real));
}

/** What neod put into a call's grant from its own places: what it marked, the Docker settings and the temporary folder. */
const ownOf = (env: Record<string, string>, grant: WallGrant): string[] =>
	[...(grant.own ?? []), env.DOCKER_CONFIG, env.TMPDIR]
		.filter((path): path is string => path !== undefined)
		.map((path) => resolve(path));

interface Rules {
	rules: Rule[];
	/** Paths of the grant, as written, that were not given because they lead to neod's or another stack's. */
	withheld: string[];
}

/**
 * The rules of one call, with every link followed. A path written inside a folder that is given gets no rule of its own: the
 * folder's rule covers it, and the kernel then judges where a link there leads. A rule names the place a link led to when it
 * was looked at; `setpriv` opens that name by itself a moment later, so a link put there in between is not seen here.
 */
async function rulesOf(
	env: Record<string, string>,
	grant: WallGrant,
	paths: WallPaths,
	given: WallPlaces,
): Promise<Rules> {
	const rules: Rule[] = [];
	const withheld: string[] = [];
	for (const { kind, path } of WALL_FIXED) {
		const at = await paths.real(path);
		if (at) rules.push({ kind, path: at.path, dir: at.dir });
	}
	// the Docker settings of this call and its temporary folder, both written, neither run from
	const settings = [env.DOCKER_CONFIG, env.TMPDIR].filter(
		(path): path is string => path !== undefined,
	);
	const write = [...grant.write, ...settings];
	const read = grant.read;
	const asked: { kind: Rule["kind"]; path: string; covers: string[] }[] = [
		...write.map((path) => ({ kind: "rw" as const, path, covers: write })),
		...read.map((path) => ({
			kind: "ro" as const,
			path,
			covers: [...write, ...read],
		})),
		...(grant.list ?? []).map((path) => ({
			kind: "list" as const,
			path,
			covers: [...write, ...read],
		})),
	];
	const places = await followed(given, paths);
	const own = ownOf(env, grant);
	for (const { kind, path, covers } of asked) {
		if (covers.some((folder) => below(folder, path))) continue;
		const at = await paths.real(path);
		if (!at) continue;
		const written = resolve(path);
		// a folder that holds more than one stack's is refused under its own name and under where that leads
		const hit = [written, at.path].find((p) => isNever(places, p));
		const foreign = isForeign(written, at.path, own, places);
		// a listing is an extra: where it may not be given, the call goes without it
		if (kind === "list") {
			if (hit === undefined && !foreign && at.dir)
				rules.push({ kind, path: at.path, dir: true });
			continue;
		}
		if (hit !== undefined)
			throw wallSetupError(`${hit} holds more than one stack's files`);
		// without a rule it stays closed, and a call that does not need it (a stop) still runs
		if (foreign) withheld.push(written);
		else rules.push({ kind, path: at.path, dir: at.dir });
	}
	return { rules, withheld };
}

/** Whether `folder` may be made for a call: not where that would be in neod's own places or another stack's folder. */
async function mayMake(
	folder: string,
	write: readonly string[],
	own: readonly string[],
	paths: WallPaths,
	given: WallPlaces,
): Promise<boolean> {
	const places = await followed(given, paths);
	// written inside a folder that is given: it has to stay inside that folder, wherever a link in it goes
	const inside = write.find((path) => below(path, folder));
	const kept = inside === undefined ? null : await paths.real(inside);
	const rest: string[] = [];
	for (let at = resolve(folder); ; at = dirname(at)) {
		const found = await paths.real(at);
		if (found) {
			const real = join(found.path, ...rest);
			if (kept && real !== kept.path && !below(kept.path, real)) return false;
			return (
				!isNever(places, real) && !isForeign(resolve(folder), real, own, places)
			);
		}
		if (at === dirname(at)) return false;
		rest.unshift(basename(at));
	}
}

const rightsOf = (rule: Rule): string =>
	rule.kind === "list"
		? "read-dir"
		: WALL_RIGHTS[rule.kind][rule.dir ? "dir" : "file"];

const ruleArgs = (rules: Rule[]): string[] =>
	rules.flatMap((rule) => [
		"--landlock-rule",
		`path-beneath:${rightsOf(rule)}:${rule.path}`,
	]);

const setprivArgs = (rules: string[], program: string[]): string[] => [
	"--landlock-access",
	"fs",
	...rules,
	"--",
	...program,
];

/** Answers, for one call, whether its limit is why a path cannot be opened. The rules are made once. */
export function wallJudge(
	env: Record<string, string>,
	grant: WallGrant,
	paths: WallPaths = nodeWallPaths,
	places: WallPlaces = wallPlaces(),
): (path: string) => Promise<WallDenial | null> {
	let made: Promise<Rules> | null = null;
	return async (path) => {
		made ??= rulesOf(env, grant, paths, places);
		const { rules, withheld } = await made;
		const asked = resolve(path);
		const kept = withheld.find((w) => w === asked || below(w, asked));
		if (kept !== undefined) {
			// for a build, as for any link in it: where it leads is said too
			const to = grant.build === "stack" ? await paths.real(kept) : null;
			return {
				path: kept,
				foreign: true,
				...(to && to.path !== kept ? { target: to.path } : {}),
			};
		}
		const at = await paths.real(path);
		// not there yet: judged by the folder it would be made in
		const parent = at ? null : await paths.real(dirname(path));
		const real =
			at?.path ?? (parent ? join(parent.path, basename(path)) : null);
		if (real === null) return null;
		// what neod itself may not read is refused for another reason
		if (!(await paths.readable(at ? real : (parent as { path: string }).path)))
			return null;
		const given = rules.some(
			(rule) =>
				rule.kind !== "list" &&
				(real === rule.path || (rule.dir && below(rule.path, real))),
		);
		if (given) return null;
		const folder = [...grant.write, ...grant.read].find((f) => below(f, path));
		return folder
			? {
					path,
					below: relative(resolve(folder), resolve(path)),
					...(grant.build === "stack" ? { target: real } : {}),
				}
			: { path };
	};
}

/** Whether the limit of this call is why `path` cannot be opened. */
export const wallDenies = (
	path: string,
	env: Record<string, string>,
	grant: WallGrant,
	paths?: WallPaths,
	places?: WallPlaces,
): Promise<WallDenial | null> => wallJudge(env, grant, paths, places)(path);

/** Lines that say something else than what Compose or buildx could not open: a build step's own output, the daemon's answers. */
const NOT_THE_CLIENT =
	/^\s*(?:#\d+\s+)?\d+\.\d+\s|Error response from daemon|OCI runtime|connect to the Docker/i;
/** Go's words for a file it was not allowed to open. */
const REFUSED_OPEN =
	/\b(?:open|openat|stat|lstat|readlink|readdirent|opendir|fdopendir|mkdir|chdir|unlinkat|read|rename)\s+"?(\/(?:(?!: )[^\n"])*)"?:\s*permission denied/gi;

/** How much of a failed call's words is read for a refused path, and of one line: a compose file can make them any length. */
const SAID_BYTES = 16 * 1024;
const LINE_CHARS = 2000;

/** The last lines of what a call said, a long one as its beginning and its end. */
function lastLines(output: string): string[] {
	const half = LINE_CHARS / 2;
	const lines = output
		.slice(-64 * SAID_BYTES)
		.split("\n")
		// judged whole: the second half of a cut line would have lost the beginning that says whose words it is
		.filter((line) => !NOT_THE_CLIENT.test(line))
		.flatMap((line) =>
			line.length > LINE_CHARS
				? [line.slice(0, half), line.slice(-half)]
				: [line],
		);
	return lines.join("\n").slice(-SAID_BYTES).split("\n");
}

/** How long "this server cannot" is believed before it is asked again. */
const ASK_AGAIN_MS = 10 * 60_000;
/** A `setpriv` that failed for no known reason may work the next time. */
const ASK_AGAIN_FAILED_MS = 60_000;
const PROBE_TIMEOUT_MS = 10_000;

const firstLine = (text: string): string =>
	text
		.split("\n")
		.map((l) => l.trim())
		.find((l) => l.length > 0)
		?.slice(0, 200) ?? "no word from setpriv";

/** Why `setpriv` could not run a program under a rule list. */
function reasonOf(stderr: string): WallOffReason {
	if (/unrecognized option|unknown option|invalid option/i.test(stderr))
		return "old-tool";
	if (/operation not permitted/i.test(stderr)) return "sandbox";
	if (/landlock/i.test(stderr) && /^setpriv: /m.test(stderr)) return "kernel";
	return "failed";
}

export function createComposeWall(options: {
	exec: HostExec;
	mode?: WallMode;
	paths?: WallPaths;
	/** How long one look at a path may take (default 5 s), and one of a call that builds (30 s). */
	answerMs?: number;
	buildAnswerMs?: number;
	/** Where this server's stacks and their state are (`NEO_STACKS_ROOT`, `NEO_STACKS_STATE`). */
	stacksRoot?: string;
	stateRoot?: string;
	/** Folders never given as a whole besides the fixed ones. */
	never?: readonly string[];
	now?: () => number;
}): ComposeWall {
	const paths = limitedPaths(options.paths ?? diskPaths, options.answerMs);
	// for a build, which needs what it names: a share's disks get the time to wake
	const patient = limitedPaths(
		options.paths ?? diskPaths,
		options.buildAnswerMs ?? BUILD_ANSWER_MS,
	);
	const looksFor = (grant: WallGrant) => (grant.must ? patient : paths);
	const places = wallPlaces(options);
	const now = options.now ?? Date.now;
	let known: { state: WallState; at: number } | null = null;
	let asking: Promise<WallState> | null = null;

	/** Tried for real, in the process that will use it: its sandbox is part of the answer. */
	const probe = async (): Promise<WallState> => {
		const usr = ["--landlock-rule", `path-beneath:${WALL_RIGHTS.rx.dir}:/usr`];
		const read = (path: string) =>
			options.exec("setpriv", setprivArgs(usr, ["cat", path]), {
				env: dockerEnv(),
				timeoutMs: PROBE_TIMEOUT_MS,
			});
		let inside: Awaited<ReturnType<HostExec>>;
		try {
			inside = await read("/usr/lib/os-release");
		} catch (error) {
			if (
				error instanceof NeoError &&
				error.message === "setpriv is not installed"
			)
				return { on: false, why: "no-tool" };
			throw error;
		}
		if (inside.code !== 0)
			return {
				on: false,
				why: reasonOf(inside.stderr),
				detail: firstLine(inside.stderr),
			};
		const outside = await read("/etc/passwd");
		if (outside.code === 0) return { on: false, why: "no-effect" };
		if (!/permission denied/i.test(outside.stderr))
			throw new NeoError("UNAVAILABLE", firstLine(outside.stderr));
		return { on: true };
	};

	/** The first of `inputs` that is there and gets no rule. */
	const closedOf = async (
		inputs: readonly string[],
		env: Record<string, string>,
		grant: WallGrant,
		look: WallPaths,
	): Promise<WallDenial | null> => {
		const judge = wallJudge(env, grant, look, places);
		for (const path of inputs) {
			const at = await look.real(path);
			if (!at) continue;
			const found = await judge(path);
			if (found) return found;
			// what this user may not read at all arrives just as empty
			if (!(await look.readable(at.path))) return { path, unreadable: true };
		}
		return null;
	};

	return {
		async state() {
			if (options.mode === "off") return { on: false, why: "off" };
			if (
				known &&
				(known.state.on ||
					now() - known.at <
						(known.state.why === "failed" ? ASK_AGAIN_FAILED_MS : ASK_AGAIN_MS))
			)
				return known.state;
			asking ??= probe()
				.then((state) => {
					known = { state, at: now() };
					return state;
				})
				.finally(() => {
					asking = null;
				});
			return asking;
		},

		async command(args, env, grant) {
			const own = ownOf(env, grant);
			const look = looksFor(grant);
			// asked, and waited for, before anything is made of them
			for (const path of grant.must ?? []) {
				await look.real(path);
				if (look.silent?.(path))
					throw new WallError(
						"denied",
						`${path} did not answer within 30 seconds, so nothing was built. Is the server of that share reachable? Try again.`,
					);
			}
			for (const folder of grant.make ?? [])
				if (await mayMake(folder, grant.write, own, look, places))
					await look.make(folder);
			// buildx makes its state in it, and may not make the folder itself under the limit
			const config = env.DOCKER_CONFIG;
			if (config !== undefined && !(await look.real(config)))
				await look.make(config);
			// the builder sends what it may not open as empty, and the build succeeds: such a call is not started
			const closed = await closedOf(
				grant.must ?? [],
				env,
				{ ...grant, build: "stack" },
				look,
			);
			if (closed) throw wallDeniedError(closed, "stack");
			const { rules } = await rulesOf(env, grant, look, places);
			return {
				file: "setpriv",
				args: setprivArgs(ruleArgs(rules), ["docker", ...args]),
				// left out: the call goes without them
				silent: [...grant.write, ...grant.read].filter((path) =>
					look.silent?.(path),
				),
			};
		},

		async denied(output, env, grant, inputs = []) {
			const look = looksFor(grant);
			const judge = wallJudge(env, grant, look, places);
			for (const line of lastLines(output)) {
				for (const [, path] of line.matchAll(REFUSED_OPEN)) {
					const found = await judge(path as string);
					if (found) return found;
				}
			}
			// buildx says nothing of a folder it could not list: it sends an empty one, and the daemon misses a file in it
			return closedOf(inputs, env, grant, look);
		},
	};
}
