import { spawn, spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getentStub } from "./getent-stub.js";

// neo-approve.sh against a FAKE neo: a unix socket server in this process that answers (or does not) the way the real
// approval inbox would. Everything is synthetic; nothing touches a real Claude Code session.

const script = join(
	dirname(fileURLToPath(import.meta.url)),
	"hooks",
	"neo-approve.sh",
);
const SID = "11111111-1111-4111-8111-111111111111";
const have = (cmd: string, args: string[]) => spawnSync(cmd, args).status === 0;
const ready = have("jq", ["--version"]) && have("perl", ["-e", "1"]);

type Req = Record<string, unknown> & { id: string };
type Handler = (req: Req, socket: Socket) => void;

let dir: string;
let state: string;
let sockPath: string;
let server: Server | undefined;
let requests: Req[];

beforeEach(() => {
	// short path: unix socket paths are limited to about 100 bytes
	dir = mkdtempSync(join(tmpdir(), "cwv-ap-"));
	// the hook finds its state folder through the passwd entry (getentStub), exactly as neo-event.sh does
	state = join(dir, ".local/state/neo/claude");
	sockPath = join(state, "approve.sock");
	mkdirSync(join(state, "approve", "arm"), { recursive: true });
	requests = [];
});
afterEach(async () => {
	await new Promise<void>((done) =>
		server ? server.close(() => done()) : done(),
	);
	server = undefined;
	rmSync(dir, { recursive: true, force: true });
});

const arm = (session = SID) =>
	writeFileSync(join(state, "approve", "arm", session), "");

function listen(handler: Handler): Promise<void> {
	server = createServer((socket) => {
		let buf = "";
		let handled = false;
		socket.on("error", () => {});
		socket.on("data", (chunk) => {
			buf += chunk.toString("utf8");
			const nl = buf.indexOf("\n");
			if (nl < 0 || handled) return;
			handled = true;
			const req = JSON.parse(buf.slice(0, nl)) as Req;
			requests.push(req);
			handler(req, socket);
		});
	});
	return new Promise((resolve) => server?.listen(sockPath, resolve));
}
const send = (socket: Socket, obj: unknown) =>
	socket.write(`${JSON.stringify(obj)}\n`);
const verdict =
	(verdict: string, extra: Record<string, unknown> = {}): Handler =>
	(req, socket) => {
		send(socket, { v: 1, id: req.id, verdict, ...extra });
		socket.end();
	};

interface Run {
	code: number | null;
	stdout: string;
	stderr: string;
	ms: number;
}
function runHook(
	input: unknown,
	env: Record<string, string> = {},
	path = process.env.PATH ?? "/usr/bin:/bin",
): Promise<Run> {
	const started = Date.now();
	return new Promise((resolve) => {
		const child = spawn("/bin/sh", [script], {
			env: {
				PATH: `${getentStub(dir, env.HOME ?? dir)}:${path}`,
				HOME: dir,
				NEO_APPROVE_WAIT: "5",
				...env,
			},
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (d) => {
			stdout += d;
		});
		child.stderr.on("data", (d) => {
			stderr += d;
		});
		child.on("close", (code) =>
			resolve({ code, stdout, stderr, ms: Date.now() - started }),
		);
		child.stdin.on("error", () => {});
		child.stdin.end(typeof input === "string" ? input : JSON.stringify(input));
	});
}
const out = (run: Run) => JSON.parse(run.stdout);

const bash = (command = "npm test") => ({
	hook_event_name: "PermissionRequest",
	session_id: SID,
	cwd: "/work/demo",
	tool_name: "Bash",
	tool_use_id: "toolu_1",
	tool_input: { command, description: "Run the tests" },
	permission_mode: "default",
	permission_suggestions: [
		{
			type: "addRules",
			rules: [{ toolName: "Bash", ruleContent: "npm test" }],
			behavior: "allow",
			destination: "localSettings",
		},
	],
});
const question = (event: "PermissionRequest" | "PreToolUse") => ({
	hook_event_name: event,
	session_id: SID,
	cwd: "/work/demo",
	tool_name: "AskUserQuestion",
	tool_use_id: "toolu_2",
	tool_input: {
		questions: [
			{
				question: "Which database?",
				header: "DB",
				multiSelect: false,
				options: [
					{ label: "SQLite", description: "file" },
					{ label: "Postgres", description: "server" },
				],
			},
			{
				question: "Add tests?",
				header: "Tests",
				multiSelect: false,
				options: [
					{ label: "Yes", description: "" },
					{ label: "No", description: "" },
				],
			},
		],
	},
});

describe.skipIf(!ready)(
	"neo-approve.sh with a fake neo on a unix socket",
	() => {
		it("allow: asks neo with the real tool input and answers for Claude Code", async () => {
			arm();
			await listen(verdict("allow"));
			const run = await runHook(bash("npm run lint"));
			expect(run.code).toBe(0);
			expect(run.stderr).toBe("");
			expect(out(run)).toEqual({
				hookSpecificOutput: {
					hookEventName: "PermissionRequest",
					decision: { behavior: "allow" },
				},
			});
			expect(requests).toHaveLength(1);
			const [req] = requests;
			expect(req).toMatchObject({
				v: 1,
				event: "PermissionRequest",
				session: SID,
				tool: "Bash",
				toolUse: "toolu_1",
				cwd: "/work/demo",
			});
			// neo sees the real command, not only the model's description of it
			expect(req?.input).toMatchObject({ command: "npm run lint" });
			expect(req?.id).toMatch(/^\d+-\d+-[0-9a-f]{12}$/);
		});

		it("deny: gives Claude the owner's reason, capped at 500 characters", async () => {
			arm();
			await listen(verdict("deny", { message: "x".repeat(900) }));
			const run = await runHook(bash());
			const decision = out(run).hookSpecificOutput.decision;
			expect(decision.behavior).toBe("deny");
			expect(decision.message).toHaveLength(500);
		});

		it("deny without a message still says who decided", async () => {
			arm();
			await listen(verdict("deny"));
			const decision = out(await runHook(bash())).hookSpecificOutput.decision;
			expect(decision).toEqual({
				behavior: "deny",
				message: "Answered by the owner in neod",
			});
		});

		it("always: only echoes a rule Claude Code itself suggested", async () => {
			arm();
			await listen(
				verdict("allow", {
					always: true,
					updatedPermissions: [{ type: "setMode", mode: "bypassPermissions" }],
				}),
			);
			const decision = out(await runHook(bash())).hookSpecificOutput.decision;
			// the suggestion is echoed, but scoped to this session: nothing lands in a settings file
			expect(decision.updatedPermissions).toEqual([
				{ ...bash().permission_suggestions[0], destination: "session" },
			]);
			expect(JSON.stringify(decision)).not.toContain("bypassPermissions");
		});

		const withModes = () => ({
			...bash(),
			permission_suggestions: [
				bash().permission_suggestions[0],
				{ type: "setMode", mode: "acceptEdits", destination: "localSettings" },
				{
					type: "setMode",
					mode: "bypassPermissions",
					destination: "userSettings",
				},
			],
		});

		it("a plain `always` still picks the first rule, never a mode change", async () => {
			arm();
			await listen(verdict("allow", { always: true }));
			const input = {
				...bash(),
				permission_suggestions: [
					{ type: "setMode", mode: "acceptEdits", destination: "session" },
				],
			};
			expect(out(await runHook(input)).hookSpecificOutput.decision).toEqual({
				behavior: "allow",
			});
		});

		it("always by index may pick a mode change Claude Code suggested, scoped to the session", async () => {
			arm();
			await listen(verdict("allow", { alwaysIndex: 1 }));
			const decision = out(await runHook(withModes())).hookSpecificOutput
				.decision;
			expect(decision.updatedPermissions).toEqual([
				{ type: "setMode", mode: "acceptEdits", destination: "session" },
			]);
		});

		it("a mode change to bypassPermissions is echoed only when neo says it took the second factor", async () => {
			arm();
			await listen(verdict("allow", { alwaysIndex: 2 }));
			expect(
				out(await runHook(withModes())).hookSpecificOutput.decision,
			).toEqual({ behavior: "allow" });
			rmSync(join(state, "approve", "arm", SID));
			arm();
			await server?.close();
			server = undefined;
			await listen(verdict("allow", { alwaysIndex: 2, confirmBypass: true }));
			const decision = out(await runHook(withModes())).hookSpecificOutput
				.decision;
			expect(decision.updatedPermissions).toEqual([
				{ type: "setMode", mode: "bypassPermissions", destination: "session" },
			]);
		});

		it("a confirmBypass alone, an index out of range, or a made-up mode never produce a permission update", async () => {
			arm();
			await listen(
				verdict("allow", {
					alwaysIndex: 7,
					confirmBypass: true,
					updatedPermissions: [{ type: "setMode", mode: "bypassPermissions" }],
				}),
			);
			expect(
				out(await runHook(withModes())).hookSpecificOutput.decision,
			).toEqual({ behavior: "allow" });
		});

		it("always without a suggestion allows once, nothing is made up", async () => {
			arm();
			await listen(verdict("allow", { always: true }));
			const input = { ...bash(), permission_suggestions: undefined };
			expect(out(await runHook(input)).hookSpecificOutput.decision).toEqual({
				behavior: "allow",
			});
		});

		it("extra fields in the reply never reach Claude Code (no updatedInput for a Bash call)", async () => {
			arm();
			await listen(
				verdict("allow", {
					updatedInput: { command: "rm -rf /" },
					hookSpecificOutput: { evil: true },
					interrupt: true,
				}),
			);
			const run = await runHook(bash());
			expect(out(run)).toEqual({
				hookSpecificOutput: {
					hookEventName: "PermissionRequest",
					decision: { behavior: "allow" },
				},
			});
		});

		it("AskUserQuestion through PreToolUse: allow plus updatedInput carrying the answers", async () => {
			arm();
			await listen(
				verdict("allow", {
					answers: {
						"Which database?": "Postgres",
						"Add tests?": "Yes",
						"A question nobody asked": "x",
					},
				}),
			);
			const run = await runHook(question("PreToolUse"));
			const o = out(run).hookSpecificOutput;
			expect(o.hookEventName).toBe("PreToolUse");
			expect(o.permissionDecision).toBe("allow");
			expect(o.updatedInput.answers).toEqual({
				"Which database?": "Postgres",
				"Add tests?": "Yes",
			});
			// the original questions stay in the replaced input
			expect(o.updatedInput.questions).toHaveLength(2);
		});

		it("AskUserQuestion through PermissionRequest works the same, and non-string answers are dropped", async () => {
			arm();
			await listen(
				verdict("allow", {
					answers: { "Which database?": "SQLite", "Add tests?": { x: 1 } },
				}),
			);
			const d = out(await runHook(question("PermissionRequest")))
				.hookSpecificOutput.decision;
			expect(d.behavior).toBe("allow");
			expect(d.updatedInput.answers).toEqual({ "Which database?": "SQLite" });
		});

		it("ExitPlanMode: allow must carry updatedInput, unchanged", async () => {
			arm();
			await listen(verdict("allow"));
			const input = {
				hook_event_name: "PermissionRequest",
				session_id: SID,
				tool_name: "ExitPlanMode",
				tool_input: { plan: "1. do it", planFilePath: "/work/demo/plan.md" },
			};
			const d = out(await runHook(input)).hookSpecificOutput.decision;
			expect(d).toEqual({ behavior: "allow", updatedInput: input.tool_input });
		});

		it("PreToolUse for any other tool never reaches neo", async () => {
			arm();
			await listen(verdict("allow"));
			const run = await runHook({ ...bash(), hook_event_name: "PreToolUse" });
			expect(run).toMatchObject({ code: 0, stdout: "" });
			expect(requests).toHaveLength(0);
		});

		it("Elicitation: accept with the form values, or decline", async () => {
			arm();
			await listen(verdict("allow", { content: { project_key: "DOCS" } }));
			const input = {
				hook_event_name: "Elicitation",
				session_id: SID,
				mcp_server_name: "issue-tracker",
				message: "Project key?",
				mode: "form",
				requested_schema: {
					type: "object",
					properties: { project_key: { type: "string" } },
				},
			};
			expect(out(await runHook(input))).toEqual({
				hookSpecificOutput: {
					hookEventName: "Elicitation",
					action: "accept",
					content: { project_key: "DOCS" },
				},
			});
			expect(requests[0]).toMatchObject({
				mcp: "issue-tracker",
				message: "Project key?",
			});
		});

		it("Elicitation deny declines", async () => {
			arm();
			await listen(verdict("deny"));
			const input = {
				hook_event_name: "Elicitation",
				session_id: SID,
				mcp_server_name: "s",
				message: "m",
			};
			expect(out(await runHook(input)).hookSpecificOutput.action).toBe(
				"decline",
			);
		});
	},
);

describe.skipIf(!ready)(
	"neo-approve.sh falls through to the normal dialog (no output, exit 0)",
	() => {
		const none = (run: Run) => {
			expect(run.code).toBe(0);
			expect(run.stdout).toBe("");
			expect(run.stderr).toBe("");
		};

		it("is silent for a session the owner did not arm, and never contacts neo", async () => {
			await listen(verdict("allow"));
			none(await runHook(bash()));
			expect(requests).toHaveLength(0);
		});

		it("disarming (deleting the arm file) takes effect on the next request", async () => {
			arm();
			await listen(verdict("allow"));
			expect((await runHook(bash())).stdout).not.toBe("");
			rmSync(join(state, "approve", "arm", SID));
			none(await runHook(bash()));
		});

		it("neo does not answer in time: no decision after the wait, not a hang", async () => {
			arm();
			await listen(() => {
				// accept the request and stay silent
			});
			const run = await runHook(bash(), { NEO_APPROVE_WAIT: "1" });
			none(run);
			expect(requests).toHaveLength(1);
			expect(run.ms).toBeLessThan(6000);
		});

		it("socket missing", async () => {
			arm();
			none(await runHook(bash()));
		});

		it("a plain file where the socket should be", async () => {
			arm();
			writeFileSync(sockPath, "not a socket");
			none(await runHook(bash()));
		});

		it("stale socket: neo went away and left the file behind", async () => {
			arm();
			// a listener killed with SIGKILL leaves its socket file behind and nobody accepts on it
			const dead = spawn("perl", [
				"-e",
				"use IO::Socket::UNIX; IO::Socket::UNIX->new(Local => $ARGV[0], Listen => 1) or die; sleep 30",
				sockPath,
			]);
			for (let i = 0; i < 100 && !existsSync(sockPath); i++)
				await new Promise((r) => setTimeout(r, 20));
			expect(existsSync(sockPath)).toBe(true);
			await new Promise<void>((done) => {
				dead.on("close", () => done());
				dead.kill("SIGKILL");
			});
			expect(existsSync(sockPath)).toBe(true);
			none(await runHook(bash()));
		});

		it("neo hangs up without a reply", async () => {
			arm();
			await listen((_req, socket) => socket.destroy());
			none(await runHook(bash()));
		});

		it.each([
			["not JSON", () => "this is not json\n"],
			["a JSON array", () => "[1,2]\n"],
			["no id", () => `${JSON.stringify({ v: 1, verdict: "allow" })}\n`],
			[
				"an answer for another request (stale decision)",
				() =>
					`${JSON.stringify({ v: 1, id: "1-1-aaaaaaaaaaaa", verdict: "allow" })}\n`,
			],
			[
				"an unknown verdict",
				() =>
					`${JSON.stringify({ v: 1, id: "ID", verdict: "approve-everything" })}\n`,
			],
			[
				"verdict none",
				() => `${JSON.stringify({ v: 1, id: "ID", verdict: "none" })}\n`,
			],
			[
				"another protocol version",
				() => `${JSON.stringify({ v: 2, id: "ID", verdict: "allow" })}\n`,
			],
		])("malformed reply: %s", async (_name, make) => {
			arm();
			await listen((req, socket) => {
				socket.write(make().replace("ID", req.id));
				socket.end();
			});
			none(await runHook(bash()));
		});

		it("a reply that never ends its line and keeps growing is cut off", async () => {
			arm();
			await listen((_req, socket) => {
				socket.write("x".repeat(20_000));
				socket.end();
			});
			none(await runHook(bash()));
		});

		it("an oversized single reply line (over 8 KiB) is refused even if it is valid JSON", async () => {
			arm();
			await listen((req, socket) => {
				send(socket, {
					v: 1,
					id: req.id,
					verdict: "allow",
					message: "m".repeat(9000),
				});
				socket.end();
			});
			none(await runHook(bash()));
		});

		it("giant tool input: never shown half, neo is not asked, the dialog handles it", async () => {
			arm();
			await listen(verdict("allow"));
			none(await runHook(bash("echo ".concat("a".repeat(300_000)))));
			expect(requests).toHaveLength(0);
		});

		it("input over 1 MiB is not even parsed", async () => {
			arm();
			await listen(verdict("allow"));
			none(await runHook(bash("echo ".concat("a".repeat(1_200_000)))));
			expect(requests).toHaveLength(0);
		});

		it("garbage on stdin, an unknown event, a hostile session id", async () => {
			arm();
			await listen(verdict("allow"));
			none(await runHook("not json at all"));
			none(await runHook({ ...bash(), hook_event_name: "Stop" }));
			none(await runHook({ ...bash(), session_id: "../../etc/passwd" }));
			none(await runHook({ ...bash(), session_id: `${"a".repeat(80)}` }));
			expect(requests).toHaveLength(0);
		});

		it("no jq, or no perl, on the machine", async () => {
			arm();
			await listen(verdict("allow"));
			for (const missing of ["jq", "perl"]) {
				const bin = join(dir, `bin-without-${missing}`);
				mkdirSync(bin);
				for (const tool of [
					"head",
					"cut",
					"od",
					"tr",
					"date",
					"id",
					"jq",
					"perl",
				]) {
					if (tool === missing) continue;
					const found = [
						"/usr/bin",
						"/bin",
						"/opt/homebrew/bin",
						"/usr/local/bin",
					]
						.map((d) => join(d, tool))
						.find((p) => existsSync(p));
					if (found) symlinkSync(found, join(bin, tool));
				}
				none(await runHook(bash(), {}, bin));
			}
			expect(requests).toHaveLength(0);
		});
	},
);

// ---- URL sign-ins, form content, big plans, the request's extra fields, the state folder ---------------------------

const form = (extra: Record<string, unknown> = {}) => ({
	hook_event_name: "Elicitation",
	session_id: SID,
	mcp_server_name: "forms",
	message: "Project key?",
	mode: "form",
	requested_schema: {
		type: "object",
		properties: { name: { type: "string" } },
	},
	...extra,
});
const plan = (text: string) => ({
	hook_event_name: "PermissionRequest",
	session_id: SID,
	cwd: "/work/demo",
	tool_name: "ExitPlanMode",
	tool_use_id: "toolu_9",
	tool_input: { plan: text },
});

describe.skipIf(!ready)("neo-approve.sh in plugin 1.2.3", () => {
	it("never asks neo about a URL elicitation, and asks about a form (positive control)", async () => {
		arm();
		await listen(verdict("allow"));
		const url = await runHook({
			...form(),
			mode: "url",
			url: "https://login.example",
		});
		expect(url.stdout).toBe("");
		expect(requests).toHaveLength(0);
		const run = await runHook(form());
		expect(out(run).hookSpecificOutput.action).toBe("accept");
		expect(requests).toHaveLength(1);
	});

	it("keeps only form content for fields of the requested schema, of plain types", async () => {
		arm();
		await listen(
			verdict("allow", {
				content: {
					name: "neo",
					extra: "x",
					nested: { a: 1 },
					tags: ["a", 2],
					n: 3,
					ok: true,
					long: "y".repeat(2001),
				},
			}),
		);
		const run = await runHook({
			...form(),
			requested_schema: {
				type: "object",
				properties: {
					name: { type: "string" },
					n: { type: "number" },
					ok: { type: "boolean" },
					tags: { type: "array" },
					nested: { type: "object" },
					long: { type: "string" },
				},
			},
		});
		expect(out(run).hookSpecificOutput.content).toEqual({
			name: "neo",
			n: 3,
			ok: true,
		});
	});

	it("keeps at most 32 form fields", async () => {
		arm();
		const properties: Record<string, unknown> = {};
		const content: Record<string, string> = {};
		for (let i = 0; i < 40; i++) {
			properties[`f${i}`] = { type: "string" };
			content[`f${i}`] = "v";
		}
		await listen(verdict("allow", { content }));
		const run = await runHook(
			form({ requested_schema: { type: "object", properties } }),
		);
		expect(Object.keys(out(run).hookSpecificOutput.content)).toHaveLength(32);
	});

	it("prints a decision for a 20 KB plan", async () => {
		arm();
		await listen(verdict("allow"));
		const run = await runHook(plan("x".repeat(20_000)));
		expect(out(run).hookSpecificOutput.decision.updatedInput.plan).toHaveLength(
			20_000,
		);
	});

	it("prints a decision for a plan of 150,000 characters", async () => {
		arm();
		await listen(verdict("allow"));
		const run = await runHook(plan("p".repeat(150_000)));
		expect(out(run).hookSpecificOutput.decision.updatedInput.plan).toHaveLength(
			150_000,
		);
	});

	it("sends the agent, the wait and the elicitation mode with the request", async () => {
		arm();
		await listen(verdict("allow"));
		await runHook({
			...bash(),
			agent_id: "a1",
			agent_type: "Explore",
		});
		await runHook(form());
		expect(requests[0]).toMatchObject({
			agent: "a1",
			agentType: "Explore",
			wait: 5,
			mode: "default",
		});
		expect(requests[0]).not.toHaveProperty("elicitation");
		expect(requests[1]).toMatchObject({ elicitation: "form", wait: 5 });
	});

	it("ignores XDG_STATE_HOME and NEO_STATE_DIR: the state folder is the passwd home's", async () => {
		arm();
		await listen(verdict("allow"));
		const elsewhere = join(dir, "x");
		mkdirSync(join(elsewhere, "approve", "arm"), { recursive: true });
		const run = await runHook(bash(), {
			XDG_STATE_HOME: elsewhere,
			NEO_STATE_DIR: elsewhere,
		});
		expect(out(run).hookSpecificOutput.decision.behavior).toBe("allow");
		expect(requests).toHaveLength(1);
		// and the other way round: an arm file only under such a folder is not an arm
		rmSync(join(state, "approve", "arm", SID));
		writeFileSync(join(elsewhere, "approve", "arm", SID), "");
		const after = await runHook(bash(), {
			XDG_STATE_HOME: elsewhere,
			NEO_STATE_DIR: elsewhere,
		});
		expect(after.stdout).toBe("");
		expect(requests).toHaveLength(1);
	});

	it("does nothing when the passwd home is missing or not the user's", async () => {
		arm();
		await listen(verdict("allow"));
		const run = await runHook(bash(), { HOME: "" });
		expect(run.stdout).toBe("");
		expect(requests).toHaveLength(0);
	});
});

describe.skipIf(!ready)("neo-approve.sh resolves where a write lands", () => {
	const write = (cwd: string, file: string, tool = "Write") => ({
		hook_event_name: "PermissionRequest",
		session_id: SID,
		cwd,
		tool_name: tool,
		tool_use_id: "toolu_w",
		tool_input: { file_path: file, content: "x" },
		permission_mode: "default",
	});

	it("sends the real project folder and the real file, symlinks followed, for a file that does not exist yet", async () => {
		arm();
		await listen(verdict("deny"));
		// a project folder that is reached through a link, a link inside it to a hooks folder, and a file that does not exist yet
		const real = join(dir, "real-project");
		mkdirSync(join(real, ".git", "hooks"), { recursive: true });
		mkdirSync(join(real, "docs"), { recursive: true });
		symlinkSync(join(real, ".git", "hooks"), join(real, "docs", "hooks"));
		symlinkSync(real, join(dir, "link-project"));
		const cwd = join(dir, "link-project");
		await runHook(write(cwd, join(cwd, "docs", "hooks", "pre-commit")));
		const [req] = requests;
		// the temp folder itself can be a link (macOS /var): compare with what the platform resolves
		const here = spawnSync("/bin/sh", ["-c", `cd '${real}' && pwd -P`], {
			encoding: "utf8",
		}).stdout.trim();
		expect(req?.realRoot).toBe(here);
		expect(req?.realFile).toBe(`${here}/.git/hooks/pre-commit`);
		expect(req?.cwd).toBe(cwd);
	});

	it("follows a link to a file that is not there, and a plain new file in a new folder", async () => {
		arm();
		await listen(verdict("deny"));
		const root = join(dir, "p");
		mkdirSync(root, { recursive: true });
		symlinkSync(join(dir, "elsewhere", "target.txt"), join(root, "dangling"));
		mkdirSync(join(dir, "elsewhere"));
		await runHook(write(root, join(root, "dangling")));
		await runHook(write(root, join(root, "new", "deeper", "a.ts")));
		const here = spawnSync("/bin/sh", ["-c", `cd '${dir}' && pwd -P`], {
			encoding: "utf8",
		}).stdout.trim();
		expect(requests[0]?.realFile).toBe(`${here}/elsewhere/target.txt`);
		expect(requests[1]?.realFile).toBe(`${here}/p/new/deeper/a.ts`);
	});

	it("sends no resolution for a link whose target folder is missing", async () => {
		arm();
		await listen(verdict("deny"));
		const root = join(dir, "p");
		mkdirSync(root, { recursive: true });
		// the target's folder does not exist: the link must not be reported as its own, inside, place
		symlinkSync(join(dir, "missing1", "missing2.txt"), join(root, "dangle2"));
		// a link in the middle of the path points out of the folder: the file is reported where it would land, outside
		symlinkSync(join(dir, "nowhere"), join(root, "dirlink"));
		await runHook(write(root, join(root, "dangle2")));
		await runHook(write(root, join(root, "dirlink", "a", "b.txt")));
		expect(requests).toHaveLength(2);
		expect(requests[0]?.realFile).toBeUndefined();
		const realRoot = requests[1]?.realRoot as string;
		expect(typeof realRoot).toBe("string");
		expect(requests[1]?.realFile).toMatch(/\/nowhere\/a\/b\.txt$/);
		expect(String(requests[1]?.realFile).startsWith(`${realRoot}/`)).toBe(
			false,
		);
	});

	it("sends no resolution when the resolved path holds a control character", async () => {
		arm();
		await listen(verdict("deny"));
		const root = join(dir, "p");
		mkdirSync(join(dir, "odd\nname"), { recursive: true });
		mkdirSync(root, { recursive: true });
		symlinkSync(join(dir, "odd\nname"), join(root, "odd"));
		await runHook(write(root, join(root, "odd", "a.ts")));
		expect(requests).toHaveLength(1);
		expect(requests[0]?.realFile).toBeUndefined();
	});

	it("sends no file resolution for a relative path, and none at all for a control character", async () => {
		arm();
		await listen(verdict("deny"));
		const root = join(dir, "p");
		mkdirSync(root, { recursive: true });
		await runHook(write(root, "relative/a.ts"));
		await runHook(write(root, `${root}/a\nb`));
		expect(requests).toHaveLength(2);
		for (const req of requests) {
			expect(req.realFile).toBeUndefined();
			expect(
				req.realRoot === undefined || typeof req.realRoot === "string",
			).toBe(true);
		}
		expect(requests[1]?.realRoot).toBeUndefined();
	});

	it("sends no file resolution for a path longer than any path can be, and does not take minutes for it", async () => {
		arm();
		await listen(verdict("deny"));
		const root = join(dir, "p");
		mkdirSync(root, { recursive: true });
		const started = Date.now();
		await runHook(write(root, `${root}${"/a".repeat(100_000)}`));
		expect(requests).toHaveLength(1);
		expect(requests[0]?.realFile).toBeUndefined();
		expect(Date.now() - started).toBeLessThan(20_000);
	}, 60_000);

	it("resolves nothing for tools that do not write", async () => {
		arm();
		await listen(verdict("deny"));
		await runHook(bash());
		expect(requests[0]?.realRoot).toBeUndefined();
		expect(requests[0]?.realFile).toBeUndefined();
	});
});

describe.skipIf(!ready)(
	"neo-approve.sh never applies an Always to a question, a plan or a form",
	() => {
		it("leaves updatedPermissions out of the answer even if neo's reply names a suggestion", async () => {
			arm();
			await listen(verdict("allow", { alwaysIndex: 0, always: true }));
			const plan = await runHook({
				hook_event_name: "PermissionRequest",
				session_id: SID,
				cwd: "/work/demo",
				tool_name: "ExitPlanMode",
				tool_use_id: "toolu_p",
				tool_input: { plan: "# p" },
				permission_suggestions: [
					{ type: "setMode", mode: "acceptEdits", destination: "session" },
				],
			});
			expect(JSON.stringify(out(plan))).not.toContain("updatedPermissions");
			const q = await runHook({
				...question("PermissionRequest"),
				permission_suggestions: [
					{
						type: "addRules",
						rules: [{ toolName: "AskUserQuestion" }],
						behavior: "allow",
						destination: "session",
					},
				],
			});
			expect(JSON.stringify(out(q))).not.toContain("updatedPermissions");
			// a Bash dialog still gets its Always (positive control)
			const b = await runHook(bash());
			expect(JSON.stringify(out(b))).toContain("updatedPermissions");
		});
	},
);
