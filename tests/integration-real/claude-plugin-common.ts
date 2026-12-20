import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	container,
	install,
	ok,
	releaseTarball,
	removeNeo,
	root,
	runAsync,
} from "./helpers.js";

// What both claude-plugin test files share: a running claude-plugin-scenario.mjs (as neo, in the dev target) that the test
// can talk to, and a few commands as the login user.

export const NODE = "/opt/neo/node/bin/node";
/** The login user of the dev-target container (install/dev-target/Dockerfile): the one place that names it. */
export const LOGIN = "user";
export const HOME = `/home/${LOGIN}`;
export const STATE = `${HOME}/.local/state/neo/claude`;
export const MARKET = `${HOME}/.config/neo/claude-marketplace`;
export const INSTALLED_HOOK = `${MARKET}/neo/hooks/neo-event.sh`;

export const STUB_FIRST_LINES = "#!/bin/sh\n# neo-cv stub";

/** A stub claude that does what the CLI does to the files neo reads. Its first line after the shebang says what it is. */
export const STUB = `#!/bin/sh
# neo-cv stub
echo "$*" >>"$HOME/claude-calls.log"
case "$*" in
"plugin marketplace add"*)
	if [ -f "$HOME/.claude-market-known" ]; then exit 1; fi
	: >"$HOME/.claude-market-known"; exit 0;;
"plugin marketplace update"*) exit 0;;
"plugin marketplace remove"*) rm -f "$HOME/.claude-market-known"; exit 0;;
"plugin uninstall"*) rm -f "$HOME/.claude/plugins/installed_plugins.json"; exit 0;;
"plugin install neo@neo-os"*)
	v=$(sed -n 's/.*"version" *: *"\\([^"]*\\)".*/\\1/p' "$HOME/.config/neo/claude-marketplace/neo/.claude-plugin/plugin.json" | head -n 1)
	d="$HOME/.claude/plugins/cache/neo-os/neo/$v"
	rm -rf "$d"; mkdir -p "$d" "$HOME/.claude/plugins"
	cp -R "$HOME/.config/neo/claude-marketplace/neo/." "$d/"
	printf '{"version":2,"plugins":{"neo@neo-os":[{"scope":"user","installPath":"%s","version":"%s"}]}}' "$d" "$v" >"$HOME/.claude/plugins/installed_plugins.json"
	if [ ! -f "$HOME/.claude/settings.json" ]; then
		printf '{"enabledPlugins":{"neo@neo-os":true}}' >"$HOME/.claude/settings.json"; : >"$HOME/.claude-cv-settings"
	fi
	exit 0;;
esac
exit 0
`;

export const sleep = (ms: number) =>
	new Promise<void>((resolve) => setTimeout(resolve, ms));

export interface Running {
	/** Every CHECKPOINT name, EVENT line and MSG line so far (parsed, in order). */
	checkpoints: string[];
	lines: { kind: "EVENT" | "MSG"; value: Record<string, unknown> }[];
	/** Waits until the scenario stands at this checkpoint. */
	at(name: string, ms?: number): Promise<void>;
	/** Lets the scenario go on from its checkpoint. */
	go(): void;
	/** One line to the scenario's stdin (a command, once it reads them). */
	write(line: string): void;
	/** The RESULT line; rejects when the scenario ends without one. */
	done: Promise<Record<string, unknown>>;
	kill(): void;
}

/** Starts the scenario as neo inside the container. */
export function launch(
	script: string,
	args: string[],
	/** How long the scenario may run before it is killed. */
	limitMs = 170_000,
): Running {
	const child = spawn(
		"docker",
		[
			"exec",
			"-i",
			container,
			"runuser",
			"-u",
			"neo",
			"--",
			NODE,
			script,
			...args,
		],
		{ stdio: ["pipe", "pipe", "pipe"] },
	);
	const checkpoints: string[] = [];
	const lines: Running["lines"] = [];
	const waiting: { name: string; resolve: () => void }[] = [];
	let buffer = "";
	let err = "";
	let result: Record<string, unknown> | undefined;
	let ended = false;
	child.stderr.on("data", (d) => {
		err += d;
	});
	child.stdout.on("data", (d) => {
		buffer += d;
		let at = buffer.indexOf("\n");
		while (at >= 0) {
			const line = buffer.slice(0, at);
			buffer = buffer.slice(at + 1);
			at = buffer.indexOf("\n");
			if (line.startsWith("CHECKPOINT ")) {
				const name = line.slice(11).split(" ")[0] ?? "";
				checkpoints.push(name);
				for (const w of waiting.filter((x) => x.name === name)) w.resolve();
			} else if (line.startsWith("EVENT ") || line.startsWith("MSG ")) {
				const kind = line.startsWith("EVENT ") ? "EVENT" : "MSG";
				lines.push({ kind, value: JSON.parse(line.slice(kind.length + 1)) });
			} else if (line.startsWith("RESULT ")) {
				result = JSON.parse(line.slice(7));
			}
		}
	});
	const done = new Promise<Record<string, unknown>>((resolve, reject) => {
		const timer = setTimeout(() => {
			child.kill();
			reject(new Error(`scenario timed out\n${buffer}\n${err}`));
		}, limitMs);
		child.on("close", (code) => {
			ended = true;
			clearTimeout(timer);
			if (code !== 0 || !result)
				reject(new Error(`scenario failed (${code}): ${buffer}\n${err}`));
			else resolve(result);
		});
	});
	// a failure is reported where somebody waits for it
	done.catch(() => {});
	return {
		checkpoints,
		lines,
		at(name, ms = 60_000) {
			if (checkpoints.includes(name)) return Promise.resolve();
			return new Promise<void>((resolve, reject) => {
				const timer = setTimeout(
					() => reject(new Error(`no checkpoint ${name}\n${buffer}\n${err}`)),
					ms,
				);
				waiting.push({
					name,
					resolve: () => {
						clearTimeout(timer);
						resolve();
					},
				});
				done.catch((e) => {
					clearTimeout(timer);
					reject(e);
				});
			});
		},
		go() {
			if (!ended) child.stdin.write("go\n");
		},
		write(line) {
			if (!ended) child.stdin.write(`${line}\n`);
		},
		done,
		kill() {
			child.kill();
		},
	};
}

/** `sh -c <script>` as the login user, HOME set (docker exec does not set it from the passwd file for every image). */
export function asLogin(script: string, ms = 60_000) {
	return runAsync(["env", `HOME=${HOME}`, "sh", "-c", script], LOGIN, ms);
}

/** The container's clock in ms (the scenario's Date.now() is on the same clock). */
export async function containerNow(): Promise<number> {
	const r = await runAsync(["date", "+%s%3N"]);
	return Number(r.out.trim());
}

/** A hook input (what Claude Code writes to the hook's stdin), synthetic. */
export function hookInput(
	event: string,
	session: string,
	extra: Record<string, unknown> = {},
): string {
	return JSON.stringify({
		hook_event_name: event,
		session_id: session,
		cwd: "/work",
		transcript_path: `${HOME}/.claude/projects/-work/x.jsonl`,
		...extra,
	});
}

/**
 * Runs a neo-event.sh as the login user with this input; `after` is a shell fragment run right after it (to look at the spool
 * before neo's next drain). `start` is the container's clock in ms just before the hook ran.
 */
export async function fireHook(
	hook: string,
	input: string,
	after = "true",
): Promise<{ start: number; out: string }> {
	const r = await asLogin(
		`date +%s%3N; printf '%s' '${input.replaceAll("'", "'\\''")}' | ${hook}; ${after}`,
	);
	const [first, ...rest] = r.out.split("\n");
	return { start: Number(first), out: rest.join("\n") };
}

/**
 * Installs the release into the container (a fresh neo, as the other real-host tests do) and puts the repo files `copies`
 * ([path in the repo, path in the container]) under `remote`, readable and executable for neo and the login user.
 */
export function installRelease(
	remote: string,
	copies: readonly (readonly [string, string])[],
): void {
	const work = mkdtempSync(join(tmpdir(), "neo-cv-plugin-"));
	try {
		execFileSync("tar", ["-xzf", releaseTarball(), "-C", work]);
		removeNeo();
		ok(["mkdir", "-p", `${remote}/a`]);
		ok(["chmod", "755", remote]);
		execFileSync("docker", ["cp", `${work}/.`, `${container}:${remote}/a/`]);
		for (const [from, to] of copies) {
			execFileSync("docker", ["cp", join(root, from), `${container}:${to}`]);
			ok(["chmod", "755", to]);
		}
		ok(["chown", LOGIN, remote]);
		const r = install(`${remote}/a`);
		if (r.status !== 0)
			throw new Error(`the release did not install: ${r.err}\n${r.out}`);
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
}

/**
 * The real-Claude files of the plugin (claude-plugin, claude-mod-send) run Claude in tmux on socket `neo` and end by killing that tmux
 * server, because the tests assert the `.../neo` socket name that neo's own pane code reads. That is only safe in a THROW-AWAY
 * container where no neo is installed yet (an installed neo adopts and renames the sessions on its socket). They stop here when a
 * tmux server already answers on that socket.
 */
export async function assertThrowawayTmux() {
	const r = await asLogin("tmux -L neo list-sessions 2>/dev/null | wc -l");
	if (Number(r.out.trim()) > 0)
		throw new Error(
			"a tmux server with sessions already runs on socket `neo` in this container: this file kills it. Run it only in a fresh throw-away container (a dev-target container made for the purpose).",
		);
}
