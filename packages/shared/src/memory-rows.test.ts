import { describe, expect, it } from "vitest";
import {
	MEMORY_FILE_MAX,
	MEMORY_NAME_MAX,
	MEMORY_TEXT_MAX,
	MemoryFolder,
	MemoryName,
	MemoryRepository,
	MemoryRow,
	MemoryTitle,
	repositoryKey,
} from "./memory.js";
import {
	bashModeOutput,
	cleanRemote,
	cutRow,
	cutText,
	homeVariants,
	plainName,
	prepareRow,
	printedFiles,
	resultsOf,
	shownFolder,
	splitRow,
	tildePath,
	titleOf,
	withoutPasteTags,
} from "./memory-rows.js";

const AT = "2026-12-20T10:00:00.000Z";
const base = { uuid: "aaaaaaaa-0000-4000-8000-000000000001", timestamp: AT };
const user = (content: unknown, extra: object = {}) => ({
	...base,
	type: "user",
	message: { role: "user", content },
	...extra,
});
const assistant = (part: unknown, extra: object = {}) => ({
	...base,
	type: "assistant",
	message: { id: "msg_1", role: "assistant", content: [part] },
	...extra,
});
const tool = (name: string, input: unknown, extra: object = {}) =>
	assistant({ type: "tool_use", id: "toolu_1", name, input }, extra);
const valid = (raw: unknown) => {
	const row = prepareRow(raw);
	if (row) expect(MemoryRow.safeParse(cutRow(row)).error).toBeUndefined();
	return row;
};

describe("prepareRow: what the owner typed", () => {
	it("keeps a typed message", () => {
		expect(
			valid(user("fix the login bug", { origin: { kind: "human" } })),
		).toEqual({
			uuid: base.uuid,
			at: Date.parse(AT),
			kind: "message",
			text: "fix the login bug",
			typed: true,
		});
		expect(valid(user([{ type: "text", text: "hello" }]))?.text).toBe("hello");
	});

	it("keeps a message typed while Claude was working, and no other attachment", () => {
		const queued = (attachment: object) => ({
			...base,
			type: "attachment",
			attachment,
		});
		expect(
			valid(
				queued({
					type: "queued_command",
					commandMode: "prompt",
					origin: { kind: "human" },
					prompt: "also the tests",
				}),
			),
		).toMatchObject({ kind: "message", text: "also the tests" });
		for (const attachment of [
			{ type: "queued_command", commandMode: "task-notification", prompt: "x" },
			{
				type: "queued_command",
				commandMode: "prompt",
				origin: { kind: "plugin" },
				prompt: "x",
			},
			{
				type: "queued_command",
				commandMode: "prompt",
				isMeta: true,
				prompt: "x",
			},
			{ type: "file", content: "x" },
			{ type: "hook_additional_context", content: ["x"] },
			{ type: "session_context", content: "x" },
		])
			expect(prepareRow(queued(attachment))).toBeNull();
	});

	it("turns a slash command into what was typed", () => {
		expect(
			valid(
				user(
					"<command-message>deploy</command-message>\n<command-name>/deploy</command-name>\n<command-args>staging now</command-args>",
				),
			),
		).toMatchObject({ kind: "message", text: "/deploy staging now" });
	});

	it("takes out what Claude Code put around the words", () => {
		expect(
			valid(
				user(
					"<system-reminder>\nSECRETFILE\n</system-reminder>\nplease look <ide_selection>lines of a file</ide_selection>",
				),
			)?.text,
		).toBe("please look");
		expect(
			prepareRow(user("<ide_opened_file>The user opened x</ide_opened_file>")),
		).toBeNull();
		expect(prepareRow(user("<system-reminder>unclosed"))).toBeNull();
		expect(
			valid(user("look\n<task-notification>\nOTHERS\n\nwords"))?.text,
		).toBe("look");
	});

	it("keeps what was typed and what was pasted, in any order", () => {
		const paste =
			'<pasted_content id="a1">\nTypeError: x is undefined\n</pasted_content id="a1">';
		for (const text of [
			`${paste}\nwhy does the build fail?`,
			`why does the build fail?\n${paste}`,
			`${paste}\nand\n${paste}`,
			paste,
		]) {
			const row = valid(user(text, { origin: { kind: "human" } }));
			expect(row).toMatchObject({ kind: "message", text });
		}
		expect(titleOf(`${paste}\nwhy does the build fail?`)).toBe(
			"why does the build fail?",
		);
		expect(titleOf(paste)).toBe("TypeError: x is undefined");
		expect(withoutPasteTags(`${paste}\nwhy?`)).toBe(
			"TypeError: x is undefined\nwhy?",
		);
	});

	it("drops only Claude Code's own blocks, wherever they stand", () => {
		expect(
			valid(
				user(
					'<pasted_content id="a1">\nlog\n<system-reminder>SECRETFILE</system-reminder>\n</pasted_content id="a1">\n<task-notification>DONE</task-notification>\nwhy?',
				),
			)?.text,
		).toBe(
			'<pasted_content id="a1">\nlog\n\n</pasted_content id="a1">\n\nwhy?',
		);
		for (const typed of [
			"<my-element> is not drawn, why?",
			"<user_id> has to be a number\nin every row",
			"what does the <system-reminder> tag do?\nand the next line?",
		])
			expect(valid(user(typed))?.text).toBe(typed);
	});

	it("marks a message as typed only where the transcript says a person typed it", () => {
		const queued = (attachment: object, row: object = {}) => ({
			...base,
			type: "attachment",
			attachment: {
				type: "queued_command",
				commandMode: "prompt",
				prompt: "also the tests",
				...attachment,
			},
			...row,
		});
		const human = { origin: { kind: "human" } };
		for (const [name, raw] of Object.entries({
			typed: user("x", { ...human, promptSource: "typed" }),
			"typed, no origin": user("x", { promptSource: "typed" }),
			"queued while Claude worked": user("x", {
				...human,
				promptSource: "queued",
			}),
			"an origin of a person": user("x", human),
			"a queued attachment": queued(human),
		}))
			expect(valid(raw), name).toMatchObject({ typed: true });
		for (const [name, raw] of Object.entries({
			"nothing says who": user("x the owner typed this"),
			"claude -p or the SDK": user("x", { ...human, promptSource: "sdk" }),
			"an SDK program": user("x", { ...human, entrypoint: "sdk-cli" }),
			"a source this code does not know": user("x", {
				...human,
				promptSource: "scheduled",
			}),
			"queued without a person": user("x", { promptSource: "queued" }),
			"a queued attachment of nobody": queued({}),
			"a queued attachment of the SDK": queued(human, {
				entrypoint: "sdk-ts",
			}),
		})) {
			const row = valid(raw);
			expect(row, name).toMatchObject({ kind: "message" });
			expect(row, name).not.toHaveProperty("typed");
		}
		// only a message can be a person's words
		expect(
			valid(assistant({ type: "text", text: "done" }, human)),
		).not.toHaveProperty("typed");
	});

	it("leaves out rows nobody typed", () => {
		for (const raw of [
			user("x", { isMeta: true }),
			user("x", { isCompactSummary: true }),
			user("x", { isVisibleInTranscriptOnly: true }),
			user("x", { isSynthetic: true }),
			user("x", { origin: { kind: "task-notification" } }),
			user("x", { promptSource: "system" }),
			user("[Request interrupted by user]"),
			user("[Request interrupted by user for tool use]"),
			user(
				"This session is being continued from a previous conversation that ran out of context.",
			),
			user("<task-notification><status>done</status></task-notification>"),
			user('<teammate-message teammate_id="b">do it</teammate-message>'),
			user("<local-command-stdout>output</local-command-stdout>"),
			user("<bash-stdout>out</bash-stdout><bash-stderr></bash-stderr>"),
			user('<pasted_content id="a1">\n \n</pasted_content id="a1">'),
			user(
				"<bash-input>cat ../x</bash-input>\n<persisted-output>x</persisted-output>",
			),
			user([{ type: "image", source: { type: "base64", data: "AAAA" } }]),
			user([{ type: "document", source: { data: "AAAA" } }]),
			user([{ type: "tool_result", tool_use_id: "toolu_1", content: "x" }]),
			user("   "),
			{ ...base, type: "system", content: "x" },
			{ ...base, type: "summary", summary: "x" },
			{ ...base, type: "file-history-snapshot" },
			{ ...base, type: "api-request-blob", message: { content: "x" } },
			{ ...base, type: "progress" },
			{ ...base, type: "something-new", message: { content: "x" } },
			{ type: "user", message: { role: "user", content: "no uuid" } },
			{ ...user("x"), uuid: "not a uuid/../" },
			{ ...user("x"), timestamp: "yesterday" },
			null,
			"text",
			7,
			[],
		])
			expect(prepareRow(raw), JSON.stringify(raw)).toBeNull();
	});
});

describe("prepareRow: answers and tools", () => {
	it("keeps an answer, not thinking, not an API error or a made-up answer", () => {
		expect(valid(assistant({ type: "text", text: "Done." }))).toMatchObject({
			kind: "answer",
			text: "Done.",
		});
		for (const raw of [
			assistant({ type: "thinking", thinking: "private" }),
			assistant({ type: "redacted_thinking", data: "x" }),
			assistant({ type: "text", text: "  " }),
			assistant(
				{ type: "text", text: "API Error" },
				{ isApiErrorMessage: true },
			),
			{
				...base,
				type: "assistant",
				message: {
					model: "<synthetic>",
					content: [{ type: "text", text: "No response requested." }],
				},
			},
			assistant({ type: "server_tool_use", name: "web_search", input: {} }),
			assistant({ type: "web_search_tool_result", content: [] }),
		])
			expect(prepareRow(raw)).toBeNull();
	});

	it("keeps a command with what it printed", () => {
		expect(
			valid({ ...tool("Bash", { command: "pnpm build" }), toolOutput: "ok" }),
		).toMatchObject({ kind: "command", text: "pnpm build", output: "ok" });
		expect(valid(tool("PowerShell", { command: "Get-Process" }))).toMatchObject(
			{ kind: "command", text: "Get-Process" },
		);
		expect(prepareRow(tool("Bash", { command: "  " }))).toBeNull();
		expect(prepareRow(tool("Bash", {}))).toBeNull();
	});

	it("gives a command that only prints files as a read: the name, no output", () => {
		const read = (command: string) =>
			valid({ ...tool("Bash", { command }), toolOutput: "CONTENT" });
		expect(read("cat src/a.ts")).toEqual({
			uuid: base.uuid,
			at: Date.parse(AT),
			kind: "read",
			text: "",
			file: "src/a.ts",
		});
		expect(read("cat a.ts b.ts")).toMatchObject({
			kind: "read",
			file: "a.ts",
			text: "a.ts\nb.ts",
		});
		expect(read("grep -rn TODO src")).toMatchObject({
			kind: "read",
			file: "src",
			text: "grep -rn TODO src",
		});
		expect(JSON.stringify(read("cat x | head -20"))).not.toContain("CONTENT");
	});

	it("keeps the changes", () => {
		expect(
			valid(
				tool("Edit", {
					file_path: "/p/a.ts",
					old_string: "one",
					new_string: "two",
				}),
			),
		).toMatchObject({
			kind: "change",
			file: "/p/a.ts",
			text: "--- before\none\n+++ after\ntwo",
		});
		expect(
			valid(
				tool("MultiEdit", {
					file_path: "/p/a.ts",
					edits: [
						{ old_string: "a", new_string: "b" },
						{ old_string: "c", new_string: "d" },
					],
				}),
			)?.text,
		).toBe("--- before\na\n+++ after\nb\n--- before\nc\n+++ after\nd");
		expect(
			valid(tool("Write", { file_path: "/p/n.ts", content: "new" })),
		).toMatchObject({ kind: "change", file: "/p/n.ts", text: "new" });
		expect(
			valid(
				tool("NotebookEdit", {
					notebook_path: "/p/n.ipynb",
					new_source: "x=1",
				}),
			),
		).toMatchObject({ kind: "change", file: "/p/n.ipynb", text: "x=1" });
		expect(
			valid(
				tool("NotebookEdit", {
					notebook_path: "/p/n.ipynb",
					new_source: "",
					edit_mode: "delete",
				}),
			)?.text,
		).toBe("(cell deleted)");
		expect(
			prepareRow(tool("Write", { file_path: "/p/e", content: "" })),
		).toBeNull();
		expect(prepareRow(tool("Write", { content: "x" }))).toBeNull();
		expect(prepareRow(tool("Edit", { file_path: "/p/a" }))).toBeNull();
	});

	it("gives for reading tools, web and MCP tools only the name and the target", () => {
		const read = (name: string, input: object) =>
			valid({ ...tool(name, input), toolOutput: "RESULT" });
		expect(read("Read", { file_path: "/p/a", limit: 3 })).toMatchObject({
			kind: "read",
			text: "",
			file: "/p/a",
		});
		expect(read("Grep", { pattern: "login", path: "/p" })).toMatchObject({
			kind: "read",
			text: "Grep: login",
			file: "/p",
		});
		expect(read("Glob", { pattern: "**/*.ts" })?.text).toBe("Glob: **/*.ts");
		expect(
			read("WebFetch", {
				url: "https://u:pw@example.com/a/b?token=SECRET#frag",
				prompt: "PROMPT",
			})?.text,
		).toBe("WebFetch: https://example.com/a/b");
		expect(read("WebFetch", { url: "not a url" })?.text).toBe("WebFetch");
		expect(read("WebSearch", { query: "vite config" })?.text).toBe(
			"WebSearch: vite config",
		);
		expect(read("mcp__notes__save", { text: "PAYLOAD", path: "/x" })).toEqual({
			uuid: base.uuid,
			at: Date.parse(AT),
			kind: "read",
			text: "mcp__notes__save",
		});
		for (const raw of [
			tool("Task", { prompt: "x" }),
			tool("Agent", { prompt: "x" }),
			tool("TodoWrite", { todos: [] }),
			tool("AskUserQuestion", { questions: [] }),
			tool("ExitPlanMode", { plan: "x" }),
			tool("Skill", { skill: "x" }),
			tool("not a name", { command: "x" }),
		])
			expect(prepareRow(raw)).toBeNull();
		// a tool that is new gives its name and nothing it was given
		expect(read("SomethingNew", { command: "x" })).toMatchObject({
			kind: "read",
			text: "SomethingNew",
		});
	});

	it("names the lane of a subagent", () => {
		expect(
			valid(user("sub task", { isSidechain: true, agentId: "a1b2" }))?.lane,
		).toBe("a1b2");
		expect(valid({ ...user("sub task"), lane: "x9" })?.lane).toBe("x9");
		expect(valid(user("x", { isSidechain: true }))?.lane).toBe("agent");
	});
});

describe("printedFiles", () => {
	const files = (command: string) => printedFiles(command)?.files ?? null;

	it("knows the commands that only print files", () => {
		for (const [command, expected] of [
			["cat a", ["a"]],
			["cat -n src/a.ts", ["src/a.ts"]],
			["head -n 20 a.txt", ["a.txt"]],
			["head -20 a.txt", ["a.txt"]],
			["tail -c 100 log", ["log"]],
			["less +5 file", ["file"]],
			["more file", ["file"]],
			["nl -ba file", ["file"]],
			["bat --style=plain file", ["file"]],
			["sed -n '1,200p' src/x.ts", ["src/x.ts"]],
			["sed -n -e '5p' -e '9p' x", ["x"]],
			["sed -n '/^start/,/^end/p' x", ["x"]],
			["sed 's/a/b/' x", ["x"]],
			["Get-Content -Path .\\a.ps1 -TotalCount 5", [".\\a.ps1"]],
			["gc a.ps1", ["a.ps1"]],
			["type a.ps1", ["a.ps1"]],
			["cd /p && cat a", ["a"]],
			['echo "---"; cat a; echo; cat b', ["a", "b"]],
			["cat a | head -5", ["a"]],
			["cat a | grep -v x | sort | uniq", ["a"]],
			["cat < a", ["a"]],
			["cat a 2>/dev/null", ["a"]],
			["cat 'with space.txt'", ["with space.txt"]],
			["sudo cat /etc/hosts", ["/etc/hosts"]],
			["LANG=C cat a", ["a"]],
			["cat a\ncat b", ["a", "b"]],
		] as [string, string[]][])
			expect(files(command), command).toEqual(expected);
	});

	it("knows searches that print what is in files", () => {
		for (const command of [
			"grep -rn password .",
			"grep foo a b",
			"grep -r foo",
			"rg TODO",
			"rg -n 'a|b' src",
			"Select-String -Path a -Pattern x",
		])
			expect(printedFiles(command)?.search, command).toBe(command);
	});

	it("takes everything else for a command", () => {
		for (const command of [
			"pnpm build",
			"ls -la",
			"cat",
			"cat a > b",
			"cat a >> b",
			"cat > a <<EOF\nx\nEOF",
			"cat <<EOF\nx\nEOF",
			"cat $(ls)",
			"cat `ls`",
			"cat a && rm a",
			"cat a; pnpm test",
			"cat a | sh",
			"cat a | tee b",
			"cat a | xargs rm",
			"sed -i s/a/b/ x",
			"sed --in-place s/a/b/ x",
			"sed -n 'w out' x",
			"cat a &",
			"grep",
			"git show HEAD:a",
			"echo hi",
			"cd /p",
			"for f in *; do cat $f; done",
			"cat 'unclosed",
		])
			expect(printedFiles(command), command).toBeNull();
	});
});

describe("the results of tool calls", () => {
	it("takes what a command printed", () => {
		expect(
			resultsOf({
				type: "user",
				message: {
					content: [
						{ type: "tool_result", tool_use_id: "t1", content: "model saw" },
					],
				},
				toolUseResult: { stdout: "out", stderr: "err", isImage: false },
			}),
		).toEqual([{ id: "t1", output: "out\nerr" }]);
	});

	it("leaves out pictures and what Claude Code added", () => {
		expect(
			resultsOf({
				type: "user",
				message: {
					content: [{ type: "tool_result", tool_use_id: "t1", content: "x" }],
				},
				toolUseResult: { stdout: "iVBORw0KGgo", stderr: "", isImage: true },
			}),
		).toEqual([{ id: "t1", output: "" }]);
		expect(
			resultsOf({
				type: "user",
				message: {
					content: [
						{
							type: "tool_result",
							tool_use_id: "t2",
							content: [
								{ type: "text", text: "Exit code 1\nboom" },
								{ type: "image", source: { data: "AAAA" } },
								{
									type: "text",
									text: "<system-reminder>ctx</system-reminder>",
								},
							],
						},
					],
				},
				toolUseResult: "Error: Exit code 1",
			}),
		).toEqual([{ id: "t2", output: "Exit code 1\nboom" }]);
		expect(resultsOf({ type: "assistant" })).toEqual([]);
		expect(resultsOf(null)).toEqual([]);
	});

	it("takes what a command typed with ! printed", () => {
		expect(
			bashModeOutput(
				user("<bash-stdout>out</bash-stdout><bash-stderr>e</bash-stderr>", {
					parentUuid: "p1",
				}),
			),
		).toEqual({ parent: "p1", output: "out\ne" });
		expect(bashModeOutput(user("hello"))).toBeNull();
	});
});

describe("splitRow", () => {
	it("gives each part of a row a uuid of its own that stays", () => {
		const row = {
			...base,
			type: "assistant",
			message: {
				content: [
					{ type: "thinking", thinking: "x" },
					{ type: "text", text: "a" },
					{ type: "tool_use", id: "t", name: "Bash", input: { command: "ls" } },
				],
			},
		};
		const parts = splitRow(row).map((part) => prepareRow(part)?.uuid ?? null);
		expect(parts).toEqual([null, `${base.uuid}.1`, `${base.uuid}.2`]);
		expect(splitRow(row).length).toBe(3);
		expect(splitRow(user("x"))).toEqual([user("x")]);
		expect(splitRow(null)).toEqual([]);
	});
});

describe("cutting", () => {
	it("cuts in the middle and says so", () => {
		const long = `START${"a".repeat(MEMORY_TEXT_MAX)}END`;
		const cut = cutText(long);
		expect(cut.cut).toBe(true);
		expect(cut.text.length).toBeLessThanOrEqual(MEMORY_TEXT_MAX);
		expect(cut.text.startsWith("START")).toBe(true);
		expect(cut.text.endsWith("END")).toBe(true);
		expect(cutText("short")).toEqual({ text: "short", cut: false });
	});

	it("never splits a character in two", () => {
		for (const max of [50, 51, 52, 53]) {
			const { text } = cutText("😀".repeat(200), max);
			expect(text.length).toBeLessThanOrEqual(max);
			expect(/\p{Cs}/u.test(text)).toBe(false);
		}
	});

	it("cuts both texts of a row", () => {
		const long = "x".repeat(MEMORY_TEXT_MAX + 1);
		const row = cutRow({
			uuid: "u",
			at: 1,
			kind: "command",
			text: "ls",
			output: long,
		});
		expect(row.cut).toBe(true);
		expect(MemoryRow.safeParse(row).success).toBe(true);
		expect(
			cutRow({ uuid: "u", at: 1, kind: "answer", text: "a" }).cut,
		).toBeUndefined();
	});

	it("leaves a too long file name out", () => {
		const row = valid(
			tool("Read", { file_path: "a".repeat(MEMORY_FILE_MAX + 1) }),
		);
		expect(row).toBeNull();
	});
});

describe("names, titles, folders and addresses", () => {
	it("makes any folder name one neod takes", () => {
		for (const [raw, expected] of [
			["garden-planner", "garden-planner"],
			["a/b\\c", "a b c"],
			[" x\u0000y\u200bz ", "x yz"],
			["..", "folder"],
			[".", "folder"],
			["~", "folder"],
			["", "folder"],
			["\u200b", "folder"],
			["thumbs 👍️ up", "thumbs 👍 up"],
			["a\u00a0b", "a b"],
		] as [string, string][]) {
			expect(plainName(raw), JSON.stringify(raw)).toBe(expected);
			expect(MemoryName.safeParse(plainName(raw)).success).toBe(true);
		}
		for (const raw of [
			"n".repeat(500),
			"😀".repeat(100),
			`${"a".repeat(119)}😀`,
		])
			expect(MemoryName.safeParse(plainName(raw)).success).toBe(true);
		expect(plainName("n".repeat(500)).length).toBe(MEMORY_NAME_MAX);
	});

	it("makes a one-line title without slashes", () => {
		const title = titleOf(
			"\n  Fix /home/user/x and a\\b\tnow\u2028more\nsecond",
		);
		expect(title).toBe("Fix home user x and a b now more");
		expect(MemoryTitle.safeParse(title).success).toBe(true);
		expect(titleOf("x".repeat(500)).length).toBe(200);
		expect(titleOf("   ")).toBe("");
	});

	it("turns a remote into the address neod takes, the same repository as before", () => {
		for (const remote of [
			"git@github.com:owner/repo.git",
			"https://user:token@github.com/owner/repo.git",
			"ssh://git@git.example.com:22/group/sub/repo/",
			"ssh://git@git.example.com:2222/repo",
			"https://example.com:443/a/b?x=1#y",
			"git+ssh://git@Example.COM./a/b",
			"git://example.com/a.git",
			"http://[fd00::1]:8080/a/b",
			"/srv/git/repo",
			"file:///srv/git/repo",
			"C:\\repos\\x",
			"c:/repos/x",
			"host:user:pw@x/y",
			"user:pw@host:path",
			"",
			"https://example.com",
			"https://example.com/..",
			"https://example.com/a/../b",
			"ftp://example.com/a",
			"example.com/owner/repo",
			"https://exa mple.com/a",
		]) {
			const key = repositoryKey(remote);
			const cleaned = cleanRemote(remote);
			expect(cleaned, remote).toBe(key === null ? null : `https://${key}`);
			if (cleaned !== null)
				expect(MemoryRepository.safeParse(cleaned).success, remote).toBe(true);
		}
	});

	it("writes the home folder as ~, also through a link", () => {
		const homes = homeVariants("/home/user", "/var/home/user");
		expect(tildePath("/home/user/work/a", homes)).toBe("~/work/a");
		expect(tildePath("/var/home/user/work/a", homes)).toBe("~/work/a");
		expect(tildePath("/home/user", homes)).toBe("~");
		expect(tildePath("/home/username/a", homes)).toBe("/home/username/a");
		const atomic = homeVariants("/var/home/user", null);
		expect(tildePath("/home/user/a", atomic)).toBe("~/a");
		const mac = homeVariants("/var/root", "/private/var/root");
		expect(tildePath("/private/var/root/a", mac)).toBe("~/a");
		const win = homeVariants("C:\\Users\\user", null);
		expect(tildePath("c:\\users\\user\\code\\a", win)).toBe("~/code/a");
		const link = homeVariants("/Users/user", "/Volumes/data/user");
		expect(tildePath("/Volumes/data/user/a", link)).toBe("~/a");
	});

	it("shows a folder only as neod takes it", () => {
		const homes = homeVariants("/home/user", null);
		expect(shownFolder("/home/user/work/a", homes)).toBe("~/work/a");
		expect(shownFolder("/srv/work/a", homes)).toBe("/srv/work/a");
		for (const path of [
			"/home/other/a",
			"/Users/other/a",
			"/root/a",
			"C:\\Users\\other\\a",
			"/srv/a\u0000b",
			"",
			`/srv/${"a".repeat(400)}`,
		])
			expect(shownFolder(path, homes), path).toBeUndefined();
		for (const path of ["/home/user/work/a", "/srv/work/a"])
			expect(MemoryFolder.safeParse(shownFolder(path, homes)).success).toBe(
				true,
			);
	});
});
