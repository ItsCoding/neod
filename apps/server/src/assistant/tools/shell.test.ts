import type { HostShell, HostShellResult, HostShellRun } from "@neo/host";
import {
	type AutonomyLevel,
	decideApproval,
	NeoError,
	TRANSPORT_REFUSED_MESSAGE,
} from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import {
	type AppHarness,
	createAppHarness,
	type Session,
	until,
} from "../../../test/assistant-app.js";
import { audit } from "../../db/schema.js";
import { createRegistry, type ToolCtx, ToolFailure } from "../registry.js";
import { DENIED_TOOL } from "../runner.js";
import { createStore } from "../store.js";
import {
	ALWAYS_ASK_LIMIT,
	AUDIT_COMMAND_CHARS,
	auditCommand,
	describeResult,
	MAX_COMMAND_CHARS,
	OUTPUT_BYTES,
	shellModule,
} from "./shell.js";

// The host shell tool. Nothing here runs a command: the runner behind it is a fake, and the real one has its own tests
// (`packages/host/src/real/host-exec.test.ts`: the process group, the time limit, the output cap, the clean environment).

const exited = (extra: Partial<HostShellResult> = {}): HostShellResult => ({
	status: "exited",
	exitCode: 0,
	output: "fake output\n",
	outputBytes: 12,
	truncated: false,
	ended: true,
	...extra,
});

function fakeShell(
	impl: (
		run: HostShellRun,
	) => Promise<HostShellResult> | HostShellResult = () => exited(),
) {
	const calls: HostShellRun[] = [];
	const shell: HostShell = {
		async run(run) {
			calls.push(run);
			return impl(run);
		},
	};
	return { calls, shell };
}

// ---- the tool on its own, with a fake gate and a fake call ----

function setup(
	options: {
		shell?: HostShell | undefined;
		gate?: (call: { chatId: string; signal: AbortSignal }) => Promise<void>;
	} = {},
) {
	const registry = createRegistry();
	const deps: Record<string, unknown> = {
		db: {},
		shellGate: options.gate ?? (async () => undefined),
	};
	// The shell is the module's own argument (R2 M4), not something every module finds in the deps.
	const hostShell = "shell" in options ? options.shell : fakeShell().shell;
	shellModule(hostShell)(registry, deps);
	const rows: Array<{ action: string; target?: string }> = [];
	const ctx = (signal = new AbortController().signal): ToolCtx =>
		({
			chatId: "chat-1",
			runId: "run-1",
			signal,
			audit: (action: string, target?: string) =>
				rows.push({ action, ...(target !== undefined && { target }) }),
		}) as unknown as ToolCtx;
	const def = () => {
		const found = registry.tool("host_shell");
		if (!found) throw new Error("host_shell is not registered");
		return found as unknown as {
			risk: unknown;
			description: string;
			input: {
				safeParse(value: unknown): { success: boolean; data?: unknown };
			};
			machine?: unknown;
			execute(input: unknown, ctx: ToolCtx): Promise<{ text: string }>;
		};
	};
	return { registry, rows, ctx, def };
}

describe("the tool", () => {
	test("it is class shell, named host_shell, and takes no machine", () => {
		const { def } = setup();
		expect(def().risk).toBe("shell");
		expect(def().machine).toBeUndefined();
	});

	test("it is not offered when the host has no shell", () => {
		const { registry } = setup({ shell: undefined });
		expect(registry.tool("host_shell")).toBeUndefined();
	});

	test("the description states the limit on the always-ask list, in the words the docs use", () => {
		const { def } = setup();
		const text = def().description;
		expect(text).toContain(ALWAYS_ASK_LIMIT);
		expect(ALWAYS_ASK_LIMIT).toContain(
			"cannot be held to neod's always-ask list",
		);
		expect(ALWAYS_ASK_LIMIT).toContain("delet");
		expect(ALWAYS_ASK_LIMIT).toContain("secret");
		expect(ALWAYS_ASK_LIMIT).toContain("only for neod's own tools");
		expect(ALWAYS_ASK_LIMIT).toContain("runs without asking only in Auto");
		// and what the model needs to use it well
		expect(text).toContain("process group");
		expect(text).toContain("no input");
	});

	test("every level of the autonomy table asks for it except Auto, with or without a machine grant", () => {
		const levels: AutonomyLevel[] = ["ask", "normal", "auto"];
		for (const level of levels)
			for (const machineGranted of [false, true])
				expect(decideApproval({ level, risk: "shell", machineGranted })).toBe(
					level === "auto" ? "run" : "ask",
				);
	});
});

describe("the input is untrusted", () => {
	const valid = (value: unknown) =>
		setup().def().input.safeParse(value).success;

	test("a command with a folder and a limit is accepted", () => {
		expect(valid({ command: "ls -la", cwd: "/var/log", timeoutSec: 900 })).toBe(
			true,
		);
		expect(valid({ command: "ls" })).toBe(true);
	});

	test("a tab and a newline are allowed in a command (a script), other control characters are not", () => {
		expect(valid({ command: "a\n\tb" })).toBe(true);
		for (const bad of ["a\u0000b", "a\u001bb", "a\u0007b", "a\u007fb"])
			expect(valid({ command: bad })).toBe(false);
	});

	test("an empty, blank or too long command is refused", () => {
		expect(valid({ command: "" })).toBe(false);
		expect(valid({ command: "  \n " })).toBe(false);
		expect(valid({ command: "x".repeat(MAX_COMMAND_CHARS) })).toBe(true);
		expect(valid({ command: "x".repeat(MAX_COMMAND_CHARS + 1) })).toBe(false);
		expect(valid({})).toBe(false);
		expect(valid({ command: 5 })).toBe(false);
	});

	test("the folder must be an absolute plain path", () => {
		for (const cwd of [
			"",
			"rel",
			"~",
			"../x",
			"/a\nb",
			"/a\0b",
			`/${"x".repeat(4096)}`,
		])
			expect(valid({ command: "ls", cwd })).toBe(false);
	});

	test("the time limit is a whole number of seconds from 1 to 900", () => {
		for (const timeoutSec of [0, -1, 901, 1.5, "60", null])
			expect(valid({ command: "ls", timeoutSec })).toBe(false);
		for (const timeoutSec of [1, 120, 900])
			expect(valid({ command: "ls", timeoutSec })).toBe(true);
	});
});

describe("running", () => {
	test("a command that holds neod's mark does not run", async () => {
		const { calls, shell } = fakeShell();
		const { def, ctx } = setup({ shell });
		await expect(
			def().execute(
				{ command: "sed -i 's/.*/X=[redacted]/' /etc/x" },
				ctx(new AbortController().signal),
			),
		).rejects.toThrow(
			"Leave the hidden value alone; change only the other lines",
		);
		expect(calls).toEqual([]);
	});

	test("the command, folder and limits reach the runner as they are; the call has its own id and the run's signal", async () => {
		const { calls, shell } = fakeShell();
		const { def, ctx } = setup({ shell });
		const command = "echo 'a b' \"$(whoami)\" `id`; cat <<'EOF'\nline\nEOF";
		const controller = new AbortController();
		const call = ctx(controller.signal);
		await def().execute({ command, cwd: "/var/log", timeoutSec: 30 }, call);
		await def().execute({ command: "ls" }, call);
		expect(calls[0]).toMatchObject({
			command,
			cwd: "/var/log",
			timeoutMs: 30_000,
			maxOutputBytes: 64 * 1024,
		});
		expect(calls[0]?.signal).toBe(controller.signal);
		// defaults: 120 s, no folder
		expect(calls[1]).toMatchObject({ command: "ls", timeoutMs: 120_000 });
		expect(calls[1]).not.toHaveProperty("cwd");
		// two calls, two ids
		expect(calls[0]?.id).toMatch(/^[0-9a-f-]{36}$/);
		expect(calls[0]?.id).not.toBe(calls[1]?.id);
		expect(OUTPUT_BYTES).toBe(64 * 1024);
	});

	test("the gate runs first and with the chat and the signal of the call", async () => {
		const order: string[] = [];
		const { shell } = fakeShell(() => {
			order.push("run");
			return exited();
		});
		const { def, ctx } = setup({
			shell,
			gate: async (call) => {
				order.push(`gate ${call.chatId}`);
			},
		});
		await def().execute({ command: "ls" }, ctx());
		expect(order).toEqual(["gate chat-1", "run"]);
	});

	test("a finished call returns the exit code and the output", async () => {
		const { def, ctx } = setup();
		const result = await def().execute({ command: "ls" }, ctx());
		expect(result.text).toBe("Exit code 0.\nfake output\n");
		expect(result).toHaveProperty("facts", { command: { command: "ls" } });
	});

	test("Stop: the tool waits for the runner to end the group, then reports it", async () => {
		const steps: string[] = [];
		const { shell } = fakeShell(
			(run) =>
				new Promise((resolve) => {
					run.signal.addEventListener("abort", () => {
						steps.push("abort seen");
						setTimeout(() => {
							steps.push("group gone");
							resolve(exited({ status: "stopped", exitCode: 143, output: "" }));
						}, 40);
					});
				}),
		);
		const { def, ctx } = setup({ shell });
		const controller = new AbortController();
		const running = def()
			.execute({ command: "sleep 300" }, ctx(controller.signal))
			.then((value) => {
				steps.push("tool returned");
				return value;
			});
		await new Promise((resolve) => setTimeout(resolve, 10));
		controller.abort();
		const result = await running;
		expect(steps).toEqual(["abort seen", "group gone", "tool returned"]);
		expect(result.text).toContain("The owner stopped the run");
	});

	test("ssh not reachable is told to the model in the driver's words; any other error is left to the harness", async () => {
		const unreachable = setup({
			shell: fakeShell(() => {
				throw new NeoError(
					"UNAVAILABLE",
					"The host shell could not be reached over ssh: refused",
				);
			}).shell,
		});
		await expect(
			unreachable.def().execute({ command: "ls" }, unreachable.ctx()),
		).rejects.toMatchObject({
			name: "ToolFailure",
			message: "The host shell could not be reached over ssh: refused",
		});
		const broken = setup({
			shell: fakeShell(() => {
				throw new Error("secret detail /var/lib/neo/key");
			}).shell,
		});
		const error = await broken
			.def()
			.execute({ command: "ls" }, broken.ctx())
			.catch((e: unknown) => e);
		expect(error).not.toBeInstanceOf(ToolFailure);
	});
});

describe("what a result says", () => {
	test("passwords and keys are hidden from the output of a host command", () => {
		const said = describeResult(
			exited({ output: "DB_PASSWORD=s3cretpw\nuptime 3 days" }),
			60,
		);
		expect(said).not.toContain("s3cretpw");
		expect(said).toContain("uptime 3 days");
	});

	test("a command ended by a signal, a timeout, a flood and a group that is not confirmed gone", () => {
		expect(describeResult(exited({ exitCode: 137 }), 60)).toContain(
			"Exit code 137 (the command was ended by signal 9)",
		);
		expect(describeResult(exited({ exitCode: 2, output: "" }), 60)).toBe(
			"Exit code 2.\n(no output)",
		);
		expect(
			describeResult(
				exited({ status: "timeout", exitCode: 143, output: "partial" }),
				45,
			),
		).toContain("ended after 45 s, its time limit");
		expect(describeResult(exited({ status: "flooded" }), 60)).toContain(
			"far too much",
		);
		expect(
			describeResult(exited({ status: "stopped", ended: false }), 60),
		).toContain("could not be confirmed");
	});

	test("a cut output says it is the tail and how much there was", () => {
		const text = describeResult(
			exited({ truncated: true, outputBytes: 600_000, output: "tail\n" }),
			60,
		);
		expect(text).toContain(
			"[output cut: the last 64 KiB of 600000 bytes follow]",
		);
		expect(text.endsWith("tail\n")).toBe(true);
	});
});

describe("the audit row", () => {
	test("a row before the run, with the command, and a row after it, with how it ended", async () => {
		const { def, ctx, rows } = setup();
		await def().execute({ command: "uptime" }, ctx());
		expect(rows).toEqual([
			{ action: "assistant.shell.run uptime" },
			{ action: "assistant.shell.ended exit 0" },
		]);
	});

	test("the ending is the exit code, a timeout, Stop or a flood, and says when the group is not confirmed gone", async () => {
		const ended = async (result: Partial<HostShellResult>) => {
			const { def, ctx, rows } = setup({
				shell: fakeShell(() => exited(result)).shell,
			});
			await def().execute({ command: "x" }, ctx());
			return rows.map((row) => row.action).slice(1);
		};
		expect(await ended({ exitCode: 3 })).toEqual([
			"assistant.shell.ended exit 3",
		]);
		expect(await ended({ exitCode: 255 })).toEqual([
			"assistant.shell.ended exit 255",
		]);
		expect(await ended({ exitCode: null })).toEqual([
			"assistant.shell.ended exit none",
		]);
		expect(await ended({ status: "timeout", exitCode: 143 })).toEqual([
			"assistant.shell.ended timeout",
		]);
		expect(await ended({ status: "stopped", exitCode: 143 })).toEqual([
			"assistant.shell.ended stopped",
		]);
		expect(await ended({ status: "flooded", exitCode: 143 })).toEqual([
			"assistant.shell.ended flooded",
		]);
		expect(await ended({ status: "timeout", ended: false })).toEqual([
			"assistant.shell.ended timeout unconfirmed",
		]);
	});

	test("a call that never connected, or broke, is told as such; the output never goes into a row", async () => {
		const unreachable = setup({
			shell: fakeShell(() => {
				throw new NeoError(
					"UNAVAILABLE",
					"The host shell could not be reached over ssh: SECRET-REASON",
				);
			}).shell,
		});
		await unreachable
			.def()
			.execute({ command: "ls" }, unreachable.ctx())
			.catch(() => undefined);
		expect(unreachable.rows.map((row) => row.action)).toEqual([
			"assistant.shell.run ls",
			"assistant.shell.ended unreachable",
		]);
		const broken = setup({
			shell: fakeShell(() => {
				throw new Error("SECRET-DETAIL");
			}).shell,
		});
		await broken
			.def()
			.execute({ command: "ls" }, broken.ctx())
			.catch(() => undefined);
		expect(broken.rows.map((row) => row.action)).toEqual([
			"assistant.shell.run ls",
			"assistant.shell.ended failed",
		]);
		const printing = setup({
			shell: fakeShell(() => exited({ output: "SECRET-OUTPUT\n" })).shell,
		});
		await printing.def().execute({ command: "ls" }, printing.ctx());
		expect(JSON.stringify(printing.rows)).not.toContain("SECRET");
	});

	test("the command is cut to 120 characters, control characters are stripped", () => {
		const long = `${"a".repeat(119)}b${"c".repeat(50)}`;
		expect(auditCommand(long)).toBe(`${"a".repeat(119)}b`);
		expect(Array.from(auditCommand(long))).toHaveLength(AUDIT_COMMAND_CHARS);
		expect(auditCommand("echo a\nrm -rf /\r\n\tb\u0000c\u001b[31m")).toBe(
			"echo a rm -rf / b c [31m",
		);
		expect(auditCommand("  ls  ")).toBe("ls");
		// by character, not by UTF-16 unit: no broken pair at the cut
		const emoji = "\u{1f600}".repeat(130);
		expect(Array.from(auditCommand(emoji))).toHaveLength(120);
		expect(auditCommand(emoji).includes("�")).toBe(false);
	});

	test("the row of a long command stops at 120 characters of the command", async () => {
		const { def, ctx, rows } = setup();
		const marker = "TAIL-MARKER";
		await def().execute({ command: `${"x".repeat(120)}${marker}` }, ctx());
		expect(rows).toHaveLength(2);
		expect(rows[0]?.action).toBe(`assistant.shell.run ${"x".repeat(120)}`);
		expect(JSON.stringify(rows)).not.toContain(marker);
	});
});

describe("the gates, with a fake gate", () => {
	const refuse = (error: unknown) => async () => {
		throw error;
	};

	test("a transport refusal: audited, a clear failure, nothing runs", async () => {
		const { calls, shell } = fakeShell();
		const { def, ctx, rows } = setup({
			shell,
			gate: refuse(new NeoError("FORBIDDEN", TRANSPORT_REFUSED_MESSAGE)),
		});
		const error = await def()
			.execute({ command: "reboot" }, ctx())
			.catch((e: unknown) => e);
		expect(error).toBeInstanceOf(ToolFailure);
		expect((error as Error).message).toContain(TRANSPORT_REFUSED_MESSAGE);
		expect((error as Error).message).toContain("HTTPS or Tailscale");
		expect(calls).toEqual([]);
		expect(rows).toEqual([{ action: "assistant.shell.refused transport" }]);
	});

	test("a ended session and a chat without a run: refused with a reason, nothing runs", async () => {
		for (const [error, reason] of [
			[new NeoError("UNAUTHENTICATED", "Sign in first"), "session"],
			[new NeoError("FORBIDDEN", "No run holds this chat."), "no-run"],
		] as const) {
			const { calls, shell } = fakeShell();
			const { def, ctx, rows } = setup({ shell, gate: refuse(error) });
			await expect(
				def().execute({ command: "ls" }, ctx()),
			).rejects.toBeInstanceOf(ToolFailure);
			expect(calls).toEqual([]);
			expect(rows).toEqual([{ action: `assistant.shell.refused ${reason}` }]);
		}
	});

	test("Stop while the run waits for the sign-in: refused as recent-login, nothing runs", async () => {
		const { calls, shell } = fakeShell();
		const { def, ctx, rows } = setup({
			shell,
			gate: refuse(
				new ToolFailure("The run was stopped before you signed in."),
			),
		});
		await expect(def().execute({ command: "ls" }, ctx())).rejects.toThrow(
			"The run was stopped before you signed in.",
		);
		expect(calls).toEqual([]);
		expect(rows).toEqual([{ action: "assistant.shell.refused recent-login" }]);
	});

	test("an unexpected gate error is not turned into a sentence for the model", async () => {
		const { def, ctx, rows } = setup({
			gate: refuse(new Error("db is locked")),
		});
		const error = await def()
			.execute({ command: "ls" }, ctx())
			.catch((e: unknown) => e);
		expect(error).not.toBeInstanceOf(ToolFailure);
		expect(rows).toEqual([]);
	});
});

// ---- through the whole server: real gate, real approvals, real audit rows ----

let h: AppHarness | undefined;
let owner: Session;
afterEach(async () => {
	await h?.close();
	h = undefined;
});

const say = (text: string) => ({ content: [{ type: "text" as const, text }] });
const callOf = (input: Record<string, unknown>) => ({
	content: [{ type: "tool_use" as const, name: "host_shell", input }],
});

async function start(
	shell: HostShell,
	options: Parameters<typeof createAppHarness>[0] = {},
) {
	h = await createAppHarness({ hostShell: shell, ...options });
	owner = await h.login();
	return h;
}
const rowsOf = () => h?.db.select().from(audit).all() ?? [];
const shellRows = () =>
	rowsOf().filter((row) => row.action.startsWith("assistant.shell"));
const stateOf = async (chat: string) => (await owner.chat(chat)).chat.state;

describe("the approval, through a run", () => {
	test.each([
		["ask", true],
		["normal", true],
		["auto", false],
	] as const)("%s: the command %s", async (level, asks) => {
		const { calls, shell } = fakeShell();
		const app = await start(shell);
		app.fake.script([callOf({ command: "uname -a" }), say("done")]);
		const chat = await owner.createChat({ level });
		const sent = owner.send(chat, { text: "what kernel is this" });
		if (asks) {
			await until(
				() => app.assistant.service.approvals.pending().length === 1,
				5000,
				"the card",
			);
			const [pending] = app.assistant.service.approvals.pending();
			expect(pending).toMatchObject({ tool: "host_shell", risk: "shell" });
			expect(calls).toEqual([]);
			await owner.mutate("assistant.approve", {
				chatId: chat,
				approvalId: pending?.approvalId,
				decision: "allow",
			});
		}
		await sent;
		expect(calls).toHaveLength(1);
		expect(calls[0]?.command).toBe("uname -a");
		expect(asks).toBe(level !== "auto");
	});

	test("a result in which something was hidden ends with a line that says what the mark is", async () => {
		const { shell } = fakeShell(() =>
			exited({ output: "DB_PASSWORD=s3cretpw\n" }),
		);
		const app = await start(shell);
		app.fake.script([callOf({ command: "env" }), say("done")]);
		const chat = await owner.createChat({ level: "auto" });
		await owner.send(chat, { text: "go" });
		const sent = JSON.stringify(app.fake.requests().at(-1)?.body);
		expect(sent).toContain("DB_PASSWORD=[redacted]");
		expect(sent).toContain("Never write [redacted] back.");
		expect(sent).not.toContain("s3cretpw");
	});

	test("a grant for a machine does not lift the shell's question in Normal", async () => {
		const { calls, shell } = fakeShell();
		const app = await start(shell);
		app.fake.script([callOf({ command: "ls" }), say("done")]);
		const chat = await owner.createChat({ level: "normal" });
		createStore(app.db, () => app.clock.now).grantMachine(chat, "vm1");
		expect((await owner.chat(chat)).chat.grantedMachines).toEqual(["vm1"]);
		const sent = owner.send(chat, { text: "go" });
		await until(
			() => app.assistant.service.approvals.pending().length === 1,
			5000,
			"the card",
		);
		expect(calls).toEqual([]);
		const [pending] = app.assistant.service.approvals.pending();
		await owner.mutate("assistant.approve", {
			chatId: chat,
			approvalId: pending?.approvalId,
			decision: "deny",
		});
		await sent;
		expect(calls).toEqual([]);
	});

	test("the card has the exact command, whole, however long", async () => {
		const { shell } = fakeShell();
		const app = await start(shell);
		const command = `echo start; ${"echo padding-padding-padding; ".repeat(20)}rm -rf /tmp/exact-tail-marker`;
		expect(command.length).toBeGreaterThan(400);
		app.fake.script([callOf({ command }), say("done")]);
		const chat = await owner.createChat({ level: "ask" });
		const sent = owner.send(chat, { text: "go" });
		await until(
			() => app.assistant.service.approvals.pending().length === 1,
			5000,
			"the card",
		);
		const [pending] = app.assistant.service.approvals.pending();
		await owner.mutate("assistant.approve", {
			chatId: chat,
			approvalId: pending?.approvalId,
			decision: "deny",
		});
		const res = await sent;
		// The page reads the input of the call from the stream: it is the model's command, not a summary of it.
		const input = res.chunks.find(
			(chunk) => chunk.type === "tool-input-available",
		);
		expect(input?.toolName).toBe("host_shell");
		expect(input?.input.command).toBe(command);
	});

	test("a denied command never runs; the model is told, and the turn writes the denied row without the command", async () => {
		const { calls, shell } = fakeShell();
		const app = await start(shell);
		app.fake.script([
			callOf({ command: "rm -rf /home/secret-project" }),
			say("ok"),
		]);
		const chat = await owner.createChat({ level: "ask" });
		const sent = owner.send(chat, { text: "clean up" });
		await until(
			() => app.assistant.service.approvals.pending().length === 1,
			5000,
			"the card",
		);
		const [pending] = app.assistant.service.approvals.pending();
		await owner.mutate("assistant.approve", {
			chatId: chat,
			approvalId: pending?.approvalId,
			decision: "deny",
		});
		await sent;
		expect(calls).toEqual([]);
		const stored = JSON.stringify((await owner.chat(chat)).messages);
		expect(stored).toContain(DENIED_TOOL);
		expect(
			rowsOf().some((row) => row.action === "assistant.tool.denied host_shell"),
		).toBe(true);
		expect(shellRows()).toEqual([]);
		expect(JSON.stringify(rowsOf())).not.toContain("secret-project");
	});
});

describe("the audit, through a run", () => {
	test("one row for the call, actor assistant, the command cut at 120 characters, no second row from the turn", async () => {
		const { shell } = fakeShell();
		const app = await start(shell);
		const command = `echo ${"a".repeat(114)}${"B".repeat(40)}-the-end-of-the-command`;
		app.fake.script([callOf({ command }), say("done")]);
		const chat = await owner.createChat({ level: "auto" });
		const prompt = "please-do-not-log-this-chat-text";
		await owner.send(chat, { text: prompt });
		const rows = rowsOf().filter(
			(row) =>
				row.action.includes("host_shell") ||
				row.action.startsWith("assistant.shell"),
		);
		// the tool's own two rows (before and after the run); the turn writes none beside them
		expect(rows).toHaveLength(2);
		const [row, endRow] = rows;
		expect(row).toMatchObject({ actor: "assistant", target: chat });
		expect(row?.action).toBe(`assistant.shell.run ${command.slice(0, 120)}`);
		expect(endRow).toMatchObject({
			actor: "assistant",
			target: chat,
			action: "assistant.shell.ended exit 0",
		});
		const all = JSON.stringify(rowsOf());
		expect(all).not.toContain("the-end-of-the-command");
		expect(all).not.toContain(prompt);
		// the whole command is in the stored message
		const stored = JSON.stringify((await owner.chat(chat)).messages);
		expect(stored).toContain("the-end-of-the-command");
	});

	test("control characters of a command are not in the row", async () => {
		const { shell } = fakeShell();
		const app = await start(shell);
		app.fake.script([callOf({ command: "echo a\n\tb" }), say("done")]);
		const chat = await owner.createChat({ level: "auto" });
		await owner.send(chat, { text: "go" });
		expect(shellRows().map((row) => row.action)).toEqual([
			"assistant.shell.run echo a b",
			"assistant.shell.ended exit 0",
		]);
	});
});

describe("the gates, through a run", () => {
	test("a peer on plain HTTP is refused before the tool runs: the gate's row and the turn's `refused` row, nothing runs, the model reads why", async () => {
		const { calls, shell } = fakeShell();
		const app = await start(shell, { peer: "192.168.1.50" });
		app.fake.script([callOf({ command: "id" }), say("it was refused")]);
		const chat = await owner.createChat({ level: "auto" });
		await owner.send(chat, { text: "go" });
		expect(calls).toEqual([]);
		// The turn's gate refuses before `host_shell` runs, so the tool writes no `assistant.shell.*` row: the terminal-style row
		// says why (actor the Assistant, the chat), and the turn's row says the call was refused (not that it ran).
		expect(shellRows()).toEqual([]);
		expect(
			rowsOf()
				.filter(
					(row) =>
						row.action.startsWith("terminal.refused") ||
						row.action.includes("host_shell"),
				)
				.map((row) => `${row.actor} ${row.action} ${row.target}`),
		).toEqual([
			`assistant terminal.refused transport ${chat}`,
			`assistant assistant.tool.refused host_shell ${chat}`,
		]);
		const stored = JSON.stringify((await owner.chat(chat)).messages);
		expect(stored).toContain(TRANSPORT_REFUSED_MESSAGE);
		expect(stored).not.toContain("The tool failed.");
	});

	test("a login hours old needs no fresh sign-in: the command runs at once", async () => {
		const { calls, shell } = fakeShell();
		const app = await start(shell);
		app.fake.script([callOf({ command: "id" }), say("done")]);
		const chat = await owner.createChat({ level: "auto" });
		app.clock.now += 13 * 3_600_000;
		await owner.send(chat, { text: "go" });
		expect(calls.map((call) => call.command)).toEqual(["id"]);
		expect(
			rowsOf().some((row) => row.action === "terminal.refused recent-login"),
		).toBe(false);
		expect(shellRows().map((row) => row.action)).toEqual([
			"assistant.shell.run id",
			"assistant.shell.ended exit 0",
		]);
	});
});

describe("Stop, through a run", () => {
	test("the runner gets the run's signal, Stop ends the call, and the stored result is the stopped one", async () => {
		let seen = false;
		const { calls, shell } = fakeShell(
			(run) =>
				new Promise((resolve) => {
					run.signal.addEventListener("abort", () => {
						seen = true;
						setTimeout(
							() =>
								resolve(
									exited({ status: "stopped", exitCode: 143, output: "" }),
								),
							30,
						);
					});
				}),
		);
		const app = await start(shell, { stopGraceMs: 2000 });
		app.fake.script([callOf({ command: "sleep 300" }), say("never")]);
		const chat = await owner.createChat({ level: "auto" });
		const sent = owner.send(chat, { text: "go" });
		await until(() => calls.length === 1, 5000, "the call");
		await owner.mutate("assistant.stop", { chatId: chat });
		await sent;
		expect(seen).toBe(true);
		expect(app.assistant.service.slot.current()).toBeNull();
		expect(shellRows().map((row) => row.action)).toEqual([
			"assistant.shell.run sleep 300",
			"assistant.shell.ended stopped",
		]);
	});
});

describe("least privilege (R2 M4)", () => {
	test("no other module is given the host shell: the deps are the same with and without one", async () => {
		const seen: string[][] = [];
		const { shell } = fakeShell();
		await start(shell, {
			modules: [
				(_registry, deps) => {
					seen.push(Object.keys(deps).sort());
				},
			],
		});
		expect(seen).toEqual([["db", "shellGate"]]);
	});

	test("the tool still gets the shell the app was given, from its own module", async () => {
		const { calls, shell } = fakeShell();
		const app = await start(shell);
		app.fake.script([callOf({ command: "id" }), say("done")]);
		const chat = await owner.createChat({ level: "auto" });
		await owner.send(chat, { text: "go" });
		expect(calls.map((call) => call.command)).toEqual(["id"]);
	});
});
