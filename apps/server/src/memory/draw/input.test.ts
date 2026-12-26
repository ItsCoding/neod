import { fencedMemory, type MemoryViewRow } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { drawCalls } from "./input.js";
import type { DrawCall, KnownFact } from "./types.js";

// Made-up rows only.

let number = 0;
const row = (
	kind: MemoryViewRow["kind"],
	text: string,
	over: Partial<MemoryViewRow> = {},
): MemoryViewRow => ({
	uuid: `u${++number}`,
	number,
	at: 1,
	kind,
	...(kind === "message" ? { typed: true as const } : {}),
	text,
	...over,
});
const known: KnownFact[] = [{ n: 1, kind: "fact", text: "Port is 8080" }];
const rows = (calls: DrawCall[]) => calls.flatMap((c) => c.rows);
const whos = (calls: DrawCall[]) => rows(calls).map((r) => r.who);
const size = (call: DrawCall) =>
	JSON.stringify(call.rows).length + JSON.stringify(call.known).length;

describe("what a call gets", () => {
	// stored by an older neod, or before the second pass knew of them
	test("never neod's own notes", () => {
		const list = [
			row("message", fencedMemory("a1", ["p1"], ["MARKERnote"])),
			row("message", "use tabs"),
		];
		const got = drawCalls(list, [], { interactive: true });
		expect(rows(got).map((r) => r.text)).toEqual(["use tabs"]);
	});

	test("only a person's own message is the owner's", () => {
		const list = [
			row("message", "use tabs"),
			row("message", "search the repository", { lane: "agent-1" }),
			row("answer", "done"),
			row("answer", "found it", { lane: "agent-1" }),
			row("command", "ls", { lane: "agent-1" }),
			row("change", "a line", { file: "a.ts" }),
			row("message", "a very long paste", { cut: true }),
		];
		expect(whos(drawCalls(list, [], { interactive: true }))).toEqual([
			"owner",
			"subagent",
			"agent",
			"subagent",
			"command",
			"change",
			"agent",
		]);
	});

	test("a message a program sent is not the owner's", () => {
		expect(
			whos(
				drawCalls([row("message", "use tabs", { typed: undefined })], [], {
					interactive: true,
				}),
			),
		).toEqual(["agent"]);
	});

	test("a non-interactive session has no owner rows", () => {
		const list = [row("message", "use tabs"), row("answer", "ok")];
		expect(whos(drawCalls(list, [], { interactive: false }))).not.toContain(
			"owner",
		);
	});

	test("outputs are cut at 500, changes at 1,000, reads left out", () => {
		const list = [
			row("command", "cat log", { output: "o".repeat(800) }),
			row("change", "c".repeat(3000), { file: "src/a.ts" }),
			row("read", "", { file: "src/b.ts" }),
		];
		const [first, second, ...more] = rows(
			drawCalls(list, known, { interactive: true }),
		);
		expect(more).toEqual([]);
		expect(first?.number).toBe(list[0]?.number);
		expect(first?.text).toBe(`cat log\n--- printed\n${"o".repeat(500)}`);
		expect(second?.text).toBe(`src/a.ts\n${"c".repeat(1000)}`);
	});

	test("every call knows the current facts", () => {
		const list = [1, 2, 3].map(() => row("message", "m".repeat(400)));
		const calls = drawCalls(list, known, { interactive: true, chars: 600 });
		expect(calls).toHaveLength(3);
		for (const call of calls) expect(call.known).toEqual(known);
	});

	test("messages survive the cut to 120,000, at most 4 calls", () => {
		const list: MemoryViewRow[] = [];
		for (let i = 0; i < 300; i++) {
			list.push(
				row("message", `message ${i} ${"m".repeat(500)}`),
				row("answer", "a".repeat(2000)),
				row("command", `run ${i}`, { output: "o".repeat(500) }),
				row("change", "c".repeat(1000), { file: "src/a.ts" }),
			);
		}
		const calls = drawCalls(list, known, { interactive: true });
		expect(calls.length).toBeLessThanOrEqual(4);
		for (const call of calls) expect(size(call)).toBeLessThanOrEqual(120_000);
		const kept = rows(calls);
		expect(kept.filter((r) => r.who === "owner")).toHaveLength(300);
		const numbers = kept.map((r) => r.number);
		expect(numbers).toEqual([...numbers].sort((a, b) => a - b));
		// the middle goes first: what stands at the start and at the end is still there
		const answers = kept.filter((r) => r.who === "agent");
		expect(answers.length).toBeGreaterThan(0);
		expect(answers.length).toBeLessThan(300);
		expect(numbers).toContain(list[1]?.number);
		expect(numbers).toContain(list.at(-3)?.number);
	});

	test("outputs go before changes, and changes before answers", () => {
		const list: MemoryViewRow[] = [];
		for (let i = 0; i < 10; i++)
			list.push(
				row("answer", "a".repeat(100)),
				row("command", `run ${i}`, { output: "o".repeat(400) }),
				row("change", "c".repeat(100), { file: "a.ts" }),
			);
		const calls = drawCalls(list, [], {
			interactive: true,
			chars: 4200,
			calls: 1,
		});
		const all = rows(calls);
		expect(all.filter((r) => r.who === "agent")).toHaveLength(10);
		expect(all.filter((r) => r.who === "change")).toHaveLength(10);
		const commands = all.filter((r) => r.who === "command");
		expect(commands).toHaveLength(10);
		expect(
			commands.filter((r) => r.text.includes("printed")).length,
		).toBeLessThan(10);
	});

	test("even messages alone never make a fifth call", () => {
		const list = Array.from({ length: 20 }, () =>
			row("message", "m".repeat(300)),
		);
		const calls = drawCalls(list, [], { interactive: true, chars: 1000 });
		expect(calls).toHaveLength(4);
		const numbers = rows(calls).map((r) => r.number);
		expect(numbers).toContain(list[0]?.number);
		expect(numbers).toContain(list.at(-1)?.number);
	});

	test("a row too large for a call is shortened and is not the owner's then", () => {
		const calls = drawCalls(
			[row("message", `<pasted_content>${"m".repeat(2000)}`)],
			[],
			{ interactive: true, chars: 500 },
		);
		expect(whos(calls)).toEqual(["agent"]);
		expect(size(calls[0] as DrawCall)).toBeLessThanOrEqual(500);
	});

	test("a secret in a row is removed again", () => {
		const secret = `ghp_${"a1B2".repeat(9)}`;
		const list = [
			row("message", `the token is ${secret}`),
			row("command", `echo ${secret}`, { output: secret }),
			row("change", secret, { file: "a.ts" }),
			// cut after the secret is out, so that no half of it is left
			row("command", "cat x", { output: `${"o".repeat(480)} ${secret}` }),
		];
		const out = JSON.stringify(drawCalls(list, [], { interactive: true }));
		expect(out).not.toContain("ghp_a1B2");
	});

	test("what a .env holds is in no call, however it arrived", () => {
		const diff = "@@ -1 +1,2 @@\n SHED=1\n+DOOR_CODE=zzhinge-4471";
		const list = [
			// as if the first two passes had let it through
			row("change", diff, { file: "/home/user/shed/.env" }),
			row("command", "cat .env", { output: "DOOR_CODE=zzhinge-4471" }),
			row("command", "git diff --stat config/prod.env", {
				output: "DOOR_CODE=zzhinge-4471",
			}),
		];
		const calls = drawCalls(list, [], { interactive: true });
		expect(JSON.stringify(calls)).not.toContain("zzhinge");
		// that the file changed is still known
		expect(rows(calls)[0]?.text).toContain(".env");
	});

	test("nothing to draw makes no call", () => {
		expect(drawCalls([], known, { interactive: true })).toEqual([]);
		expect(
			drawCalls([row("read", "", { file: "a" })], known, { interactive: true }),
		).toEqual([]);
	});
});
