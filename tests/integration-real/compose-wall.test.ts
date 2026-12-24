import { execFileSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { jobUnitProperties } from "../../apps/server/src/jobs/systemd-runner.js";
import { composeArgv } from "../../packages/host/src/docker/compose.js";
import {
	DOCKER_CONFIG_DIR,
	dockerEnv,
} from "../../packages/host/src/docker/env.js";
import { sandboxUnit } from "../support/process-sources.js";
import {
	cleanupInnerDocker,
	ensureDockerHost,
	innerDocker,
	TEST_IMAGES,
} from "./docker-host.js";
import { container, ok, run, runAsync, skipRealHost } from "./helpers.js";

// What the process that runs Compose or a build can open when the kernel limits it (Landlock, set up by util-linux's
// `setpriv`) to one stack's folder and what it needs besides. Plain commands in the dev target, with the real docker, Compose and
// buildx: as `neo`, in a one-shot unit with the sandbox of neo.service, and in one with the sandbox of a job unit.
//
// Every line this file logs starts with `WALL` (grep the log for it). A call that fails inside the limit is run again without it
// and then with one more path at a time, so that one run names the path: `WALL NEEDS` lines. A needed path that does not hold one
// of the files the refusal cases try to open is kept for the calls after it, so that they can show what else is needed.
// The kernel is the one of the Docker host, not Debian 13's: the dev target is a container.

const MINUTES = 60_000;
const BUSYBOX = TEST_IMAGES.busybox?.tag ?? "busybox:1.37";
const REGISTRY_IMAGE = TEST_IMAGES.registry?.tag ?? "registry:3";

const WORK = "/var/lib/neo/compose-wall-test";
const SCRIPT = `${WORK}/call.sh`;
const STACK = "/srv/stacks/neo-t-wall";
const STATE = "/var/lib/neo/stacks/neo-t-wall";
const OTHER_STACK = "/srv/stacks/neo-t-wall-other";
const OTHER_STATE = "/var/lib/neo/stacks/neo-t-wall-other";
const SHARED = `${OTHER_STACK}/shared`;
const UNIT = "neo-wall-proof.service";
const OUT = "/var/log/neo-wall-proof.out";
const ERR = "/var/log/neo-wall-proof.err";

/** Files the test made itself (the first and the last) and neod's own settings: none of them may be opened. */
const OUTSIDE = [
	{ what: "a file in a neighbour folder", path: `${OTHER_STACK}/note.env` },
	{ what: "neod's settings file", path: "/etc/neo/neo.env" },
	{ what: "another stack's state file", path: `${OTHER_STATE}/frozen.env` },
];

// a registry with a login (the recipe of images.test.ts): htpasswd -nbB neo-t-user neo-t-registry-pass-77
const AUTH_REGISTRY = "neo-t-wall-registry";
const HOST = "localhost:5001";
const PRIVATE = `${HOST}/neo-test/wall:1`;
const USER = "neo-t-user";
const PASSWORD = "neo-t-registry-pass-77";
const HTPASSWD =
	"neo-t-user:$2y$05$wYGbfgF33Tdf7LOFHWeGguLrfB9ReTH3mFfJO3FTYuUwU/iE2AdhS";
const AUTH_DIR = "/var/tmp/neo-t-wall-auth";

type Kind = "ro" | "rx" | "rw";
interface Rule {
	kind: Kind;
	path: string;
}

/** What every call gets besides the folders of its stack. A path that is not there is left out. */
const FIXED: Rule[] = [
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
	].map((path): Rule => ({ kind: "ro", path })),
	{ kind: "rw", path: "/dev/null" },
];

/** Paths a run turned out to need beyond the list above. */
const learned: Rule[] = [];

/** The limit of one call: the fixed list, the stack's folder, its state folder (read) and the Docker settings of the call. */
const stackRules = (config = DOCKER_CONFIG_DIR, more: Rule[] = []): Rule[] => [
	...FIXED,
	{ kind: "rw", path: STACK },
	{ kind: "ro", path: STATE },
	{ kind: "rw", path: config },
	...more,
	...learned,
];

interface Call {
	argv: string[];
	/** Beyond the fixed environment of every docker call (`dockerEnv`). */
	env?: Record<string, string>;
	config?: string;
	/** bash lines that run before the limit is set; `$TMP` and `$LOGIN` are folders of this one call. */
	setup?: string[];
	/** The output is thrown away and only the error lines that say why a file was not opened are kept. */
	quiet?: boolean;
	/** Standard output goes to this file (opened outside the limit, as neod writes its frozen model). */
	to?: string;
}

interface Outcome {
	status: number;
	out: string;
	err: string;
}

/** A shell word; `$TMP` and `$LOGIN` stay variables of the script. */
const quote = (s: string): string =>
	s === "$TMP" || s === "$LOGIN" ? `"${s}"` : `'${s.replaceAll("'", "'\\''")}'`;

const NEW_TMP = "TMP=$(mktemp -d /tmp/neo-docker-XXXXXX) || exit 1";

// `setpriv --landlock-rule path-beneath:<access,...>:<path>` (util-linux 2.41, sys-utils/setpriv-landlock.c). A rule on
// anything but a folder may only carry the rights of a file, else the kernel refuses the rule.
const ALLOW = `rules=()
allow() {
	local kind=$1 path=$2 access
	[ -n "$path" ] && [ -e "$path" ] || return 0
	case $kind in
	ro) access=read-file; [ -d "$path" ] && access=$access,read-dir ;;
	rx) access=read-file,execute; [ -d "$path" ] && access=$access,read-dir ;;
	rw)
		access=read-file,write-file,truncate
		[ -d "$path" ] && access=$access,read-dir,make-dir,make-reg,make-sym,make-sock,make-fifo,remove-dir,remove-file,refer
		;;
	esac
	rules+=(--landlock-rule "path-beneath:$access:$path")
}`;

const head = (call: Call, rules: Rule[] | null): string[] => [
	"set -u",
	"TMP= LOGIN=",
	`trap 'rm -rf -- "$TMP" "$LOGIN"' EXIT`,
	...(call.setup ?? []),
	ALLOW,
	"cd /var/lib/neo || exit 1",
	...(rules ?? []).map((r) => `allow ${r.kind} ${quote(r.path)}`),
];

const commandLine = (call: Call, rules: Rule[] | null): string =>
	[
		"env -i",
		...Object.entries(
			dockerEnv(call.env ?? {}, {
				configDir: call.config ?? DOCKER_CONFIG_DIR,
			}),
		).map(([name, value]) => `${name}=${quote(value)}`),
		...(rules ? [`setpriv --landlock-access fs "\${rules[@]}" --`] : []),
		...call.argv.map(quote),
	].join(" ");

/** Writes a file into the target, readable by everyone. */
function put(path: string, text: string): void {
	execFileSync("docker", ["exec", "-i", container, "tee", path], {
		input: text,
		stdio: ["pipe", "ignore", "pipe"],
	});
	ok(["chmod", "0644", path]);
}

const folder = (path: string, group = "neo"): void => {
	ok(["install", "-d", "-m", "0750", "-o", "neo", "-g", group, path]);
};

type WayId = "plain" | "server" | "job";
interface Way {
	id: WayId;
	name: string;
	start(): Promise<Outcome>;
}

const unitOutput = async (status: number, why: string): Promise<Outcome> => {
	const out = (await runAsync(["cat", OUT])).out;
	const err = (await runAsync(["cat", ERR])).out;
	return { status, out, err: status === 0 ? err : `${err}\n${why}` };
};

let serverUnitReady = false;
let jobs = 0;

const WAYS: Way[] = [
	{
		id: "plain",
		name: "as neo",
		start: () => runAsync(["runuser", "-u", "neo", "--", "/bin/bash", SCRIPT]),
	},
	{
		id: "server",
		name: "in the sandbox of neo.service",
		start: async () => {
			if (!serverUnitReady) {
				const unit = sandboxUnit(ok(["systemctl", "cat", "neo.service"]), {
					execStart: `/bin/bash ${SCRIPT}`,
					stdout: OUT,
					stderr: ERR,
				})
					.replace(
						/^Description=.*$/m,
						"Description=compose wall proof: the sandbox of neo.service",
					)
					// one start per call, many within a few seconds
					.replace("[Unit]\n", "[Unit]\nStartLimitIntervalSec=0\n");
				put(`/etc/systemd/system/${UNIT}`, unit);
				ok(["systemctl", "daemon-reload"]);
				serverUnitReady = true;
			}
			await runAsync(["rm", "-f", OUT, ERR]);
			const r = await runAsync(["systemctl", "start", UNIT]);
			const why =
				r.status === 0
					? ""
					: `${r.err}\n${run(["journalctl", "-u", UNIT, "--no-pager", "-n", "15"]).out}`;
			return unitOutput(r.status, why);
		},
	},
	{
		id: "job",
		name: "in the sandbox of a job unit",
		start: async () => {
			jobs += 1;
			const id = `ctwall${String(jobs).padStart(6, "0")}`;
			await runAsync(["rm", "-f", OUT, ERR]);
			const r = await runAsync([
				"systemd-run",
				"--system",
				"--no-ask-password",
				"--quiet",
				"--collect",
				"--wait",
				`--unit=neo-job-${id}`,
				"--uid=neo",
				"--gid=neo",
				"--working-directory=/var/lib/neo",
				...jobUnitProperties(id, ["/var/lib/neo", STACK]),
				`--property=StandardOutput=truncate:${OUT}`,
				`--property=StandardError=truncate:${ERR}`,
				"--",
				"/bin/bash",
				SCRIPT,
			]);
			return unitOutput(r.status, r.err);
		},
	},
];

const REASON =
	/permission denied|operation not permitted|not found|no such file/i;

/** One call, behind `rules`, or without any limit when they are null. */
async function call(
	way: Way,
	what: Call,
	rules: Rule[] | null,
): Promise<Outcome> {
	const to = what.quiet ? " >/dev/null" : what.to ? ` >${quote(what.to)}` : "";
	put(
		SCRIPT,
		[
			...head(what, rules),
			`${commandLine(what, rules)}${to}`,
			`printf '\\n@@status %s\\n' "$?"`,
			"",
		].join("\n"),
	);
	const r = await way.start();
	const done = /\n@@status (\d+)\n$/.exec(r.out);
	let err = r.err;
	if (what.quiet) {
		const lines = err.split("\n").filter((l) => l.trim() !== "");
		const kept = lines.filter((l) => REASON.test(l));
		err = [
			...kept,
			`(${lines.length - kept.length} other lines withheld)`,
		].join("\n");
	}
	return {
		status: done ? Number(done[1]) : -1,
		out: done ? r.out.slice(0, done.index) : r.out,
		err,
	};
}

// ---- which path was missing ----

/** Added one at a time to a call that fails only inside the limit. */
const widenings = (what: Call): Rule[] => [
	{ kind: "ro", path: "/proc" },
	{ kind: "ro", path: "/sys" },
	{ kind: "ro", path: "/run" },
	{ kind: "ro", path: "/etc" },
	{ kind: "ro", path: "/var/lib/neo" },
	{ kind: "rw", path: "/var/lib/neo" },
	{ kind: "rw", path: "/tmp" },
	{ kind: "rw", path: "/dev" },
	{ kind: "rw", path: "/run" },
	{ kind: "rx", path: what.config ?? DOCKER_CONFIG_DIR },
	{ kind: "rx", path: STACK },
	{ kind: "rx", path: "/etc" },
	{ kind: "ro", path: "/var" },
	{ kind: "ro", path: "/opt" },
	{ kind: "ro", path: "/srv" },
	{ kind: "ro", path: "/home" },
];

const ruleText = (r: Rule) => `${r.kind} ${r.path}`;

/** Looking for a path costs many calls; a run in which much fails must still end inside the job's time limit. */
let searchLeftMs = 15 * MINUTES;

/** The smallest set of entries below `top.path` that still makes the call work (halving; `top` when only the whole does). */
async function narrow(
	top: Rule,
	passes: (rules: Rule[]) => Promise<boolean>,
	depth = 0,
): Promise<Rule[]> {
	if (run(["test", "-d", top.path]).status !== 0 || depth > 2) return [top];
	const entries = run(["ls", "-A", top.path])
		.out.split("\n")
		.filter((n) => n !== "" && !/^\d+$/.test(n))
		.filter((n) => !(top.path === "/etc" && n === "neo"))
		.map((n): Rule => ({ kind: top.kind, path: `${top.path}/${n}` }));
	let list = entries;
	if (list.length === 0 || !(await passes(list))) return [top];
	while (list.length > 1) {
		const half = list.slice(0, Math.ceil(list.length / 2));
		const rest = list.slice(half.length);
		if (await passes(half)) list = half;
		else if (await passes(rest)) list = rest;
		else break;
	}
	const [only] = list;
	if (list.length === 1 && only) return narrow(only, passes, depth + 1);
	return list.length > 8 ? [top] : list;
}

const holdsARefusedFile = (path: string) =>
	OUTSIDE.some((o) => o.path === path || o.path.startsWith(`${path}/`));

async function missingPath(
	way: Way,
	what: Call,
	rules: Rule[],
): Promise<string> {
	if (searchLeftMs <= 0) return "no time left to look for the path";
	const started = Date.now();
	try {
		const passes = async (more: Rule[]) =>
			(await call(way, what, [...rules, ...more])).status === 0;
		const all = widenings(what);
		let first: Rule | undefined;
		for (const extra of all)
			if (await passes([extra])) {
				first = extra;
				break;
			}
		if (!first) {
			if (!(await passes(all)))
				return "no added path makes it work: not (only) a path that is missing";
			let list = all;
			while (list.length > 1) {
				const half = list.slice(0, Math.ceil(list.length / 2));
				const rest = list.slice(half.length);
				if (await passes(half)) list = half;
				else if (await passes(rest)) list = rest;
				else break;
			}
			return `it works only with several of these together: ${list.map(ruleText).join(", ")}`;
		}
		const needed = await narrow(first, passes);
		const kept = needed.filter(
			(r) => r.path.startsWith("/") && !holdsARefusedFile(r.path),
		);
		learned.push(...kept);
		const text = `it works with ${needed.map(ruleText).join(", ")} added (found below ${ruleText(first)})`;
		console.log(
			`WALL NEEDS ${way.name}: ${text}${kept.length > 0 ? "; kept for the calls after this one" : ""}`,
		);
		return text;
	} finally {
		searchLeftMs -= Date.now() - started;
	}
}

// ---- what the run is on ----

const facts: Record<string, string> = {};
const where = () =>
	Object.entries(facts)
		.map(([k, v]) => `${k}: ${v}`)
		.join(" | ");

const tail = (text: string) => text.trim().split("\n").slice(-30).join("\n");

/**
 * A call that has to work inside the limit. A failure does not end the case: it is reported (with what the call does without the
 * limit, and which path was missing) and the case goes on.
 */
async function works(
	way: Way,
	label: string,
	what: Call,
	rules: Rule[],
): Promise<Outcome | null> {
	const r = await call(way, what, rules);
	// it is in the list: no call may say that it could not open it
	expect
		.soft(`${r.out}\n${r.err}`, `${way.name}, ${label}`)
		.not.toContain("/proc/cpuinfo");
	const denied = r.err
		.split("\n")
		.filter((l) => /permission denied|operation not permitted/i.test(l));
	if (r.status === 0) {
		for (const line of denied)
			console.log(`WALL note ${way.name}, ${label} worked but said: ${line}`);
		return r;
	}
	const free = await call(way, what, null);
	const why =
		free.status !== 0
			? `it fails without the limit too (${free.status}): ${tail(free.err)}`
			: /^setpriv: /m.test(r.err)
				? "setpriv could not set the limit; no path is looked for"
				: await missingPath(way, what, rules);
	const report = [
		`WALL FAILED ${way.name}, ${label}: exit ${r.status}`,
		`command: ${what.argv.join(" ")}`,
		tail(`${r.out}\n${r.err}`),
		why,
		where(),
	].join("\n");
	console.log(report);
	expect.soft(r.status, report).toBe(0);
	return null;
}

const project = (name: string, file: string, envFiles: string[] = []) => ({
	name,
	directory: STACK,
	files: [file],
	envFiles,
});

const projectContainers = (name: string, running = false): string[] =>
	run([
		"docker",
		"ps",
		"-q",
		...(running ? [] : ["-a"]),
		"--filter",
		`label=com.docker.compose.project=${name}`,
	])
		.out.split("\n")
		.filter(Boolean);

/** Takes a project away whatever the case left of it. */
const removeProject = (name: string): void => {
	const ids = projectContainers(name);
	if (ids.length > 0) run(["docker", "rm", "-f", "-v", ...ids]);
	run(["docker", "network", "rm", `${name}_default`]);
};

const inContainer = (name: string, args: string[]): string => {
	const [id] = projectContainers(name, true);
	if (!id) return "(no running container)";
	const r = run(["docker", "exec", id, ...args]);
	return r.status === 0 ? r.out.trim() : r.err.trim();
};

const service = (extra: string[]): string =>
	[
		"services:",
		"  web:",
		`    image: ${BUSYBOX}`,
		'    command: ["sleep", "600"]',
		"    stop_grace_period: 1s",
		"    labels:",
		'      neo.test: "1"',
		...extra,
		"",
	].join("\n");

let registryProblem = "the registry was not set up";
let mountedSecurityfs = false;

function setUpRegistry(): void {
	run(["docker", "rm", "-f", "-v", AUTH_REGISTRY]);
	ok(["mkdir", "-p", AUTH_DIR]);
	put(`${AUTH_DIR}/htpasswd`, `${HTPASSWD}\n`);
	innerDocker([
		"run",
		"-d",
		"--name",
		AUTH_REGISTRY,
		"--label",
		"neo.test=1",
		"--publish",
		"127.0.0.1:5001:5000",
		"--tmpfs",
		"/var/lib/registry",
		"-v",
		`${AUTH_DIR}:/auth:ro`,
		"-e",
		"REGISTRY_AUTH=htpasswd",
		"-e",
		"REGISTRY_AUTH_HTPASSWD_REALM=neo-test",
		"-e",
		"REGISTRY_AUTH_HTPASSWD_PATH=/auth/htpasswd",
		REGISTRY_IMAGE,
	]);
	for (let i = 0; ; i++) {
		const code = run([
			"curl",
			"-s",
			"-o",
			"/dev/null",
			"-w",
			"%{http_code}",
			`http://${HOST}/v2/`,
		]).out.trim();
		if (code === "401") break;
		if (i >= 60) throw new Error(`the registry at ${HOST} did not come up`);
		execFileSync("sleep", ["1"]);
	}
	innerDocker(["tag", BUSYBOX, PRIVATE]);
	ok([
		"bash",
		"-c",
		`printf %s '${PASSWORD}' | docker --config ${AUTH_DIR}/cfg login -u ${USER} --password-stdin ${HOST} && docker --config ${AUTH_DIR}/cfg push ${PRIVATE}`,
	]);
	innerDocker(["rmi", PRIVATE]);
}

function writeFixtures(): void {
	folder(WORK);
	for (const dir of [
		STACK,
		`${STACK}/inside`,
		`${STACK}/build`,
		OTHER_STACK,
		SHARED,
	])
		folder(dir, "neo-stacks");
	// /var/lib/neo/stacks is the installer's (stage 72) and stays as it is
	folder(STATE);
	folder(OTHER_STATE);

	put(`${STACK}/.env`, "GREETING=hello-from-the-folder\n");
	put(`${STACK}/app.env`, "APP=from-the-env-file\n");
	put(
		`${STACK}/compose.yaml`,
		service([
			"    env_file: ./app.env",
			"    environment:",
			`      GREETING: \${GREETING}`,
		]),
	);
	for (const [i, outside] of OUTSIDE.entries())
		put(
			`${STACK}/outside-${i}.yaml`,
			service([`    env_file: ${outside.path}`]),
		);
	// /etc/neo/neo.env is the installed one and is not written
	put(`${OTHER_STACK}/note.env`, "NOTE=neo-t-neighbour\n");
	put(`${OTHER_STATE}/frozen.env`, "NOTE=neo-t-other-state\n");

	put(`${STACK}/inside/note.txt`, "from-inside\n");
	put(`${SHARED}/note.txt`, "from-outside\n");
	put(`${SHARED}/secret.txt`, "shared-file\n");
	put(`${SHARED}/settings.txt`, "shared-settings\n");
	put(
		`${STACK}/life.yaml`,
		[
			service([
				"    volumes:",
				`      - ${SHARED}:/data:ro`,
				"      - ./inside:/local:ro",
				"    secrets: [shared]",
				"    configs: [settings]",
			]),
			"secrets:",
			"  shared:",
			`    file: ${SHARED}/secret.txt`,
			"configs:",
			"  settings:",
			`    file: ${SHARED}/settings.txt`,
			"",
		].join("\n"),
	);

	put(
		`${STACK}/build/Dockerfile`,
		`FROM ${BUSYBOX}\nLABEL neo.test=1\nCOPY file.txt /file.txt\nRUN true\n`,
	);
	put(
		`${STACK}/build.yaml`,
		[
			"services:",
			"  web:",
			"    build: ./build",
			"    image: neo-t-wall-web:1",
			'    command: ["sleep", "600"]',
			"    stop_grace_period: 1s",
			"    labels:",
			'      neo.test: "1"',
			"",
		].join("\n"),
	);
	put(
		`${STACK}/pull.yaml`,
		`services:\n  web:\n    image: ${PRIVATE}\n    labels:\n      neo.test: "1"\n`,
	);
}

function removeAll(): void {
	for (const way of WAYS)
		for (const part of ["life", "build", "frozen"])
			removeProject(`neo-t-wall-${way.id}-${part}`);
	run(["docker", "rm", "-f", "-v", AUTH_REGISTRY]);
	const images = run(["docker", "images", "-q", "--filter", "label=neo.test=1"])
		.out.split("\n")
		.filter(Boolean);
	run([
		"docker",
		"rmi",
		"-f",
		"neo-t-wall-web:1",
		"neo-t-wall-built:1",
		PRIVATE,
		...new Set(images),
	]);
	run(["systemctl", "reset-failed", UNIT]);
	run([
		"rm",
		"-rf",
		WORK,
		STACK,
		STATE,
		OTHER_STACK,
		OTHER_STATE,
		AUTH_DIR,
		OUT,
		ERR,
		`/etc/systemd/system/${UNIT}`,
	]);
	run(["systemctl", "daemon-reload"]);
}

describe.skipIf(skipRealHost)(
	"Compose limited to its stack's folder by the kernel",
	() => {
		beforeAll(() => {
			ensureDockerHost();
			cleanupInnerDocker();
			removeAll();
			let lsm = run(["cat", "/sys/kernel/security/lsm"]);
			if (lsm.status !== 0) {
				mountedSecurityfs =
					run([
						"mount",
						"-t",
						"securityfs",
						"securityfs",
						"/sys/kernel/security",
					]).status === 0;
				lsm = run(["cat", "/sys/kernel/security/lsm"]);
			}
			const version = (args: string[]) => {
				const r = run(args);
				return (r.out || r.err).trim().split("\n")[0] ?? "";
			};
			facts.kernel = version(["uname", "-r"]);
			facts.lsm = lsm.status === 0 ? lsm.out.trim() : lsm.err.trim();
			facts.setpriv = version(["setpriv", "--version"]);
			facts.systemd = version(["systemctl", "--version"]);
			facts.docker = version([
				"docker",
				"version",
				"--format",
				"{{.Server.Version}}",
			]);
			facts.compose = version(["docker", "compose", "version", "--short"]);
			facts.buildx = version(["docker", "buildx", "version"]);
			console.log(`WALL facts ${where()}`);
			writeFixtures();
			try {
				setUpRegistry();
				registryProblem = "";
			} catch (error) {
				registryProblem = String(error);
				console.log(`WALL the registry with a login: ${registryProblem}`);
			}
		}, 45 * MINUTES);

		afterAll(() => {
			console.log(
				`WALL paths needed beyond the list: ${learned.map(ruleText).join(", ") || "none found"}`,
			);
			removeAll();
			if (mountedSecurityfs) run(["umount", "/sys/kernel/security"]);
			cleanupInnerDocker();
		}, 10 * MINUTES);

		describe.each(WAYS)("$name", (way) => {
			const timeout = 20 * MINUTES;

			test(
				"1: the kernel has Landlock and setpriv limits what a program opens",
				async () => {
					expect.soft(facts.lsm?.split(","), where()).toContain("landlock");
					const usr: Rule[] = [{ kind: "rx", path: "/usr" }];
					const passwd = { argv: ["cat", "/etc/passwd"], quiet: true };
					const free = await call(way, passwd, null);
					expect.soft(free.status, `${free.err}\n${where()}`).toBe(0);
					await works(
						way,
						"a file in /usr",
						{ argv: ["cat", "/usr/lib/os-release"] },
						usr,
					);
					const limited = await call(way, passwd, usr);
					expect.soft(limited.status, `${limited.err}\n${where()}`).not.toBe(0);
					expect.soft(limited.err, where()).toMatch(/permission denied/i);
				},
				timeout,
			);

			// neo.service lets capset through for setpriv; this is what that must not change. The job units and a login as neo
			// have a full bounding set, so only this way is looked at.
			test.runIf(way.id === "server")(
				"1b: the unit holds no capability, and none can be added in it",
				async () => {
					const caps =
						"grep -E '^(Cap(Inh|Prm|Eff|Bnd|Amb)|NoNewPrivs):' /proc/self/status";
					const script = [
						caps,
						// an ambient one: setpriv goes on when the kernel does not raise it, so what follows is looked at
						`setpriv --ambient-caps=+chown -- ${caps}`,
						// an inheritable one: the kernel refuses it
						`setpriv --inh-caps=+chown -- ${caps}`,
						`echo "refused $?"`,
						// under a Landlock rule list, as Compose is started
						`setpriv --landlock-access fs:write-file -- ${caps}`,
						caps,
					].join("\n");
					const r = await call(way, { argv: ["bash", "-c", script] }, null);
					const report = `${r.out}\n${r.err}\n${where()}`;
					console.log(`WALL capabilities in neo.service's sandbox:\n${report}`);
					const lines = r.out.split("\n");
					const sets = lines.filter((l) => l.startsWith("Cap"));
					// before, under the rule list and after: five sets each (six with the ambient try)
					expect(sets.length, report).toBeGreaterThanOrEqual(15);
					for (const line of sets)
						expect.soft(line, report).toMatch(/:\s+0{16}$/);
					expect
						.soft(
							lines.filter((l) => l.startsWith("NoNewPrivs")),
							report,
						)
						.not.toContainEqual(expect.stringMatching(/0$/));
					expect.soft(r.out, report).toMatch(/^refused [1-9]/m);
					// its own capset went through ("activate"), the one that adds did not ("apply")
					expect.soft(r.err, report).toContain("apply capabilities");
					expect.soft(r.err, report).not.toContain("activate capabilities");
				},
				timeout,
			);

			test(
				"2: Compose reads the model of a stack in its own folder",
				async () => {
					const r = await works(
						way,
						"config",
						{
							argv: composeArgv(
								project("neo-t-wall-plain", `${STACK}/compose.yaml`, [
									`${STACK}/.env`,
								]),
								"config",
								["--format", "json"],
							),
						},
						stackRules(),
					);
					if (!r) return;
					const model = JSON.parse(r.out) as {
						services: { web: { environment: Record<string, string> } };
					};
					expect(model.services.web.environment).toMatchObject({
						GREETING: "hello-from-the-folder",
						APP: "from-the-env-file",
					});
				},
				timeout,
			);

			test(
				"3: a file outside the stack's folder cannot be opened",
				async () => {
					for (const [i, outside] of OUTSIDE.entries()) {
						const cat = { argv: ["cat", outside.path], quiet: true };
						const config = {
							argv: composeArgv(
								project("neo-t-wall-plain", `${STACK}/outside-${i}.yaml`),
								"config",
								["--format", "json"],
							),
							quiet: true,
						};
						for (const [reader, what] of [
							["cat", cat],
							["Compose", config],
						] as const) {
							const label = `${outside.what}, read by ${reader}`;
							// without the limit it opens: else the refusal would say nothing
							const free = await call(way, what, null);
							expect
								.soft(free.status, `${label}, without the limit: ${free.err}`)
								.toBe(0);
							const limited = await call(way, what, stackRules());
							const report = `${way.name}, ${label}: exit ${limited.status}\n${limited.err}\n${where()}`;
							expect.soft(limited.status, report).not.toBe(0);
							// refused for this path, not because of something else the call could not open
							expect.soft(limited.err, report).toMatch(/permission denied/i);
							expect.soft(limited.err, report).toContain(outside.path);
						}
					}
					const list = await call(
						way,
						{ argv: ["ls", OTHER_STACK], quiet: true },
						stackRules(),
					);
					expect.soft(list.err, where()).toMatch(/permission denied/i);
				},
				timeout,
			);

			test(
				"4: up, ps, stop, start and down work; files from outside still reach the container",
				async () => {
					const name = `neo-t-wall-${way.id}-life`;
					const compose = (verb: string, args: string[] = []): Call => ({
						argv: composeArgv(project(name, `${STACK}/life.yaml`), verb, args),
					});
					const step = (verb: string, args: string[] = []) =>
						works(way, verb, compose(verb, args), stackRules());
					try {
						const shared = await call(
							way,
							{ argv: ["cat", `${SHARED}/secret.txt`], quiet: true },
							stackRules(),
						);
						expect.soft(shared.err, where()).toMatch(/permission denied/i);
						const up = [
							"--detach",
							"--remove-orphans",
							"--pull",
							"never",
							"--wait",
							"--wait-timeout",
							"60",
						];
						// so that the verbs after a failed `up` are still tried
						if (!(await step("up", up)))
							await call(way, compose("up", up), null);
						expect
							.soft(
								[
									"/data/note.txt",
									"/local/note.txt",
									"/run/secrets/shared",
									"/settings",
								].map((path) => inContainer(name, ["cat", path])),
								where(),
							)
							.toEqual([
								"from-outside",
								"from-inside",
								"shared-file",
								"shared-settings",
							]);
						const ps = await step("ps", ["--all", "--quiet"]);
						if (ps) expect.soft(ps.out.trim()).toMatch(/^[a-f0-9]{12,64}$/);
						if (await step("stop"))
							expect.soft(projectContainers(name, true)).toEqual([]);
						if (await step("start"))
							expect.soft(projectContainers(name, true)).toHaveLength(1);
						if (await step("down"))
							expect.soft(projectContainers(name)).toEqual([]);
					} finally {
						removeProject(name);
					}
				},
				timeout,
			);

			test(
				"5: up --build and docker build work with new and with existing build state",
				async () => {
					const name = `neo-t-wall-${way.id}-build`;
					const fresh = `${WORK}/config-${way.id}`;
					run(["rm", "-rf", fresh]);
					folder(fresh);
					const states: [string, string][] = [
						["a new DOCKER_CONFIG", fresh],
						["the same one again", fresh],
						["the server's DOCKER_CONFIG", DOCKER_CONFIG_DIR],
					];
					try {
						for (const [state, config] of states) {
							const temp: Rule[] = [{ kind: "rw", path: "$TMP" }];
							const own = {
								config,
								setup: [NEW_TMP],
								env: { TMPDIR: "$TMP" },
							};
							const stamp = `${way.id} ${state} compose`;
							put(`${STACK}/build/file.txt`, `${stamp}\n`);
							const up = await works(
								way,
								`up --build with ${state}`,
								{
									...own,
									argv: composeArgv(
										project(name, `${STACK}/build.yaml`),
										"up",
										["--detach", "--pull", "never", "--build"],
									),
								},
								stackRules(config, temp),
							);
							if (up)
								expect
									.soft(inContainer(name, ["cat", "/file.txt"]))
									.toBe(stamp);
							removeProject(name);
							put(`${STACK}/build/file.txt`, `${way.id} ${state} build\n`);
							await works(
								way,
								`docker build with ${state}`,
								{
									...own,
									env: { ...own.env, DOCKER_BUILDKIT: "1" },
									argv: [
										"docker",
										"build",
										"--progress=plain",
										"--file",
										`${STACK}/build/Dockerfile`,
										"--tag",
										"neo-t-wall-built:1",
										"--",
										`${STACK}/build`,
									],
								},
								stackRules(config, temp),
							);
						}
					} finally {
						removeProject(name);
					}
				},
				timeout,
			);

			test(
				"6: a pull logs in with the login folder of the one call alone",
				async () => {
					expect(registryProblem).toBe("");
					const auth = Buffer.from(`${USER}:${PASSWORD}`).toString("base64");
					const pull = (login: string): Call => ({
						config: "$LOGIN",
						setup: [
							"LOGIN=$(mktemp -d /tmp/neo-docker-XXXXXX) || exit 1",
							`printf %s ${quote(login)} > "$LOGIN/config.json"`,
						],
						argv: composeArgv(
							project("neo-t-wall-plain", `${STACK}/pull.yaml`),
							"pull",
						),
					});
					// the shared DOCKER_CONFIG is left out, also when an earlier case needed something of it
					const rules = stackRules("$LOGIN").filter(
						(r) => !`${r.path}/`.startsWith(`${DOCKER_CONFIG_DIR}/`),
					);
					run(["docker", "rmi", PRIVATE]);
					// without the login the registry refuses, so the pull below used the login
					const none = await call(way, pull("{}"), rules);
					expect.soft(none.status, none.err).not.toBe(0);
					expect
						.soft(none.err, none.err)
						.toMatch(/unauthorized|denied|no basic auth/i);
					const login = JSON.stringify({ auths: { [HOST]: { auth } } });
					if (await works(way, "pull", pull(login), rules))
						expect
							.soft(run(["docker", "image", "inspect", PRIVATE]).status)
							.toBe(0);
					run(["docker", "rmi", PRIVATE]);
				},
				timeout,
			);

			test(
				"7: a frozen model written by `config --format json` starts without its env file",
				async () => {
					const name = `neo-t-wall-${way.id}-frozen`;
					const envFile = `${STACK}/frozen-${way.id}.env`;
					const frozen = `${STATE}/frozen-${way.id}.json`;
					const source = `${STACK}/frozen-${way.id}.yaml`;
					put(envFile, "APP=kept-in-the-model\n");
					put(source, service([`    env_file: ${envFile}`]));
					put(`${STATE}/frozen.env`, "");
					run(["rm", "-f", frozen]);
					try {
						const config: Call = {
							argv: composeArgv(project(name, source), "config", [
								"--format",
								"json",
							]),
							to: frozen,
						};
						// so that the start is still tried after a failed `config`
						if (!(await works(way, "config", config, stackRules())))
							await call(way, config, null);
						const text = ok(["cat", frozen]);
						const model = JSON.parse(text) as {
							services: { web: Record<string, unknown> };
						};
						expect(model.services.web).not.toHaveProperty("env_file");
						ok(["rm", "-f", envFile, source]);
						const up = await works(
							way,
							"up of the frozen model",
							{
								argv: composeArgv(
									project(name, frozen, [`${STATE}/frozen.env`]),
									"up",
									["--detach", "--pull", "never"],
								),
							},
							stackRules(),
						);
						if (up)
							expect(inContainer(name, ["printenv", "APP"])).toBe(
								"kept-in-the-model",
							);
					} finally {
						removeProject(name);
						run(["rm", "-f", frozen]);
					}
				},
				timeout,
			);

			test(
				"8: every file below /usr that neo can read, everyone can read",
				async () => {
					const r = await call(
						way,
						{
							argv: [
								"find",
								"/usr",
								"-xdev",
								"-type",
								"f",
								"-readable",
								"!",
								"-perm",
								"-004",
							],
						},
						null,
					);
					// only that it ran to its end: a folder neo may not list ends find with 1
					expect(r.status, r.err).toBeGreaterThanOrEqual(0);
					expect(r.out.trim().split("\n").slice(0, 20)).toEqual([""]);
				},
				timeout,
			);
		});

		test(
			"9: how long `config` takes with and without the limit, and what was refused (printed only)",
			async () => {
				const [plain] = WAYS as [Way];
				const config: Call = {
					argv: composeArgv(
						project("neo-t-wall-plain", `${STACK}/compose.yaml`, [
							`${STACK}/.env`,
						]),
						"config",
						["--format", "json"],
					),
				};
				for (const way of WAYS)
					for (const [label, rules] of [
						["without the limit", null],
						["with the limit", stackRules()],
					] as const) {
						put(
							SCRIPT,
							[
								...head(config, rules),
								"for n in 1 2 3 4 5; do",
								"	start=$(date +%s%N)",
								`	${commandLine(config, rules)} >/dev/null 2>&1`,
								"	code=$?",
								`	printf '%s:%s ' "$(( ($(date +%s%N) - start) / 1000000 ))" "$code"`,
								"done",
								"",
							].join("\n"),
						);
						const r = await way.start();
						console.log(
							`WALL time of config (ms:exit, five times), ${way.name}, ${label}: ${r.out.trim()}`,
						);
					}
				if (run(["which", "strace"]).status !== 0) {
					console.log(
						"WALL no strace in the dev target: refused opens that were not fatal are not listed (fatal ones are in the WALL FAILED and WALL NEEDS lines)",
					);
					return;
				}
				const trace = `${WORK}/strace.txt`;
				const rules = stackRules();
				put(
					SCRIPT,
					[
						...head(config, rules),
						`strace -f -qq -Z -e trace=openat,openat2 -o ${trace} ${commandLine(config, rules)} >/dev/null 2>&1`,
						"",
					].join("\n"),
				);
				await plain.start();
				const refused = run(["grep", "-E", "EACCES|EPERM", trace])
					.out.split("\n")
					.filter((l) => /"\/(proc|sys)\//.test(l));
				console.log(
					`WALL refused opens under /proc and /sys during config:\n${[...new Set(refused)].slice(0, 40).join("\n") || "none"}`,
				);
			},
			10 * MINUTES,
		);
	},
);
