import { describe, expect, it } from "vitest";
import { pushLine } from "./approval/policy.js";
import { frontmatter } from "./commands.js";
import {
	classifyScreen,
	deliveryText,
	sanitizeMessage,
	trimBlanksEnd,
	withoutDim,
} from "./pane.js";
import { MAX_LINE, parseLine, stripAnsi } from "./parse.js";

// Text that a machine writes (a transcript line, a hook payload, a pane's screen) is parsed in time linear in its size.
// Every case below is a worst case of some quadratic or worse pattern: a token that opens something and never closes it, repeated up
// to the largest size the input can have (a transcript line: 2 MiB; a screen: 64 KiB). With the old patterns a case takes seconds
// to minutes; with the new code a few milliseconds. The limit is generous, and a case is timed three times and the fastest run
// counts: a pause of a busy machine hits one run, a quadratic pattern is slow in all of them, so the test proves the same on a slow
// or a loaded runner.

const LIMIT_MS = 150;
const ESC = "\u001b";

const rep = (token: string, bytes: number) =>
	token.repeat(Math.max(1, Math.floor(bytes / token.length)));

function timed(fn: () => unknown): number {
	let best = Number.POSITIVE_INFINITY;
	for (let run = 0; run < 3; run++) {
		const start = performance.now();
		fn();
		best = Math.min(best, performance.now() - start);
	}
	return best;
}

const LINE_TOKENS: Record<string, string> = {
	teammate: "<teammate-message>",
	"teammate with attributes": '<teammate-message teammate_id="a" color="red">',
	"task notification": "<task-notification>",
	"command name": "<command-name>",
	"command message": "<command-message>",
	"command args": "<command-args>",
	"command output": "<local-command-stdout>",
	"command error": "<local-command-stderr>",
	"command caveat": "<local-command-caveat>",
	"system reminder": "<system-reminder>",
	"closed system reminder": "</system-reminder> ",
	"task id": "<task-id>",
	"dim start": `${ESC}[2m`,
	"csi start": `${ESC}[`,
	"osc start": `${ESC}]`,
	spaces: " ",
	"space then letter": " x",
	newlines: "\n",
	"saved output": "<persisted-output>Full output saved to: /",
	"dash words": "a-",
	quote: "'",
};

/** A line of this shape of the largest size a transcript line may have: JSON escaping and copies of the text count. */
function biggest(shape: (t: string) => string, token: string): string {
	let bytes = MAX_LINE - 2_000;
	for (let i = 0; i < 8; i++) {
		const line = shape(rep(token, bytes));
		if (line.length <= MAX_LINE) return line;
		bytes = Math.floor((bytes * (MAX_LINE - 1_000)) / line.length);
	}
	throw new Error("cannot size the line");
}

const text = (t: string) =>
	JSON.stringify({
		type: "user",
		uuid: "u1",
		message: { role: "user", content: t },
	});
const SHAPES: Record<string, (t: string) => string> = {
	"user text": text,
	// a record Claude Code marks as a task notification: its words are read without the tag
	"notification record": (t) =>
		JSON.stringify({
			type: "user",
			uuid: "u1",
			origin: { kind: "task-notification" },
			message: { role: "user", content: t },
		}),
	"user blocks": (t) =>
		JSON.stringify({
			type: "user",
			uuid: "u1",
			message: { role: "user", content: [{ type: "text", text: t }] },
		}),
	"tool result": (t) =>
		JSON.stringify({
			type: "user",
			uuid: "u1",
			message: {
				role: "user",
				content: [{ type: "tool_result", tool_use_id: "toolu_1", content: t }],
			},
			toolUseResult: { stdout: t, stderr: t },
		}),
	"assistant text": (t) =>
		JSON.stringify({
			type: "assistant",
			uuid: "a1",
			message: {
				id: "m1",
				role: "assistant",
				content: [{ type: "text", text: t }],
			},
		}),
	"tool call": (t) =>
		JSON.stringify({
			type: "assistant",
			uuid: "a1",
			message: {
				id: "m1",
				role: "assistant",
				content: [
					{
						type: "tool_use",
						id: "toolu_1",
						name: "Bash",
						input: { command: t, description: t },
					},
				],
			},
		}),
};

describe("a transcript line of 2 MiB made of one repeated token parses fast", () => {
	for (const [tokenName, token] of Object.entries(LINE_TOKENS))
		for (const [shapeName, shape] of Object.entries(SHAPES)) {
			it(`${shapeName} of ${tokenName}`, () => {
				const line = biggest(shape, token);
				expect(line.length).toBeLessThanOrEqual(MAX_LINE);
				expect(timed(() => parseLine(line))).toBeLessThan(LIMIT_MS);
			});
		}

	it("still finds the tags it should", () => {
		const events = parseLine(
			text(
				'<teammate-message teammate_id="scout" color="blue">hi</teammate-message> and <teammate-message x>there</teammate-message>',
			),
		).events;
		expect(events.map((e) => e.kind)).toEqual(["user-message", "user-message"]);
		expect(events[0]).toMatchObject({ from: "scout", text: "hi" });
		expect(events[1]).toMatchObject({ text: "there" });
		const command = parseLine(
			text(
				"<command-name>/model</command-name><command-args>opus</command-args>",
			),
		).events;
		expect(command[0]).toMatchObject({ command: "model", args: "opus" });
		// an opening tag that never closes makes no command (as before)
		expect(parseLine(text("<command-name>/model no end")).events).toEqual([]);
	});
});

describe("a screen of 64 KiB made of one repeated token is classified fast", () => {
	const RULE = "─".repeat(40);
	const TOKENS = [
		" ",
		"\t",
		"\n ",
		"❯ ",
		"/a  b",
		"\n❯ /a  b",
		"Do you want to ",
		"-- ",
		"\n1. x\n2. ",
		`${ESC}[2m`,
		`${ESC}[2m${ESC}[0m`,
		"'",
	];
	const WRAPS: Record<string, (s: string) => string> = {
		bare: (s) => `${s}x`,
		boxed: (s) => `${RULE}\n❯ ${s}\n${RULE}\n${s}`,
		"below the box": (s) => `${RULE}\n❯ /x\n${RULE}\n${s}x`,
		"above the box": (s) => `${s}x\n${RULE}\n❯ /x\n${RULE}`,
	};
	for (const token of TOKENS)
		for (const [name, wrap] of Object.entries(WRAPS))
			it(`${name}: ${JSON.stringify(token)}`, () => {
				const screen = wrap(rep(token, 65_536));
				expect(timed(() => classifyScreen(screen))).toBeLessThan(LIMIT_MS);
				expect(timed(() => classifyScreen(screen, { vim: true }))).toBeLessThan(
					LIMIT_MS,
				);
			});
});

describe("other text of a machine or of the owner is linear too", () => {
	it("a long run of blanks before a letter does not stall the message and delivery text", () => {
		for (const blank of [" ", "\t", "\u00a0"]) {
			const big = `${rep(blank, 500_000)}x`;
			expect(timed(() => sanitizeMessage(big))).toBeLessThan(LIMIT_MS);
			expect(timed(() => deliveryText(big))).toBeLessThan(LIMIT_MS);
		}
	});
	it("a push line with a long chain of secret-looking names is cut fast", () => {
		for (const token of ["a-", "token ", "token", "Bearer a-", "x_"])
			expect(timed(() => pushLine(rep(token, 4_000)))).toBeLessThan(LIMIT_MS);
		expect(pushLine("export DB_PASSWORD=hunter2 && run")).not.toContain(
			"hunter2",
		);
		expect(pushLine("curl -H 'Authorization: Bearer abc123' x")).not.toContain(
			"abc123",
		);
	});
	it("frontmatter and escape stripping stay fast", () => {
		for (const token of ["---\n", " ", "\n", ESC, `${ESC}[`, `${ESC}]`]) {
			const big = rep(token, 1_700_000);
			expect(timed(() => frontmatter(`---\n${big}`))).toBeLessThan(LIMIT_MS);
			expect(timed(() => stripAnsi(big))).toBeLessThan(LIMIT_MS);
		}
	});
});

describe("the linear helpers do what the patterns they replaced did", () => {
	// biome-ignore lint/suspicious/noControlCharactersInRegex: the pattern the helper replaced
	const DIM = /\x1b\[2m[\s\S]*?(?:\x1b\[22m|\x1b\[0m|\x1b\[m)/g;
	it("withoutDim equals the dim pattern on random mixtures", () => {
		const parts = [
			`${ESC}[2m`,
			`${ESC}[22m`,
			`${ESC}[0m`,
			`${ESC}[m`,
			`${ESC}[`,
			"a",
			"bc",
			"\n",
			"2m",
			"[",
		];
		let seed = 7;
		const next = () => {
			seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
			return seed;
		};
		for (let n = 0; n < 4_000; n++) {
			let s = "";
			for (let k = next() % 14; k > 0; k--) s += parts[next() % parts.length];
			expect(withoutDim(s), JSON.stringify(s)).toBe(s.replace(DIM, ""));
		}
	});
	it("trimBlanksEnd equals the blank pattern", () => {
		for (const s of [
			"",
			" ",
			"a",
			"a ",
			"a \t ",
			" a",
			"\ta\t",
			"a b  ",
			"\n ",
		])
			expect(trimBlanksEnd(s)).toBe(s.replace(/[ \t]+$/, ""));
	});
});
