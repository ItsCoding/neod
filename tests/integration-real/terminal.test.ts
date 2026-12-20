import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	container,
	install,
	ok,
	releaseTarball,
	removeNeo,
	root,
	run,
	sh,
	skipRealHost,
} from "./helpers.js";
import { loginOnTarget } from "./vm-api.js";

// 1.10: the terminal as the installed neo.service serves it. Unlike terminal-ws.test.ts (createApp with the real driver
// in a script), this talks to the RUNNING service: owner login over tRPC, a session created over tRPC, WebSocket
// clients (terminal-ws-client.mjs, run in the container with the release's Node and `ws`) over loopback and over the
// container's own LAN address. The session must outlive a dropped socket, `systemctl restart neo` and the uninstaller.

const remote = `/var/tmp/neo-terminal-test-${process.pid}`;
const CLIENT = `${remote}/client.mjs`;
const NODE = "/opt/neo/node/bin/node";
const PASSWORD = "an owner password for the test";
const AUTH = "/home/user/.ssh/authorized_keys";
const SETUP_URL = /http:\/\/\S+\/setup\?token=([A-Za-z0-9_-]+)/;
const LOOPBACK_ORIGIN = "http://localhost:8080";
const DESKTOP = {
	id: "11111111-1111-4111-8111-111111111111",
	label: "Desktop",
	kind: "desktop",
};

const tmux = (...args: string[]) => run(["tmux", "-L", "neo", ...args], "user");
const hasSession = (id: string) =>
	tmux("has-session", "-t", `=neo-${id}`).status === 0;
const sleep = (seconds: number) =>
	execFileSync("sleep", [String(seconds)], { stdio: "ignore" });

function waitHealthy() {
	for (let i = 0; i < 60; i++) {
		if (
			run(["curl", "-fsS", "--max-time", "2", "http://127.0.0.1:8080/healthz"])
				.status === 0
		)
			return;
		sleep(1);
	}
	throw new Error("neo did not answer /healthz within 60 s");
}

interface Reply {
	status: number;
	headers: string;
	data: unknown;
}

/** One tRPC call on the loopback port, plain JSON as the web app sends it. */
function trpc(
	kind: "query" | "mutation",
	path: string,
	input: unknown,
	auth?: { cookie: string; csrf: string },
): Reply {
	const headers = [
		"-H",
		`origin: ${LOOPBACK_ORIGIN}`,
		...(auth
			? ["-H", `cookie: ${auth.cookie}`, "-H", `x-neo-csrf: ${auth.csrf}`]
			: []),
	];
	const args =
		kind === "query"
			? [
					`http://127.0.0.1:8080/trpc/${path}${input === undefined ? "" : `?input=${encodeURIComponent(JSON.stringify(input))}`}`,
				]
			: [
					"-X",
					"POST",
					"-H",
					"content-type: application/json",
					"-d",
					JSON.stringify(input ?? {}),
					`http://127.0.0.1:8080/trpc/${path}`,
				];
	const r = run(["curl", "-sS", "-i", "--max-time", "20", ...headers, ...args]);
	const [head = "", ...rest] = r.out.split("\r\n\r\n");
	const body = rest.join("\r\n\r\n");
	let data: unknown;
	try {
		data = (JSON.parse(body) as { result?: { data?: unknown } }).result?.data;
	} catch {
		data = undefined;
	}
	return {
		status: Number(/^HTTP\/\S+ (\d+)/.exec(head)?.[1]),
		headers: head,
		data,
	};
}

interface ClientOptions {
	/** Reach the service over this host (default: loopback). */
	host?: string;
	origin?: string;
	headers?: Record<string, string>;
	mode?: "controller" | "mirror";
	steps?: Array<Record<string, unknown>>;
	end?: "close" | "terminate";
}

interface ClientResult {
	opened: boolean;
	closeCode: number;
	hello: { role: string; sessionId: string; gapMs: number | null } | null;
	errors: string[];
	expected: boolean[];
	/** Clipboard frames in order: an entry's text, or the whole frame for history and cleared. */
	clipboard: Array<string | { t: string; history?: unknown }>;
	frameTypes: string[];
	/** The raw OSC 52 also reached the browser's terminal. */
	rawOsc52: boolean;
	text: string;
}

describe.skipIf(skipRealHost)("the terminal on the dev target", () => {
	let work = "";
	let auth = { cookie: "", csrf: "" };
	let id = "";
	let lanOrigin = "";

	const connect = (opts: ClientOptions = {}): ClientResult => {
		const query = `device=${DESKTOP.id}&label=${DESKTOP.label}&kind=${DESKTOP.kind}&mode=${opts.mode ?? "controller"}&cols=100&rows=30`;
		const r = run([
			NODE,
			CLIENT,
			JSON.stringify({
				url: `ws://${opts.host ?? "127.0.0.1"}:8080/ws/terminal/${id}?${query}`,
				origin: opts.origin ?? LOOPBACK_ORIGIN,
				cookie: auth.cookie,
				headers: opts.headers,
				steps: opts.steps ?? [],
				end: opts.end ?? "close",
			}),
		]);
		expect(r.status, r.err).toBe(0);
		return JSON.parse(r.out.trim().split("\n").pop() ?? "{}") as ClientResult;
	};

	const sessions = () =>
		trpc("query", "terminal.sessions.list", undefined, auth).data as Array<{
			id: string;
			state: string;
			controller: unknown;
			mirrors: unknown[];
		}>;

	beforeAll(() => {
		work = mkdtempSync(join(tmpdir(), "neo-terminal-test-"));
		execFileSync("tar", ["-xzf", releaseTarball(), "-C", work]);
		removeNeo();
		run(["tmux", "-L", "neo", "kill-server"], "user");
		ok(["mkdir", "-p", `${remote}/a`]);
		execFileSync("docker", ["cp", `${work}/.`, `${container}:${remote}/a/`]);
		execFileSync("docker", [
			"cp",
			join(root, "tests", "integration-real", "terminal-ws-client.mjs"),
			`${container}:${CLIENT}`,
		]);
		const r = install(`${remote}/a`);
		expect(r.status, r.err).toBe(0);
		const token = SETUP_URL.exec(r.out)?.[1];
		expect(token).toBeDefined();
		expect(
			trpc("mutation", "auth.setup", { token, password: PASSWORD }).status,
		).toBe(200);
		auth = loginOnTarget(PASSWORD);
		expect(auth.cookie).not.toBe("");
		expect(auth.csrf).not.toBe("");
		// The installer's first origin is the container's own LAN address.
		lanOrigin = sh("grep '^NEO_ORIGINS=' /etc/neo/neo.env")
			.trim()
			.slice("NEO_ORIGINS=".length)
			.split(",")[0] as string;
		expect(lanOrigin).toMatch(/^http:\/\/\d+\.\d+\.\d+\.\d+:8080$/);
	}, 60 * 60_000);

	afterAll(() => {
		rmSync(work, { recursive: true, force: true });
		tmux("kill-server");
		run(["rm", "-rf", remote]);
		removeNeo();
	}, 120_000);

	it("the service runs with the terminal on, and neo's ssh key is restricted as in 0b.4", () => {
		expect(sh("grep '^NEO_FEATURES=' /etc/neo/neo.env").trim()).toContain(
			",terminal,",
		);
		const lines = sh(`cat ${AUTH}`)
			.split("\n")
			.filter((l) => l.endsWith(" neo-terminal"));
		expect(lines).toHaveLength(1);
		expect(lines[0]).toMatch(
			/^from="127\.0\.0\.1,::1",restrict,pty,port-forwarding ssh-ed25519 [A-Za-z0-9+/]+=* neo-terminal$/,
		);
		expect(trpc("query", "terminal.targets.list", undefined, auth).status).toBe(
			200,
		);
	});

	it("a session made over tRPC takes input over the WebSocket and tmux holds it", () => {
		const created = trpc(
			"mutation",
			"terminal.sessions.create",
			{ target: "host", cwd: "/home/user" },
			auth,
		);
		expect(created.status, created.headers).toBe(200);
		id = (created.data as { id: string }).id;
		const r = connect({
			steps: [
				{ send: "echo first-$((20+22))\r" },
				{ expect: "first-42" },
				{ send: "printf '\\033[31mred\\033[0m\\n'\r" },
				{ wait: 500 },
			],
		});
		expect(r.hello).toMatchObject({ role: "controller", sessionId: id });
		expect(r.expected).toEqual([true]);
		expect(hasSession(id)).toBe(true);
	}, 120_000);

	it("a dropped socket (tab close) leaves the session running; a reconnect repaints it and keeps typing", () => {
		const dropped = connect({
			steps: [
				{ send: "echo before-drop-$((1+1))\r" },
				{ expect: "before-drop-2" },
			],
			end: "terminate",
		});
		expect(dropped.expected).toEqual([true]);
		// The server notices the closed socket and frees the controller.
		for (let i = 0; i < 20; i++) {
			const s = sessions().find((x) => x.id === id);
			if (s?.controller === null) break;
			sleep(0.5);
		}
		const listed = sessions().find((s) => s.id === id);
		expect(listed).toMatchObject({
			state: "running",
			controller: null,
			mirrors: [],
		});
		expect(hasSession(id)).toBe(true);

		const again = connect({
			steps: [
				{ expect: "first-42" },
				{ expect: "before-drop-2" },
				{ send: "echo after-drop-$((3+4))\r" },
				{ expect: "after-drop-7" },
			],
		});
		expect(again.hello?.role).toBe("controller");
		expect(typeof again.hello?.gapMs).toBe("number");
		expect(again.expected).toEqual([true, true, true]);
	}, 120_000);

	it("history over tRPC has the real output with its colours", () => {
		const h = trpc("query", "terminal.history", { id, lines: 200 }, auth);
		expect(h.status).toBe(200);
		const { text } = h.data as { text: string };
		expect(text).toContain("first-42");
		expect(text).toContain("after-drop-7");
		expect(text).toContain("\u001b[31mred");
	});

	it("the installed tmux config has set-clipboard external (never on: tmux would answer queries), and the server runs with it", () => {
		expect(
			sh(
				"grep -x 'set -g set-clipboard external' /usr/share/neo/tmux.conf",
			).trim(),
		).toBe("set -g set-clipboard external");
		expect(tmux("show", "-gv", "set-clipboard").out.trim()).toBe("external");
	});

	it("a copy made the way Claude Code makes it in tmux (tmux load-buffer -w -) arrives as a clipboard entry, and the stream still carries the OSC 52; a raw OSC 52 printed by a program is not forwarded by tmux", () => {
		const r = connect({
			steps: [
				{
					send: "printf '\\033]52;c;%s\\a' \"$(printf raw-printf | base64)\"; echo raw-sent\r",
				},
				{ expect: "raw-sent" },
				{ wait: 500 },
				{
					send: "printf hello-clip | tmux -L neo load-buffer -w -; echo osc-sent\r",
				},
				{ expectClip: "hello-clip" },
				{ expect: "osc-sent" },
			],
		});
		expect(r.expected).toEqual([true, true, true]);
		expect(r.clipboard).not.toContain("raw-printf");
		expect(r.rawOsc52).toBe(true);
		expect(r.frameTypes.slice(0, 2)).toEqual(["hello", "clipboard-history"]);
		expect(r.clipboard).toContain("hello-clip");
		// Over tRPC, and on the next attach (the history is on the server, for every device).
		const listed = trpc("query", "terminal.clipboard.list", { id }, auth);
		expect(listed.status).toBe(200);
		expect(
			(listed.data as { entries: Array<{ text: string }> }).entries.map(
				(e) => e.text,
			),
		).toEqual(["hello-clip"]);
		const mirror = connect({ mode: "mirror" });
		const history = mirror.clipboard[0] as {
			history: { entries: Array<{ text: string }> };
		};
		expect(history.history.entries.map((e) => e.text)).toEqual(["hello-clip"]);
	}, 120_000);

	it("a tmux copy (copy mode selection and set-buffer -w) reaches the server too", () => {
		const r = connect({
			steps: [
				{
					send: "echo SELECT-ME-NOW; tmux -L neo copy-mode; tmux -L neo send-keys -X search-backward SELECT-ME-NOW; tmux -L neo send-keys -X begin-selection; tmux -L neo send-keys -X end-of-line; tmux -L neo send-keys -X copy-selection-and-cancel\r",
				},
				{ expectClip: "SELECT-ME-NOW" },
				{ send: "tmux -L neo set-buffer -w tmux-buffer-copy\r" },
				{ expectClip: "tmux-buffer-copy" },
			],
		});
		expect(r.expected).toEqual([true, true]);
	}, 120_000);

	it("a read query (OSC 52 ?) gets no answer and makes no entry", () => {
		const entries = () =>
			(
				trpc("query", "terminal.clipboard.list", { id }, auth).data as {
					entries: unknown[];
				}
			).entries.length;
		const before = entries();
		const r = connect({
			steps: [
				{
					send: "printf '\\033]52;c;?\\a'; printf '\\033]52;;?\\033\\\\'; echo query-sent\r",
				},
				{ expect: "query-sent" },
				{ wait: 1000 },
			],
		});
		expect(r.expected).toEqual([true]);
		expect(r.clipboard.filter((c) => typeof c === "string")).toEqual([]);
		expect(entries()).toBe(before);
		// An answer would have been typed into the shell as the base64 of tmux's paste buffer (what `set-clipboard on` does:
		// tmux then answers a query from any program in the pane, even one over ssh, with its top buffer).
		expect(tmux("show-buffer").out).toBe("tmux-buffer-copy");
		const pane = tmux("capture-pane", "-p", "-J", "-t", `=neo-${id}:`).out;
		expect(pane).not.toContain(
			Buffer.from("tmux-buffer-copy").toString("base64"),
		);
		expect(pane).not.toContain(Buffer.from("hello-clip").toString("base64"));
	}, 120_000);

	it("clearing the history over tRPC empties it", () => {
		const cleared = trpc("mutation", "terminal.clipboard.clear", { id }, auth);
		expect(cleared.status).toBe(200);
		const after = trpc("query", "terminal.clipboard.list", { id }, auth)
			.data as { entries: unknown[] };
		expect(after.entries).toEqual([]);
	});

	it("the transport rule: loopback is accepted, plain HTTP from the LAN address is refused", () => {
		const lanHost = new URL(lanOrigin).hostname;
		const lan = connect({ host: lanHost, origin: lanOrigin });
		expect(lan.hello).toBeNull();
		expect(lan.closeCode).toBe(4403);
		// A forwarded-proto claim from a non-loopback peer changes nothing.
		const spoof = connect({
			host: lanHost,
			origin: lanOrigin,
			headers: { "x-forwarded-proto": "https" },
		});
		expect(spoof.hello).toBeNull();
		expect(spoof.closeCode).toBe(4403);
		const loopback = connect({ mode: "mirror" });
		expect(loopback.hello?.role).toBe("mirror");
	}, 120_000);

	it("survives systemctl restart neo: still listed as running, the tab reattaches to the same screen", () => {
		// A server that was started with something else (an older config, or `on` set by hand); neo sets it again on its
		// first attach.
		expect(tmux("set", "-g", "set-clipboard", "on").status).toBe(0);
		ok(["systemctl", "restart", "neo"]);
		waitHealthy();
		let listed = sessions().find((s) => s.id === id);
		for (let i = 0; i < 20 && listed?.state !== "running"; i++) {
			sleep(0.5);
			listed = sessions().find((s) => s.id === id);
		}
		expect(listed).toMatchObject({ state: "running", controller: null });
		expect(hasSession(id)).toBe(true);
		const r = connect({
			steps: [
				{ expect: "after-drop-7" },
				{ send: "echo after-restart-$((5+5))\r" },
				{ expect: "after-restart-10" },
			],
		});
		expect(r.hello?.role).toBe("controller");
		expect(r.expected).toEqual([true, true]);
		expect(tmux("show", "-gv", "set-clipboard").out.trim()).toBe("external");
	}, 240_000);

	it("survives the uninstaller, which lists it as left running", () => {
		const r = run(["bash", "/opt/neo/uninstall.sh"]);
		expect(r.status, r.err).toBe(0);
		expect(r.out).toMatch(/tmux sessions on the neo socket/);
		expect(r.out).toContain(`neo-${id}:`);
		expect(hasSession(id)).toBe(true);
		const shell = tmux(
			"send-keys",
			"-t",
			`=neo-${id}:`,
			"echo alive-$((6*7))",
			"Enter",
		);
		expect(shell.status, shell.err).toBe(0);
		sleep(1);
		expect(tmux("capture-pane", "-p", "-t", `=neo-${id}:`).out).toContain(
			"alive-42",
		);
	}, 240_000);
});
