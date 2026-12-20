import { spawn } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	asLogin,
	HOME,
	installRelease,
	LOGIN,
	launch,
	MARKET,
	type Running,
	STATE,
	STUB,
	STUB_FIRST_LINES,
	sleep,
} from "./claude-plugin-common.js";
import { container, removeNeo, run, skipRealHost } from "./helpers.js";

// The approval path on the real-host dev target, without Claude Code: neo's install puts the decision hook in the login user's
// marketplace, arming writes the arm file through the fixed script over the real ssh, the hook's socket on the machine reaches the
// ApprovalService through a real sshd reverse forward (a private unix socket on neo's side, never a TCP port), and the owner's
// answer comes back as the decision the hook prints. The hook runs as the login user with a synthetic hook input. The real
// Claude Code (which dialogs reach the hook, how long it waits) is in claude-approvals.real-claude.test.ts, opt-in.
//
// Run: NEO_DEV_TARGET=1 pnpm exec vitest run --project integration-real tests/integration-real/claude-approvals.test.ts

const remote = `/var/tmp/cv-approvals-${process.pid}`;
const SCRIPT = `${remote}/scenario.mjs`;
const HOOK = `${MARKET}/neo/hooks/neo-approve.sh`;
const T1 = "abcdefghij";
const T2 = "bcdefghijk";
const S1 = "00000000-0000-4000-8000-000000000001";
const S2 = "00000000-0000-4000-8000-000000000002";
const S3 = "00000000-0000-4000-8000-000000000003";
const ARM_DIR = `${STATE}/approve/arm`;

let realClaude = false;
let link: Running | undefined;

type Message = {
	requests: { id: string; state: string; tool: string; class: string }[];
	arm: unknown;
};
const messages = (terminal: string) =>
	(link?.lines ?? [])
		.filter((l) => l.kind === "EVENT" && l.value.terminal === terminal)
		.map((l) => l.value.message as Message | undefined)
		.filter((m): m is Message => m !== undefined);
const answered = (what: string) =>
	(link?.lines ?? []).filter((l) => l.value.answered === what);

async function until<T>(
	find: () => T | undefined | false,
	ms: number,
	what: string,
): Promise<T> {
	const end = Date.now() + ms;
	for (;;) {
		const found = find();
		if (found !== undefined && found !== false) return found;
		if (Date.now() > end) throw new Error(`never saw: ${what}`);
		await sleep(100);
	}
}

/** Waits for a new answer line of this kind (after `before` of them). */
const nextAnswer = (what: string, before: number) =>
	until(
		() => (answered(what).length > before ? answered(what)[before] : undefined),
		60_000,
		`an answer to ${what}`,
	);

const pendingOf = (terminal: string) =>
	messages(terminal)
		.at(-1)
		?.requests.find((r) => r.state === "pending");

const bash = (session: string, command = "echo hello") =>
	JSON.stringify({
		hook_event_name: "PermissionRequest",
		session_id: session,
		cwd: "/home/user/cv-scratch",
		transcript_path: "/home/user/.claude/projects/x/y.jsonl",
		tool_name: "Bash",
		tool_use_id: "toolu_approve",
		tool_input: { command },
		permission_mode: "default",
		permission_suggestions: [],
	});

interface Hook {
	out: Promise<{ code: number | null; stdout: string; ms: number }>;
}
/** The hook script as the login user, with this input on its stdin. */
function startHook(input: string, wait = 60): Hook {
	const started = Date.now();
	const child = spawn(
		"docker",
		[
			"exec",
			"-i",
			"-u",
			LOGIN,
			"-e",
			`HOME=${HOME}`,
			"-e",
			`NEO_APPROVE_WAIT=${wait}`,
			container,
			"sh",
			HOOK,
		],
		{ stdio: ["pipe", "pipe", "pipe"] },
	);
	let stdout = "";
	child.stdout.on("data", (d) => {
		stdout += d;
	});
	child.stderr.on("data", () => {});
	child.stdin.on("error", () => {});
	child.stdin.end(input);
	return {
		out: new Promise((resolve) =>
			child.on("close", (code) =>
				resolve({ code, stdout, ms: Date.now() - started }),
			),
		),
	};
}

const armFiles = async () =>
	(await asLogin(`ls -1 ${ARM_DIR} 2>/dev/null | sort`)).out
		.split("\n")
		.filter(Boolean);

async function ended(running: Running | undefined) {
	running?.write(JSON.stringify({ end: true }));
	await running?.done.catch(() => {});
}

describe.skipIf(skipRealHost)("the approval path on the dev target", () => {
	beforeAll(async () => {
		installRelease(remote, [
			["tests/integration-real/claude-approvals-scenario.mjs", SCRIPT],
		]);
		const found = await asLogin(
			'c=$(command -v claude 2>/dev/null); [ -n "$c" ] || { [ -e "$HOME/.local/bin/claude" ] && c="$HOME/.local/bin/claude"; }; echo "$c"',
		);
		const path = found.out.trim();
		if (path) {
			const first = await asLogin(`head -n 2 -- '${path}'`);
			realClaude = first.out.trimEnd() !== STUB_FIRST_LINES;
		}
		if (!realClaude) {
			const w = await asLogin(
				`mkdir -p "$HOME/.local/bin" && cat >"$HOME/.local/bin/claude" <<'STUB_END'\n${STUB}STUB_END\nchmod 755 "$HOME/.local/bin/claude"`,
			);
			expect(w.status, w.err).toBe(0);
		}
		if (!realClaude) {
			const r = await launch(SCRIPT, ["install"]).done;
			expect(r.failure).toBeNull();
			expect(r.state).toBe("installed");
		}
	}, 60 * 60_000);

	afterAll(async () => {
		await ended(link);
		await asLogin(
			[
				`rm -rf "$HOME/.config/neo/claude-marketplace" "$HOME/.local/state/neo/claude"`,
				`if head -n 2 "$HOME/.local/bin/claude" 2>/dev/null | grep -q '^# neo-cv stub$'; then`,
				`rm -f "$HOME/.local/bin/claude" "$HOME/claude-calls.log" "$HOME/.claude-market-known"`,
				`rm -rf "$HOME/.claude/plugins/cache/neo-os" "$HOME/.claude/plugins/installed_plugins.json"`,
				`[ -f "$HOME/.claude-cv-settings" ] && rm -f "$HOME/.claude/settings.json" "$HOME/.claude-cv-settings"`,
				"fi",
			].join("\n"),
		);
		run(["rm", "-rf", remote]);
		removeNeo();
	});

	it("arming writes the arm file 700/600 and opens approve.sock through the forward", async (ctx) => {
		if (realClaude)
			return ctx.skip("a real claude is installed in this container");
		link = launch(SCRIPT, ["link", `${T1}:${S1}`, `${T2}:${S2}`]);
		await link.at("linked", 90_000);
		link.write(JSON.stringify({ arm: "all", terminal: T1 }));
		const armed = await nextAnswer("arm", 0);
		expect(armed.value.refused).toBeUndefined();
		expect(await armFiles()).toEqual([S1]);
		const modes = await asLogin(
			[
				`stat -c '%a' ${STATE}/approve`,
				`stat -c '%a' ${ARM_DIR}`,
				`stat -c '%a' ${ARM_DIR}/${S1}`,
			].join("; "),
		);
		expect(modes.out.trim().split("\n")).toEqual(["700", "700", "600"]);
		// the link opens after the arm took hold of it; sshd makes the socket for the login user
		const end = Date.now() + 60_000;
		let socket = "";
		while (Date.now() < end) {
			socket = (
				await asLogin(
					`test -S ${STATE}/approve.sock && stat -c '%U %a' ${STATE}/approve.sock`,
				)
			).out.trim();
			if (socket) break;
			await sleep(500);
		}
		expect(socket).toBe(`${LOGIN} 600`);
	}, 180_000);

	it("a hook in the container reaches neo, gets the owner's answer and prints the decision", async (ctx) => {
		if (realClaude || !link) return ctx.skip("the link scenario did not run");
		const hook = startHook(bash(S1));
		const request = await until(() => pendingOf(T1), 60_000, "a pending card");
		expect(request).toMatchObject({ tool: "Bash", class: "critical" });
		link.write(
			JSON.stringify({
				terminal: T1,
				answer: { request: request.id, verdict: "allow" },
			}),
		);
		const result = await hook.out;
		expect(result.code).toBe(0);
		expect(JSON.parse(result.stdout).hookSpecificOutput.decision.behavior).toBe(
			"allow",
		);
		// a deny carries the owner's reason
		const second = startHook(bash(S1, "echo again"));
		const next = await until(
			() => {
				const found = pendingOf(T1);
				return found && found.id !== request.id ? found : undefined;
			},
			60_000,
			"a second pending card",
		);
		link.write(
			JSON.stringify({
				terminal: T1,
				answer: { request: next.id, verdict: "deny", message: "not now" },
			}),
		);
		const denied = JSON.parse((await second.out).stdout);
		expect(denied.hookSpecificOutput.decision).toMatchObject({
			behavior: "deny",
			message: "not now",
		});
	}, 180_000);

	it("a request for a session armed on another terminal session of the same machine is matched by its Claude session id only", async (ctx) => {
		if (realClaude || !link) return ctx.skip("the link scenario did not run");
		link.write(JSON.stringify({ arm: "all", terminal: T2 }));
		await nextAnswer("arm", 1);
		expect((await armFiles()).sort()).toEqual([S1, S2]);
		const before = messages(T1).at(-1)?.requests.length ?? 0;
		const hook = startHook(bash(S2, "echo second"));
		const request = await until(() => pendingOf(T2), 60_000, "a card on T2");
		expect(messages(T1).at(-1)?.requests.length ?? 0).toBe(before);
		link.write(
			JSON.stringify({
				terminal: T2,
				answer: { request: request.id, verdict: "deny" },
			}),
		);
		await hook.out;
		// a session nobody armed gets no card and the hook returns at once
		const stranger = await startHook(bash(S3)).out;
		expect(stranger.code).toBe(0);
		expect(stranger.stdout).toBe("");
		expect(stranger.ms).toBeLessThan(5_000);
	}, 180_000);

	it("neo stopping mid-request makes the hook fall through within 5 s", async (ctx) => {
		if (realClaude || !link) return ctx.skip("the link scenario did not run");
		const hook = startHook(bash(S1, "echo wait"), 120);
		await until(() => pendingOf(T1), 60_000, "a pending card");
		const stoppedAt = Date.now();
		link.write(JSON.stringify({ stop: true }));
		const result = await hook.out;
		expect(result.code).toBe(0);
		expect(result.stdout).toBe("");
		expect(Date.now() - stoppedAt).toBeLessThan(5_000);
		await ended(link);
		link = undefined;
	}, 180_000);

	it("a restart clears stale arm files on the first arm", async (ctx) => {
		if (realClaude)
			return ctx.skip("a real claude is installed in this container");
		// the files of the former neo are still there: S1 and S2
		expect((await armFiles()).sort()).toEqual([S1, S2]);
		link = launch(SCRIPT, ["link", `${T1}:${S3}`]);
		await link.at("linked", 90_000);
		link.write(JSON.stringify({ arm: "all", terminal: T1 }));
		const armed = await nextAnswer("arm", 0);
		expect(armed.value.refused).toBeUndefined();
		expect(await armFiles()).toEqual([S3]);
	}, 180_000);
});
