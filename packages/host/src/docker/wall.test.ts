import { NeoError } from "@neo/shared/errors";
import { describe, expect, test } from "vitest";
import type { HostExec } from "../ports.js";
import { isWallError, wallDeniedError } from "./errors.js";
import {
	createComposeWall,
	limitedPaths,
	projectGrant,
	runsUnlimited,
	WALL_FIXED,
	WALL_RIGHTS,
	type WallGrant,
	type WallPaths,
	wallDenies,
	wallMode,
} from "./wall.js";

/**
 * A file system of names only: a key ending in "/" is a folder, a value is where a link leads. Parents of anything listed
 * exist. `secret` paths are ones neod itself may not read.
 */
function fakePaths(
	entries: Record<string, string | null>,
	secret: string[] = [],
): WallPaths & { made: string[] } {
	const folders = new Set<string>(["/"]);
	const files = new Set<string>();
	const links = new Map<string, string>();
	const addParents = (path: string) => {
		const parts = path.split("/").slice(1, -1);
		let at = "";
		for (const part of parts) {
			at += `/${part}`;
			folders.add(at);
		}
	};
	for (const [key, target] of Object.entries(entries)) {
		const path = key.replace(/(?<=.)\/$/, "");
		addParents(path);
		if (target !== null) links.set(path, target);
		else if (key.endsWith("/")) folders.add(path);
		else files.add(path);
	}
	const follow = (path: string): string => {
		let at = "";
		for (const part of path.split("/").slice(1)) {
			at += `/${part}`;
			const target = links.get(at);
			if (target !== undefined) at = follow(target);
		}
		return at || "/";
	};
	const made: string[] = [];
	return {
		made,
		async real(path) {
			const real = follow(path);
			if (folders.has(real)) return { path: real, dir: true };
			if (files.has(real)) return { path: real, dir: false };
			return null;
		},
		async readable(path) {
			return !secret.includes(path);
		},
		async make(path) {
			made.push(path);
			addParents(path);
			folders.add(path);
		},
	};
}

const STACK = "/srv/stacks/blog";
const STATE = "/var/lib/neo/stacks/s1";
const CONFIG = "/var/lib/neo/docker";

const host = (
	extra: Record<string, string | null> = {},
	secret: string[] = [],
) =>
	fakePaths(
		{
			"/usr/": null,
			"/etc/passwd": null,
			"/etc/ssl/certs/": null,
			"/dev/null": null,
			"/etc/neo/neo.env": null,
			[`${CONFIG}/`]: null,
			[`${STACK}/`]: null,
			[`${STACK}/compose.yaml`]: null,
			[`${STATE}/`]: null,
			[`${STATE}/stack.env`]: null,
			"/srv/stacks/other/note.env": null,
			...extra,
		},
		secret,
	);

const noExec: HostExec = async () => {
	throw new Error("unexpected exec");
};

const env = { DOCKER_CONFIG: CONFIG };
const grant: WallGrant = { write: [STACK], read: [STATE], own: [STATE] };

/** `access path` of every rule of a command, and the program after `--`. */
function parsed(args: string[]) {
	expect(args.slice(0, 2)).toEqual(["--landlock-access", "fs"]);
	const end = args.indexOf("--");
	const rules: string[] = [];
	for (let i = 2; i < end; i += 2) {
		expect(args[i]).toBe("--landlock-rule");
		const [, access, path] = /^path-beneath:([^:]+):(.*)$/s.exec(
			args[i + 1] as string,
		) as RegExpExecArray;
		rules.push(`${access} ${path}`);
	}
	return { rules, program: args.slice(end + 1) };
}

const commandFor = async (
	paths: WallPaths,
	g: WallGrant = grant,
	e: Record<string, string> = env,
	never?: string[],
) => {
	const wall = createComposeWall({
		exec: noExec,
		paths,
		...(never ? { never } : {}),
	});
	const cmd = await wall.command(["compose", "config"], e, g);
	expect(cmd.file).toBe("setpriv");
	return parsed(cmd.args);
};

const folderRights = (kind: keyof typeof WALL_RIGHTS) => WALL_RIGHTS[kind].dir;

describe("the rules of one call", () => {
	test("the rights are the ones proven in the dev target", () => {
		expect(WALL_RIGHTS).toEqual({
			ro: { file: "read-file", dir: "read-file,read-dir" },
			rx: { file: "read-file,execute", dir: "read-file,execute,read-dir" },
			rw: {
				file: "read-file,write-file,truncate",
				dir: "read-file,write-file,truncate,read-dir,make-dir,make-reg,make-sym,make-sock,make-fifo,remove-dir,remove-file,refer",
			},
		});
		expect(WALL_FIXED.map((r) => `${r.kind} ${r.path}`)).toEqual([
			"rx /usr",
			"ro /etc/ssl/certs",
			"ro /etc/docker/certs.d",
			"ro /etc/resolv.conf",
			"ro /etc/hosts",
			"ro /etc/nsswitch.conf",
			"ro /etc/gai.conf",
			"ro /etc/ld.so.cache",
			"ro /etc/passwd",
			"ro /etc/group",
			"ro /etc/localtime",
			"ro /dev/urandom",
			"ro /proc/cpuinfo",
			"rw /dev/null",
		]);
	});

	test("the fixed list, the stack's folder, its state folder to read and the Docker settings of the call", async () => {
		const { rules, program } = await commandFor(host());
		expect(program).toEqual(["docker", "compose", "config"]);
		// what is not there is left out: setpriv fails on a missing path
		expect(rules).toEqual([
			`${folderRights("rx")} /usr`,
			`${folderRights("ro")} /etc/ssl/certs`,
			"read-file /etc/passwd",
			"read-file,write-file,truncate /dev/null",
			`${folderRights("rw")} ${STACK}`,
			`${folderRights("rw")} ${CONFIG}`,
			`${folderRights("ro")} ${STATE}`,
		]);
		expect(rules.find((r) => r.endsWith(CONFIG))).not.toContain("execute");
	});

	test("a file named outside the folders gets a rule of its own; one written inside gets none, wherever it leads", async () => {
		const paths = host({
			"/tmp/neo-job/v-1/compose.yaml": null,
			// a link inside the stack's folder that leads out
			[`${STACK}/linked.env`]: "/srv/stacks/other/note.env",
			[`${STACK}/sub/`]: "/srv/stacks/other",
		});
		const { rules } = await commandFor(paths, {
			write: [STACK],
			own: [STATE],
			read: [
				STATE,
				"/tmp/neo-job/v-1/compose.yaml",
				`${STACK}/linked.env`,
				`${STACK}/sub/note.env`,
				`${STACK}/compose.yaml`,
				`${STATE}/stack.env`,
			],
		});
		expect(rules).toContain("read-file /tmp/neo-job/v-1/compose.yaml");
		expect(rules.join("\n")).not.toContain("/srv/stacks/other");
		expect(rules.join("\n")).not.toContain("linked.env");
		expect(rules.join("\n")).not.toContain("compose.yaml\n/srv");
		expect(rules.filter((r) => r.includes(STATE))).toEqual([
			`${folderRights("ro")} ${STATE}`,
		]);
	});

	test("a granted path is followed through its links", async () => {
		const paths = host({
			"/srv/apps/blog": "/mnt/neo/nas/apps/blog",
			"/mnt/neo/nas/apps/blog/": null,
		});
		const { rules } = await commandFor(paths, {
			write: ["/srv/apps/blog"],
			read: [],
		});
		expect(rules).toContain(`${folderRights("rw")} /mnt/neo/nas/apps/blog`);
	});

	test("paths with spaces, colons and commas are one argument each", async () => {
		const odd = "/srv/apps/a b:c,d";
		const { rules } = await commandFor(host({ [`${odd}/`]: null }), {
			write: [odd],
			read: [],
		});
		expect(rules).toContain(`${folderRights("rw")} ${odd}`);
	});

	test("the temporary folder of the call is written; a build cache is made first; a listed folder is only listed", async () => {
		const paths = host({ "/tmp/neo-docker-1/": null, "/srv/shared/": null });
		const { rules } = await commandFor(
			paths,
			{
				write: [STACK, "/srv/cache/blog"],
				read: [],
				make: ["/srv/cache/blog"],
				list: ["/srv/shared"],
			},
			{ ...env, TMPDIR: "/tmp/neo-docker-1" },
		);
		expect(paths.made).toEqual(["/srv/cache/blog"]);
		expect(rules).toContain(`${folderRights("rw")} /srv/cache/blog`);
		expect(rules).toContain(`${folderRights("rw")} /tmp/neo-docker-1`);
		expect(rules).toContain("read-dir /srv/shared");
		expect(rules).not.toContain(`${folderRights("rw")} /tmp`);
	});

	test("a folder that may not be given is not listed either, and the call still runs", async () => {
		const { rules } = await commandFor(host(), {
			...grant,
			list: ["/srv"],
		});
		expect(rules).not.toContain("read-dir /srv");
	});

	test("a Docker settings folder that is not there yet is made", async () => {
		const paths = host();
		await commandFor(paths, grant, { DOCKER_CONFIG: "/var/lib/neo/fresh" });
		expect(paths.made).toEqual(["/var/lib/neo/fresh"]);
	});

	test.each([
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
		"/etc/neo",
		"/etc/neo/neo.env",
		"/data/stacks-state",
	])("%s is never given, whoever asks", async (path) => {
		const paths = host({
			"/home/": null,
			"/root/": null,
			"/run/": null,
			"/tmp/": null,
			"/opt/": null,
			"/mnt/neo/": null,
			"/data/stacks-state/": null,
			"/srv/stacks/link": path,
		});
		for (const asked of [path, "/srv/stacks/link"]) {
			const error = await commandFor(paths, { write: [asked], read: [] }, env, [
				"/data/stacks-state",
			]).catch((e) => e);
			expect(isWallError(error)).toBe(true);
			expect(error.message).toBe(
				`neod could not limit what Compose may read, so it did not start it: ${path} holds more than one stack's files.`,
			);
		}
	});

	test("one stack's folder below a shared one is given", async () => {
		const { rules } = await commandFor(host());
		expect(rules).toContain(`${folderRights("rw")} ${STACK}`);
	});
});

describe("projectGrant", () => {
	const project = {
		name: "blog",
		directory: `${STACK}/deploy`,
		root: STACK,
		reads: [STATE],
		files: [`${STACK}/deploy/compose.yaml`],
		envFiles: [`${STATE}/stack.env`],
	};

	test("a git stack: the whole checkout is written, not only the compose file's folder", () => {
		expect(projectGrant(project)).toEqual({
			write: [STACK],
			read: [STATE, `${STACK}/deploy/compose.yaml`, `${STATE}/stack.env`],
			own: [STATE, `${STACK}/deploy/compose.yaml`, `${STATE}/stack.env`],
		});
	});

	test("without a root the project directory is the folder", () => {
		expect(
			projectGrant({ name: "n", directory: STACK, files: [], envFiles: [] }),
		).toEqual({ write: [STACK], read: [], own: [] });
	});
});

/** setpriv as a server answers the probe: `inside` for the file that is given, `outside` for the one that is not. */
function setpriv(
	inside: { code: number; stderr?: string } | Error,
	outside: { code: number; stderr?: string } | Error = {
		code: 1,
		stderr: "cat: /etc/passwd: Permission denied\n",
	},
) {
	const calls: string[][] = [];
	const exec: HostExec = async (file, args) => {
		expect(file).toBe("setpriv");
		calls.push(args);
		const answer = args.at(-1) === "/etc/passwd" ? outside : inside;
		if (answer instanceof Error) throw answer;
		return { stdout: "", stderr: "", ...answer };
	};
	return { exec, calls };
}

describe("whether this server can limit a call", () => {
	test("it can: one file is read with only /usr given, another is not", async () => {
		const { exec, calls } = setpriv({ code: 0 });
		const wall = createComposeWall({ exec });
		expect(await wall.state()).toEqual({ on: true });
		expect(await wall.state()).toEqual({ on: true });
		expect(calls).toHaveLength(2);
		expect(calls[0]).toEqual([
			"--landlock-access",
			"fs",
			"--landlock-rule",
			"path-beneath:read-file,execute,read-dir:/usr",
			"--",
			"cat",
			"/usr/lib/os-release",
		]);
	});

	test.each([
		[
			"old-tool",
			{ code: 1, stderr: "setpriv: unrecognized option '--landlock-access'\n" },
		],
		[
			"sandbox",
			{
				code: 127,
				stderr: "setpriv: activate capabilities: Operation not permitted\n",
			},
		],
		[
			"kernel",
			{
				code: 127,
				stderr:
					"setpriv: landlock_create_ruleset failed: Function not implemented\n",
			},
		],
		["failed", { code: 127, stderr: "setpriv: something else\n" }],
	])("%s", async (why, answer) => {
		const wall = createComposeWall({ exec: setpriv(answer).exec });
		expect(await wall.state()).toEqual({
			on: false,
			why,
			detail: answer.stderr.trim(),
		});
	});

	test("no setpriv, and a limit that limits nothing", async () => {
		const missing = setpriv(
			new NeoError("UNAVAILABLE", "setpriv is not installed"),
		);
		expect(await createComposeWall({ exec: missing.exec }).state()).toEqual({
			on: false,
			why: "no-tool",
		});
		const open = setpriv({ code: 0 }, { code: 0 });
		expect(await createComposeWall({ exec: open.exec }).state()).toEqual({
			on: false,
			why: "no-effect",
		});
	});

	test("an answer it cannot read is no answer: nothing is remembered", async () => {
		let fail = true;
		const exec: HostExec = async (_file, args) => {
			if (fail)
				throw new NeoError("UNAVAILABLE", "setpriv did not finish in time");
			return args.at(-1) === "/etc/passwd"
				? { code: 1, stdout: "", stderr: "cat: Permission denied" }
				: { code: 0, stdout: "", stderr: "" };
		};
		const wall = createComposeWall({ exec });
		await expect(wall.state()).rejects.toThrow(/did not finish/);
		fail = false;
		expect(await wall.state()).toEqual({ on: true });
	});

	test("'it cannot' is asked again after 10 minutes, 'it can' is not", async () => {
		let now = 0;
		const { exec, calls } = setpriv({
			code: 127,
			stderr: "setpriv: activate capabilities: Operation not permitted",
		});
		const wall = createComposeWall({ exec, now: () => now });
		await wall.state();
		now = 10 * 60_000 - 1;
		await wall.state();
		expect(calls).toHaveLength(1);
		now = 10 * 60_000;
		await wall.state();
		expect(calls).toHaveLength(2);
	});

	test("switched off: nothing is tried", async () => {
		expect(
			await createComposeWall({ exec: noExec, mode: "off" }).state(),
		).toEqual({ on: false, why: "off" });
	});

	test("only NEO_COMPOSE_WALL=off switches it off", () => {
		for (const value of ["off", " off ", '"off"', "'off'"])
			expect(wallMode({ NEO_COMPOSE_WALL: value })).toBe("off");
		for (const value of [undefined, "", "on", "OFF", "0", "no", "false"])
			expect(wallMode({ NEO_COMPOSE_WALL: value })).toBe("on");
	});

	test("a server that cannot do it runs Compose as before (the one place that decides)", () => {
		for (const why of ["off", "no-tool", "sandbox", "kernel"] as const)
			expect(runsUnlimited(why)).toBe(true);
	});
});

describe("when a call was refused", () => {
	const paths = host(
		{
			[`${STACK}/linked.env`]: "/srv/stacks/other/note.env",
			"/etc/shadow": null,
			"/srv/cache/": null,
		},
		["/etc/shadow"],
	);
	const wall = createComposeWall({ exec: noExec, paths });
	const denied = (output: string, g: WallGrant = grant) =>
		wall.denied(output, env, g);
	const open = (path: string) =>
		`env file ${path}: open ${path}: permission denied`;

	test("a file outside", async () => {
		expect(await denied(open("/srv/stacks/other/note.env"))).toEqual({
			path: "/srv/stacks/other/note.env",
		});
		expect(await denied(open("/etc/neo/neo.env"))).toEqual({
			path: "/etc/neo/neo.env",
		});
	});

	test("a path inside that leads out is named by where it is", async () => {
		const found = await denied(open(`${STACK}/linked.env`));
		expect(found).toEqual({
			path: `${STACK}/linked.env`,
			below: "linked.env",
		});
		const message = wallDeniedError(found as { path: string }).message;
		expect(message).toBe(
			"linked.env leads to a place outside this stack's folder. Put the file itself there.",
		);
		expect(message).not.toContain("other");
	});

	test("a stack's build through such a link: the link, where it leads and the way out", async () => {
		const found = await denied(open(`${STACK}/linked.env`), {
			...grant,
			build: "stack",
		});
		expect(found).toEqual({
			path: `${STACK}/linked.env`,
			below: "linked.env",
			target: "/srv/stacks/other/note.env",
		});
		expect(wallDeniedError(found as { path: string }, "stack").message).toBe(
			"The build follows a link: linked.env leads to /srv/stacks/other/note.env, which is outside this stack's folder. Put the files themselves into the stack's folder, or write /srv/stacks/other/note.env in the compose file's build section, then deploy.",
		);
		// a build of a folder names no target
		expect(
			await denied(open(`${STACK}/linked.env`), { ...grant, build: "folder" }),
		).toEqual({ path: `${STACK}/linked.env`, below: "linked.env" });
	});

	test("a file that is not there yet, in a folder outside", async () => {
		expect(await denied("mkdir /srv/cache/new: permission denied")).toEqual({
			path: "/srv/cache/new",
		});
	});

	test.each([
		["a file the call may read", open(`${STACK}/compose.yaml`)],
		["a file neod itself may not read", open("/etc/shadow")],
		["a file that is nowhere", open("/nowhere/at/all")],
		[
			"the daemon's answer",
			"Error response from daemon: open /etc/neo/neo.env: permission denied",
		],
		[
			"a program inside a build step",
			"#12 0.34 open /etc/neo/neo.env: permission denied",
		],
		[
			"the same program in the build's summary",
			"0.342 open /etc/neo/neo.env: permission denied",
		],
		[
			"the Docker socket",
			"permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock",
		],
		["another failure", "yaml: line 3: mapping values are not allowed"],
		["a container's own words", "cat: /etc/neo/neo.env: Permission denied"],
	])("%s is not laid at the limit's door", async (_what, output) => {
		expect(await denied(output)).toBeNull();
	});

	test("what a grant covers is not refused by it", async () => {
		expect(
			await wallDenies(
				"/srv/stacks/other/note.env",
				env,
				{ write: [], read: ["/srv/stacks/other"] },
				paths,
			),
		).toBeNull();
	});

	test("the words of a refusal", () => {
		const path = "/srv/x/y.env";
		expect(wallDeniedError({ path }).message).toBe(
			"Compose may read only this stack's own folder. It tried to open /srv/x/y.env, which is outside. Put the file into the stack's folder and change the path.",
		);
		expect(wallDeniedError({ path }, "stack").message).toBe(
			"The build tried to read /srv/x/y.env, which is outside this stack's folder and not one of the folders its build section names.",
		);
		expect(wallDeniedError({ path }, "folder").message).toBe(
			"The build tried to read /srv/x/y.env, which is outside the folder it is built from.",
		);
		expect(wallDeniedError({ path }).code).toBe("INVALID");
		expect(wallDeniedError({ path: "/a\u001b[31mb" }).message).not.toContain(
			"\u001b",
		);
	});
});

describe("what a link leads to, when it is neod's or another stack's", () => {
	const OTHER_STATE = "/var/lib/neo/stacks/s2";

	/** The rules of a call for a stack whose folder is a link to `target`. */
	const linkedFolder = async (target: string) => {
		const paths = host({
			[`${OTHER_STATE}/`]: null,
			"/var/lib/neo/jobs/": null,
			"/opt/neo/releases/": null,
			"/srv/stacks/other/": null,
			"/mnt/neo/nas/x/": null,
			"/srv/elsewhere/": null,
			"/srv/apps/blog": target,
		});
		const { rules } = await commandFor(paths, {
			write: ["/srv/apps/blog"],
			read: [STATE],
			own: [STATE],
		});
		return rules.join("\n");
	};

	test.each([
		OTHER_STATE,
		"/var/lib/neo/jobs",
		"/opt/neo/releases",
		"/srv/stacks/other",
	])("a stack folder that is a link to %s is not given", async (target) => {
		const rules = await linkedFolder(target);
		expect(rules).not.toContain(target);
		// what is neod's own of this stack still is, and the Docker settings of the call
		expect(rules).toContain(`${folderRights("ro")} ${STATE}`);
		expect(rules).toContain(`${folderRights("rw")} ${CONFIG}`);
	});

	test.each(["/mnt/neo/nas/x", "/srv/elsewhere"])(
		"a stack folder that is a link to %s is given",
		async (target) => {
			expect(await linkedFolder(target)).toContain(
				`${folderRights("rw")} ${target}`,
			);
		},
	);

	test("a stack's own folder below the stacks folder that is a link to another one is not given", async () => {
		const paths = host({
			[`${STACK}`]: "/srv/stacks/other",
			"/srv/stacks/other/": null,
		});
		const { rules } = await commandFor(paths);
		expect(rules.join("\n")).not.toContain("/srv/stacks/other");
	});

	test("a path of neod's that is only named, not marked as neod's own, is not given", async () => {
		const paths = host({ "/var/lib/neo/jobs/": null });
		const { rules } = await commandFor(paths, {
			write: [STACK],
			read: ["/var/lib/neo/jobs"],
		});
		expect(rules.join("\n")).not.toContain("/var/lib/neo/jobs");
	});

	test("a build cache is not made where it would be another stack's or neod's", async () => {
		const paths = host({
			"/srv/cache/": null,
			"/srv/away": "/var/lib/neo/jobs",
			"/srv/apps/beside": "/srv/stacks/other",
			"/srv/stacks/other/": null,
			"/var/lib/neo/jobs/": null,
		});
		await commandFor(paths, {
			...grant,
			make: ["/srv/cache/out", "/srv/away/out", "/srv/apps/beside/out"],
		});
		expect(paths.made).toEqual(["/srv/cache/out"]);
	});

	test("a folder that was not given is named when a call fails on it", async () => {
		const paths = host({ "/srv/apps/blog": "/srv/stacks/other" });
		const wall = createComposeWall({ exec: noExec, paths });
		const found = await wall.denied(
			"open /srv/apps/blog/compose.yaml: permission denied",
			env,
			{ write: ["/srv/apps/blog"], read: [] },
		);
		expect(found).toEqual({ path: "/srv/apps/blog", foreign: true });
		const { message } = wallDeniedError(found as { path: string });
		expect(message).toContain("/srv/apps/blog");
		expect(message).not.toContain("/srv/stacks");
	});
});

describe("what a build reads or writes, judged before it starts", () => {
	const build = (extra: string[]): WallGrant => ({
		...grant,
		read: [...grant.read, ...extra],
		must: extra,
	});

	test.each([
		["a link to a place that is not given", "/data/shared"],
		["a link to another stack's folder", "/srv/stacks/other"],
	])("%s in the stack's folder ends the call", async (_w, target) => {
		const paths = host({
			[`${STACK}/common`]: target,
			"/data/shared/": null,
			"/srv/stacks/other/": null,
		});
		await expect(commandFor(paths, build([`${STACK}/common`]))).rejects.toThrow(
			`The build follows a link: common leads to ${target}, which is outside this stack's folder.`,
		);
	});

	test("an outside folder that leads into another stack's: the link and where it leads", async () => {
		const paths = host({
			"/srv/apps/lib": "/srv/stacks/other",
			"/srv/stacks/other/": null,
		});
		await expect(commandFor(paths, build(["/srv/apps/lib"]))).rejects.toThrow(
			"/srv/apps/lib leads to /srv/stacks/other, which is among neod's own files or another stack's folder",
		);
	});

	test("one neod may not read at all ends the call too: it would arrive empty", async () => {
		const paths = host({ "/srv/apps/lib/": null }, ["/srv/apps/lib"]);
		await expect(commandFor(paths, build(["/srv/apps/lib"]))).rejects.toThrow(
			"neod may not read /srv/apps/lib",
		);
	});

	test("what is given, and what is not there, start the call", async () => {
		const paths = host({ "/srv/apps/lib/": null, [`${STACK}/app/`]: null });
		const { rules } = await commandFor(
			paths,
			build(["/srv/apps/lib", `${STACK}/app`, "/srv/apps/none"]),
		);
		expect(rules.join("\n")).toContain("/srv/apps/lib");
	});

	test("one that does not answer ends the call, after the longer wait", async () => {
		const paths = host({ "/mnt/neo/nas/lib/": null });
		const slow = (ms: number): WallPaths => ({
			...paths,
			real: async (path) => {
				if (path.startsWith("/mnt/neo/nas"))
					await new Promise((done) => setTimeout(done, ms));
				return paths.real(path);
			},
		});
		const call = (answersAfter: number) =>
			createComposeWall({
				exec: noExec,
				paths: slow(answersAfter),
				answerMs: 20,
				buildAnswerMs: 200,
			}).command(["compose", "up"], env, build(["/mnt/neo/nas/lib"]));
		// slower than a look, within a build's wait
		expect((await call(60)).args.join(" ")).toContain("/mnt/neo/nas/lib");
		await expect(call(60_000)).rejects.toThrow(
			"/mnt/neo/nas/lib did not answer within 30 seconds, so nothing was built.",
		);
	});

	test("a folder that does not answer, of a call that builds nothing, is named as left out", async () => {
		const paths = host();
		const wall = createComposeWall({
			exec: noExec,
			answerMs: 20,
			paths: {
				...paths,
				real: (path) =>
					path === STACK ? new Promise(() => {}) : paths.real(path),
			},
		});
		const command = await wall.command(["compose", "stop"], env, grant);
		expect(command.silent).toEqual([STACK]);
	});

	test("a cache folder written inside the stack's folder is not made where a link there leads out", async () => {
		const paths = host({
			[`${STACK}/out`]: "/data/shared",
			"/data/shared/": null,
		});
		await commandFor(paths, {
			...grant,
			make: [`${STACK}/out/cache`, `${STACK}/cache`],
		});
		expect(paths.made).toEqual([`${STACK}/cache`]);
	});

	test.each(["backups", "machines", "images"])(
		"a stack folder that is a link to neod's %s on a NAS is not given",
		async (part) => {
			const target = `/mnt/neo/nas/neo-host/${part}`;
			const paths = host({
				[`${target}/`]: null,
				"/srv/apps/blog": target,
			});
			const { rules } = await commandFor(paths, {
				write: ["/srv/apps/blog"],
				read: [],
			});
			expect(rules.join("\n")).not.toContain(target);
		},
	);

	test.each([
		["a stack of that name is its own", "/srv/stacks/backups", true],
		["a stack of another name is not", "/srv/stacks/blog", false],
		[
			"a link inside that stack's folder is not",
			"/srv/stacks/backups/x",
			false,
		],
	])(
		"a folder `backups` below a share's docker folder: %s",
		async (_w, folder, given) => {
			const target = "/mnt/neo/nas/docker/backups";
			const paths = host({ [`${target}/`]: null, [folder]: target });
			const { rules } = await commandFor(paths, { write: [folder], read: [] });
			expect(rules.join("\n").includes(target)).toBe(given);
		},
	);

	test("a folder to be made inside a moved stack folder named `backups` is made, not through a link there", async () => {
		const target = "/mnt/neo/nas/docker/backups";
		const paths = host({
			[`${target}/`]: null,
			"/srv/stacks/backups": target,
			[`${target}/out`]: target,
		});
		await commandFor(paths, {
			write: ["/srv/stacks/backups"],
			read: [],
			make: ["/srv/stacks/backups/cache", "/srv/stacks/backups/out/cache"],
		});
		expect(paths.made).toEqual(["/srv/stacks/backups/cache"]);
	});

	test("a long line of a build step is not Compose's refusal, also in its second half", async () => {
		const paths = host({ "/srv/x.env": null });
		const wall = createComposeWall({ exec: noExec, paths });
		const line = `#5 1.2 ${"x".repeat(5000)} open /srv/x.env: permission denied`;
		expect(await wall.denied(line, env, grant)).toBeNull();
	});
});

describe("looks that take too long, and words that are too long", () => {
	test("nothing below a path that did not answer is asked", async () => {
		const asked: string[] = [];
		const paths = limitedPaths(
			{
				real: (path) => {
					asked.push(path);
					return new Promise(() => {});
				},
				readable: async () => true,
				make: async () => {},
			},
			10,
		);
		expect(await paths.real("/mnt/neo/nas")).toBeNull();
		expect(await paths.real("/mnt/neo/nas")).toBeNull();
		expect(await paths.real("/mnt/neo/nas/stack")).toBeNull();
		expect(asked).toEqual(["/mnt/neo/nas"]);
	});

	test("a very long line is read in well under a second, and a refusal beside it is found", async () => {
		const wall = createComposeWall({ exec: noExec, paths: host() });
		const long = "open /".repeat(90_000);
		const started = Date.now();
		expect(
			await wall.denied(
				`open /srv/stacks/other/note.env: permission denied\n${long}`,
				env,
				grant,
			),
		).toEqual({ path: "/srv/stacks/other/note.env" });
		expect(
			await wall.denied(
				`${long}: open /srv/stacks/other/note.env: permission denied`,
				env,
				grant,
			),
		).toEqual({ path: "/srv/stacks/other/note.env" });
		expect(Date.now() - started).toBeLessThan(1000);
	});

	test("a setpriv that failed once is asked again after a minute", async () => {
		let now = 0;
		let code = 1;
		const wall = createComposeWall({
			exec: async (_file, args) =>
				args.at(-1) === "/etc/passwd"
					? { code: 1, stdout: "", stderr: "Permission denied" }
					: { code, stdout: "", stderr: code === 0 ? "" : "odd" },
			now: () => now,
		});
		expect(await wall.state()).toMatchObject({ on: false, why: "failed" });
		code = 0;
		now = 59_000;
		expect(await wall.state()).toMatchObject({ on: false });
		now = 60_000;
		expect(await wall.state()).toEqual({ on: true });
	});
});
