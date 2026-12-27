import { describe, expect, test } from "vitest";
import {
	createApprovals,
	type PendingApproval,
	summaryOf,
} from "./approvals.js";
import type { ApprovalRequest } from "./turn.js";

// The pending approvals: one card per tool call, answered only by the chat it belongs to, closed when the run ends.

const request = (over: Partial<ApprovalRequest> = {}): ApprovalRequest => ({
	chatId: "c1",
	runId: "r1",
	toolCallId: "call-1",
	tool: "poke",
	description: "d",
	risk: "control",
	machine: "vm1",
	input: { machine: "vm1" },
	...over,
});

function make() {
	const asked: PendingApproval[] = [];
	const closed: Array<[string, string]> = [];
	const approvals = createApprovals({
		asked: (pending) => asked.push(pending),
		closed: (pending, answer) => closed.push([pending.approvalId, answer]),
	});
	return { approvals, asked, closed };
}

describe("approvals", () => {
	test("a call waits until it is answered; allow and deny come back as true and false", async () => {
		const { approvals, asked, closed } = make();
		const allowed = approvals.ask(request(), new AbortController().signal);
		expect(asked).toEqual([
			{
				approvalId: "call-1",
				chatId: "c1",
				runId: "r1",
				tool: "poke",
				risk: "control",
				machine: "vm1",
				summary: 'poke on vm1: {"machine":"vm1"}',
				// the exact input goes with it, whole
				input: { machine: "vm1" },
			},
		]);
		expect(approvals.pendingOf("c1")?.approvalId).toBe("call-1");
		approvals.answer("c1", "call-1", "allow");
		await expect(allowed).resolves.toEqual({ allowed: true, grantWeb: false });
		const denied = approvals.ask(
			request({ toolCallId: "call-2" }),
			new AbortController().signal,
		);
		approvals.answer("c1", "call-2", "deny");
		await expect(denied).resolves.toEqual({ allowed: false, grantWeb: false });
		expect(closed).toEqual([
			["call-1", "allow"],
			["call-2", "deny"],
		]);
		expect(approvals.pending()).toEqual([]);
	});

	test("an allowed answer carries whether it was a grant for the conversation; a denied one never does", async () => {
		const { approvals } = make();
		const granted = approvals.ask(request(), new AbortController().signal);
		approvals.answer("c1", "call-1", "allow", true);
		await expect(granted).resolves.toEqual({ allowed: true, grantWeb: true });
		const denied = approvals.ask(
			request({ toolCallId: "call-2" }),
			new AbortController().signal,
		);
		approvals.answer("c1", "call-2", "deny", true);
		await expect(denied).resolves.toEqual({ allowed: false, grantWeb: false });
	});

	test("another chat, an unknown id and a second answer answer nothing", async () => {
		const { approvals } = make();
		const result = approvals.ask(request(), new AbortController().signal);
		expect(approvals.answer("c2", "call-1", "allow")).toBeUndefined();
		expect(approvals.answer("c1", "other", "allow")).toBeUndefined();
		expect(approvals.pending()).toHaveLength(1);
		expect(approvals.answer("c1", "call-1", "deny")).toBeDefined();
		expect(approvals.answer("c1", "call-1", "allow")).toBeUndefined();
		await expect(result).resolves.toEqual({ allowed: false, grantWeb: false });
	});

	test("Stop closes the card and resolves false; an id that is open is not asked twice", async () => {
		const { approvals, closed } = make();
		const stop = new AbortController();
		const first = approvals.ask(request(), stop.signal);
		await expect(
			approvals.ask(request(), new AbortController().signal),
		).resolves.toEqual({ allowed: false, grantWeb: false });
		expect(approvals.pending()).toHaveLength(1);
		stop.abort();
		await expect(first).resolves.toEqual({ allowed: false, grantWeb: false });
		expect(closed).toEqual([["call-1", "ended"]]);
		expect(approvals.pending()).toEqual([]);
		// a signal that has fired already asks nobody
		await expect(
			approvals.ask(request({ toolCallId: "late" }), stop.signal),
		).resolves.toEqual({ allowed: false, grantWeb: false });
		expect(approvals.pending()).toEqual([]);
	});

	test("the end of a run closes its cards only", async () => {
		const { approvals } = make();
		const a = approvals.ask(
			request({ runId: "r1" }),
			new AbortController().signal,
		);
		const b = approvals.ask(
			request({ runId: "r2", toolCallId: "call-2", chatId: "c2" }),
			new AbortController().signal,
		);
		approvals.endRun("r1");
		await expect(a).resolves.toEqual({ allowed: false, grantWeb: false });
		expect(approvals.pending().map((p) => p.approvalId)).toEqual(["call-2"]);
		approvals.answer("c2", "call-2", "allow");
		await expect(b).resolves.toEqual({ allowed: true, grantWeb: false });
	});

	test("the summary is one short line", () => {
		expect(summaryOf(request({ machine: undefined, input: {} }))).toBe("poke");
		const long = summaryOf(request({ input: { text: "x".repeat(500) } }));
		expect(long.length).toBeLessThan(260);
		expect(long.endsWith("...")).toBe(true);
		// the box is on the card even when the input that names it is cut off
		const boxed = summaryOf(
			request({
				machine: undefined,
				input: { command: "x".repeat(500), box: "box-2" },
			}),
		);
		expect(boxed.startsWith("poke on box-2: ")).toBe(true);
		const cyclic: Record<string, unknown> = {};
		cyclic.self = cyclic;
		expect(summaryOf(request({ input: cyclic }))).toBe("poke on vm1");
	});
});

describe("the line of a card", () => {
	test("says a command with its passwords hidden, and leaves the input as it is", () => {
		const input = {
			command:
				'curl -u user:s3cretpw https://x && login --password "s3 cret" && x',
		};
		const line = summaryOf(
			request({ tool: "host_shell", machine: undefined, input }),
		);
		expect(line).not.toContain("s3cretpw");
		expect(line).not.toContain("s3 cret");
		expect(line).toContain("curl -u user:[redacted]");
		expect(input.command).toContain("s3cretpw");
	});

	test("hides them in the lines of a card neod composed", () => {
		const line = summaryOf(
			request({
				card: {
					title: "Run on vm1",
					lines: [{ label: "Command", text: "mysql -ps3cretpw" }],
				},
			}),
		);
		expect(line).toBe("Run on vm1 · Command: mysql -p[redacted]");
	});
});
