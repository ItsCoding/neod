import type { UIMessage } from "ai";
import { describe, expect, it } from "vitest";
import {
	conversationMarkdown,
	exportFileName,
	hasTurnMarkdown,
	TOOL_INPUT_LIMIT,
	TOOL_RESULT_LIMIT,
	turnMarkdown,
} from "./transcript";

// The Markdown of an answer (Copy) and of a whole conversation (Export). Built from the stored messages only.

const message = (
	role: "user" | "assistant",
	parts: unknown[],
	id = `${role}-1`,
) => ({ id, role, parts }) as unknown as UIMessage;

const shell = (
	over: Record<string, unknown> = {},
	id = "call-1",
): Record<string, unknown> => ({
	type: "tool-host_shell",
	toolCallId: id,
	state: "output-available",
	input: { command: "uname -a" },
	output: { text: "Linux neo-host 6.12.0" },
	...over,
});

describe("turnMarkdown: an assistant answer", () => {
	it("is the text as written for a plain answer", () => {
		const md = turnMarkdown(
			message("assistant", [
				{ type: "text", text: "All **three** disks are fine." },
			]),
		);
		expect(md).toBe("All **three** disks are fine.");
	});

	it("draws a tool call as a fenced block with its name, input and result", () => {
		const md = turnMarkdown(message("assistant", [shell()]));
		expect(md).toBe(
			[
				"```text",
				"host_shell",
				"input:",
				"{",
				'  "command": "uname -a"',
				"}",
				"result:",
				"Linux neo-host 6.12.0",
				"```",
				"",
				"Approval: allowed",
			].join("\n"),
		);
	});

	it("keeps a fence inside the output intact by using a longer fence", () => {
		const output = "before\n```bash\necho hi\n```\nafter";
		const md = turnMarkdown(
			message("assistant", [shell({ output: { text: output } })]),
		);
		expect(md.startsWith("````text\n")).toBe(true);
		expect(md).toContain(output);
		expect(md).toContain("\n````\n");
		// The outer fence is the only one of four backticks: the inner ones never close it.
		const lines = md.split("\n");
		expect(lines.filter((line) => line === "````")).toHaveLength(1);
	});

	it("truncates a long output and says how much was cut", () => {
		const long = "x".repeat(TOOL_RESULT_LIMIT + 500);
		const md = turnMarkdown(
			message("assistant", [shell({ output: { text: long } })]),
		);
		expect(md).toContain("x".repeat(TOOL_RESULT_LIMIT));
		expect(md).not.toContain("x".repeat(TOOL_RESULT_LIMIT + 1));
		expect(md).toContain("[truncated: 500 more characters]");
	});

	it("cuts a long tool input too, and says how much was cut", () => {
		const command = "y".repeat(TOOL_INPUT_LIMIT + 500);
		const md = turnMarkdown(
			message("assistant", [shell({ input: { command }, output: undefined })]),
		);
		// The limit applies to the input's JSON: 4519 characters, of which 4000 are written (the framing takes 16 of them,
		// so 3984 of the command's characters), and 519 are noted.
		expect(md).not.toContain("y".repeat(TOOL_INPUT_LIMIT));
		expect(md).toContain("y".repeat(TOOL_INPUT_LIMIT - 16));
		expect(md).toContain("[truncated: 519 more characters]");
	});

	it("writes an approval as one line: asked, allowed or denied", () => {
		const denied = turnMarkdown(
			message("assistant", [
				shell({
					state: "output-available",
					outcome: "denied",
					output: undefined,
				}),
			]),
		);
		expect(denied).toContain("Approval: denied");

		const asked = turnMarkdown(
			message("assistant", [
				shell({ state: "input-available", output: undefined }),
			]),
			new Set(["call-1"]),
		);
		expect(asked).toContain("Approval: asked");
	});

	it("says a call still running at export time is still running, not that it has an approval state", () => {
		const md = turnMarkdown(
			message("assistant", [
				shell({ state: "input-available", output: undefined }),
			]),
		);
		expect(md).toContain("Approval: still running at export time");
		expect(md).not.toContain("Approval: running");
	});

	it("writes no approval line for a call that needed none", () => {
		const md = turnMarkdown(
			message("assistant", [
				{
					type: "tool-machine_use",
					toolCallId: "t9",
					state: "output-available",
					input: { machine: "web01" },
					output: { text: "ok" },
				},
			]),
		);
		expect(md).not.toContain("Approval");
		expect(md).toContain("machine_use");
	});

	it("lists the sources as a numbered list of links, and writes a plain address for http", () => {
		const md = turnMarkdown(
			message("assistant", [
				{ type: "text", text: "See the docs." },
				{ type: "source-url", url: "https://example.com/a", title: "Ex [A]" },
				{ type: "source-url", url: "http://plain.example.org/b", title: "" },
			]),
		);
		expect(md).toBe(
			[
				"See the docs.",
				"",
				"**Sources**",
				"",
				"1. [Ex \\[A\\]](https://example.com/a)",
				"2. plain.example.org: http://plain.example.org/b",
			].join("\n"),
		);
	});

	it("keeps a source's title on one line and its address free of spaces and angle brackets", () => {
		const md = turnMarkdown(
			message("assistant", [
				{
					type: "source-url",
					url: "https://example.com/a b>c",
					title: "Multi\n# Heading",
				},
			]),
		);
		expect(md).toBe(
			[
				"**Sources**",
				"",
				"1. [Multi # Heading](https://example.com/a%20b%3Ec)",
			].join("\n"),
		);
	});

	it("writes a failed run's sentence as a quote", () => {
		const md = turnMarkdown(
			message("assistant", [
				{ type: "error", message: "The model could not finish." },
			]),
		);
		expect(md).toBe("> The model could not finish.");
	});

	it("quotes every line of a failure sentence that runs over one line", () => {
		const md = turnMarkdown(
			message("assistant", [
				{
					type: "error",
					message: "The model could not finish.\nTry again later.",
				},
			]),
		);
		expect(md).toBe("> The model could not finish.\n> Try again later.");
	});

	it("is empty for an answer with nothing to write", () => {
		expect(turnMarkdown(message("assistant", []))).toBe("");
	});
});

describe("hasTurnMarkdown: whether an answer has anything to copy", () => {
	it("is false for an answer with no text, call, failure or source", () => {
		expect(
			hasTurnMarkdown(
				message("assistant", [
					{ type: "text", text: "  " },
					{ type: "reasoning", text: "thinking" },
				]),
			),
		).toBe(false);
	});

	it("is false for an answer that only calls a tool, or only failed", () => {
		expect(hasTurnMarkdown(message("assistant", [shell()]))).toBe(false);
		expect(
			hasTurnMarkdown(
				message("assistant", [{ type: "error", message: "The run failed." }]),
			),
		).toBe(false);
	});

	it("is true where the Assistant wrote something", () => {
		expect(
			hasTurnMarkdown(
				message("assistant", [shell(), { type: "text", text: "Done." }]),
			),
		).toBe(true);
	});
});

describe("conversationMarkdown: the whole chat", () => {
	it("writes the title, the date and level, then You and Assistant sections", () => {
		const md = conversationMarkdown(
			{
				title: "Disk check",
				createdAt: new Date(2026, 10, 23, 15, 33).getTime(),
				level: "normal",
			},
			[
				message("user", [{ type: "text", text: "Check the disks" }], "u1"),
				message("assistant", [{ type: "text", text: "All fine." }], "a1"),
			],
		);
		expect(md).toBe(
			[
				"# Disk check",
				"",
				"Date: 2026-11-23 15:33. Level: Normal.",
				"",
				"**You**",
				"",
				"Check the disks",
				"",
				"**Assistant**",
				"",
				"All fine.",
				"",
			].join("\n"),
		);
	});

	it("writes the tool block of an assistant turn in the same form as Copy", () => {
		const md = conversationMarkdown(
			{
				title: "Shell",
				createdAt: new Date(2026, 0, 2, 9, 5).getTime(),
				level: "auto",
			},
			[message("assistant", [shell()], "a1")],
		);
		expect(md).toContain("**Assistant**\n\n```text\nhost_shell\n");
		expect(md).toContain("Approval: allowed");
		expect(md).toContain("Level: Auto.");
	});

	it("names each file a message attached, with its size, and leaves its content out", () => {
		const md = conversationMarkdown(
			{
				title: "Files",
				createdAt: new Date(2026, 0, 2, 9, 5).getTime(),
				level: "normal",
			},
			[
				message(
					"user",
					[
						{ type: "text", text: "Read these" },
						{
							type: "attachment",
							id: "f1",
							name: "report.pdf",
							kind: "pdf",
							bytes: 2048,
						},
						{
							type: "attachment",
							id: "f2",
							name: "notes.txt",
							kind: "text",
							bytes: 3 * 1024 * 1024,
						},
					],
					"u1",
				),
			],
		);
		expect(md).toContain(
			[
				"**You**",
				"",
				"Read these",
				"",
				"Attachment: report.pdf (2 kB), content not exported.",
				"Attachment: notes.txt (3.1 MB), content not exported.",
			].join("\n"),
		);
	});

	it("names an attached file also when the message has no text", () => {
		const md = conversationMarkdown(
			{
				title: "Files",
				createdAt: new Date(2026, 0, 2, 9, 5).getTime(),
				level: "normal",
			},
			[
				message(
					"user",
					[
						{
							type: "attachment",
							id: "f1",
							name: "a.log",
							kind: "text",
							bytes: 900,
						},
					],
					"u1",
				),
			],
		);
		expect(md).toContain(
			"**You**\n\nAttachment: a.log (900 B), content not exported.",
		);
	});

	it("uses a placeholder title when the chat has none", () => {
		const md = conversationMarkdown(
			{
				title: "  ",
				createdAt: new Date(2026, 0, 2, 9, 5).getTime(),
				level: "ask",
			},
			[],
		);
		expect(md.startsWith("# Untitled chat\n")).toBe(true);
	});
});

describe("exportFileName", () => {
	it("keeps the title and removes characters a file name cannot hold", () => {
		expect(exportFileName("Disk check / backup: 2026?")).toBe(
			"Disk check backup 2026.md",
		);
	});

	it("falls back to a fixed name when nothing is left", () => {
		expect(exportFileName(" ... ")).toBe("conversation.md");
		expect(exportFileName("")).toBe("conversation.md");
	});

	it("prefixes a name Windows reserves as a device, so the file can be saved", () => {
		expect(exportFileName("CON")).toBe("_CON.md");
		expect(exportFileName("nul.txt")).toBe("_nul.txt.md");
		expect(exportFileName("com1")).toBe("_com1.md");
		expect(exportFileName("LPT9")).toBe("_LPT9.md");
	});

	it("leaves alone a name that only starts like a device name", () => {
		expect(exportFileName("Console")).toBe("Console.md");
		expect(exportFileName("COM10")).toBe("COM10.md");
		expect(exportFileName("LPT9 notes")).toBe("LPT9 notes.md");
	});

	it("removes the bidi control characters, which would reverse the name on screen", () => {
		expect(exportFileName("‮gnp.exe report⁩")).toBe("gnp.exe report.md");
		expect(exportFileName("a‎b؜c")).toBe("abc.md");
	});

	it("cuts a very long title to 80 characters", () => {
		const name = exportFileName("a".repeat(200));
		expect(name).toBe(`${"a".repeat(80)}.md`);
	});
});
