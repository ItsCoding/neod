import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MemoryImportPreview } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { type BuildZipEntry, buildZip } from "../../files/zip-test-support.js";
import { listElements } from "./json-list.js";
import { type CutChat, type ReadEvent, readExport } from "./read.js";
import { threadReader } from "./reader.js";
import {
	chatgptChat,
	claudeChat,
	exportZip,
	json,
	SECOND,
} from "./test-support.js";

let dir: string;
let files = 0;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-import-"));
});
afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

const NOW = (SECOND + 100_000) * 1000;

const stage = (zip: Buffer) => {
	const path = join(dir, `${files++}.zip`);
	writeFileSync(path, zip);
	return path;
};

async function read(
	zip: Buffer,
	mode: "check" | "import" = "check",
): Promise<ReadEvent[]> {
	const events: ReadEvent[] = [];
	for await (const event of readExport({ path: stage(zip), mode, now: NOW }))
		events.push(event);
	return events;
}

async function preview(zip: Buffer): Promise<MemoryImportPreview> {
	const last = (await read(zip)).at(-1);
	if (last?.type !== "done") throw new Error(JSON.stringify(last));
	return last.preview;
}

async function chats(zip: Buffer): Promise<CutChat[]> {
	return (await read(zip, "import")).flatMap((event) =>
		event.type === "chat" ? [event.chat] : [],
	);
}

async function refusal(zip: Buffer): Promise<string> {
	for (const mode of ["check", "import"] as const) {
		const events = await read(zip, mode);
		const last = events.at(-1);
		if (last?.type !== "refused")
			throw new Error(`${mode}: ${JSON.stringify(last)}`);
		// never half an import: nothing was handed out before the refusal of the check
		if (mode === "check")
			expect(events.filter((e) => e.type === "chat")).toHaveLength(0);
	}
	const last = (await read(zip)).at(-1);
	return last?.type === "refused" ? last.message : "";
}

const two = [
	{ id: "u1", text: "How do I list files?", at: 1 },
	{ id: "a1", role: "assistant", text: "Use ls.", at: 2 },
];

describe("a ChatGPT export", () => {
	test("is counted: chats, messages, from when to when, what is left out", async () => {
		const zip = exportZip([
			chatgptChat("c1", two),
			chatgptChat(
				"c2",
				[
					{ id: "sys", role: "system", text: "hidden instructions" },
					{
						id: "u2",
						at: 500,
						more: {
							content: {
								content_type: "multimodal_text",
								parts: [
									{ content_type: "image_asset_pointer", asset_pointer: "f" },
									"What is on this picture?",
								],
							},
							metadata: { attachments: [{ id: "f", name: "cat.png" }] },
						},
					},
					{
						id: "call",
						role: "assistant",
						more: {
							recipient: "python",
							content: { content_type: "code", text: "print(1)" },
						},
					},
					{
						id: "out",
						role: "tool",
						more: {
							content: { content_type: "execution_output", text: "1" },
						},
					},
					{ id: "a2", role: "assistant", text: "A cat.", at: 600 },
				],
				{
					branches: [
						{
							under: "u2",
							said: { id: "a2old", role: "assistant", text: "A dog." },
						},
					],
				},
			),
			chatgptChat("c3", []),
		]);
		expect(await preview(zip)).toEqual({
			source: "chatgpt",
			chats: 2,
			messages: 4,
			firstAt: (SECOND + 1) * 1000,
			lastAt: (SECOND + 600) * 1000,
			attachments: 1,
			empty: 1,
			tooLarge: 0,
			otherVersions: 1,
			otherParts: 2,
		});
		const [first, second] = await chats(zip);
		expect(first?.title).toBe("Chat c1");
		expect(first?.rows.map((r) => [r.kind, r.text, r.at])).toEqual([
			["message", "How do I list files?", (SECOND + 1) * 1000],
			["answer", "Use ls.", (SECOND + 2) * 1000],
		]);
		expect(second?.rows.map((r) => r.text)).toEqual([
			"What is on this picture?",
			"A cat.",
		]);
	});

	test("nothing of it is marked as typed by the owner", async () => {
		const [chat] = await chats(exportZip([chatgptChat("c1", two)]));
		expect(chat?.rows.every((r) => r.typed === undefined)).toBe(true);
	});

	test("shards are read in their order", async () => {
		const zip = buildZip([
			{
				name: "conversations-001.json",
				data: json([chatgptChat("b", two)]),
				method: 8,
			},
			{
				name: "conversations-000.json",
				data: json([chatgptChat("a", two)]),
				method: 8,
			},
			{ name: "export_manifest.json", data: json({ export_files: [] }) },
		]);
		expect((await chats(zip)).map((c) => c.title)).toEqual([
			"Chat a",
			"Chat b",
		]);
	});

	test("an export zipped anew with a folder around it is taken", async () => {
		const zip = buildZip([
			{
				name: "export/conversations.json",
				data: json([chatgptChat("a", two)]),
			},
			{ name: "__MACOSX/export/conversations.json", data: Buffer.from("junk") },
		]);
		expect((await preview(zip)).chats).toBe(1);
	});

	test.each([
		["id", { id: undefined, conversation_id: undefined }],
		["mapping", { mapping: undefined }],
		["current_node", { current_node: undefined }],
		["create_time", { create_time: undefined, update_time: undefined }],
	])("a chat without %s refuses the whole file", async (field, change) => {
		const zip = exportZip([
			chatgptChat("good", two),
			chatgptChat("bad", two, { more: change }),
		]);
		const message = await refusal(zip);
		// a chat without a mapping is of no service neod knows
		expect(message).toContain(
			field === "mapping" ? "not an export" : `"${field}"`,
		);
		expect(message).toContain("Nothing was imported.");
		expect(message).not.toContain("list files");
	});

	test.each([
		["an id", { id: undefined }],
		["an author", { author: undefined }],
		["a content", { content: undefined }],
		["parts", { content: { content_type: "text" } }],
	])("a message without %s refuses the whole file", async (_, change) => {
		const zip = exportZip([
			chatgptChat("good", two),
			chatgptChat("bad", [{ id: "u9", more: change }]),
		]);
		// the check reads the shown messages too
		const events = await read(zip);
		expect(events.at(-1)?.type).toBe("refused");
	});

	test("a tree that does not fit together is refused", async () => {
		const loop = chatgptChat("c", two);
		(loop.mapping.u1 as { parent: string }).parent = "a1";
		expect(await refusal(exportZip([loop]))).toContain("do not fit together");
		const gone = chatgptChat("c", two, { more: { current_node: "nowhere" } });
		expect(await refusal(exportZip([gone]))).toContain("do not fit together");
	});
});

describe("a claude.ai export", () => {
	const said = [
		{ id: "m1", text: "Name a bird.", at: 1 },
		{
			id: "m2",
			role: "assistant",
			at: 2,
			more: {
				content: [
					{ type: "thinking", thinking: "secret thoughts" },
					{ type: "tool_use", name: "search", input: {} },
					{ type: "tool_result", content: [] },
					{ type: "text", text: "A heron." },
				],
				text: "This block is not supported.",
			},
		},
		{
			id: "m3",
			at: 3,
			text: "And from this file?",
			more: {
				attachments: [
					{ file_name: "a.txt", extracted_content: "INSIDE-THE-FILE" },
				],
				files: [{ file_name: "b.png" }],
			},
		},
	];

	test("only the words are taken; files are counted and nothing of them is read", async () => {
		const zip = exportZip([claudeChat("c1", said)]);
		expect(await preview(zip)).toMatchObject({
			source: "claude-web",
			chats: 1,
			messages: 3,
			attachments: 2,
			otherParts: 3,
		});
		const [chat] = await chats(zip);
		expect(chat?.rows.map((r) => [r.kind, r.text])).toEqual([
			["message", "Name a bird."],
			["answer", "A heron."],
			["message", "And from this file?"],
		]);
		expect(JSON.stringify(chat)).not.toContain("INSIDE-THE-FILE");
	});

	test.each(["uuid", "created_at", "chat_messages"])(
		"a chat without %s refuses the whole file",
		async (field) => {
			const zip = exportZip([
				claudeChat("good", said),
				claudeChat("bad", said, { more: { [field]: undefined } }),
			]);
			const message = await refusal(zip);
			expect(message).toContain("Nothing was imported.");
		},
	);

	test.each([
		{ uuid: undefined },
		{ sender: undefined },
		{ created_at: "yesterday" },
		{ content: undefined, text: undefined },
	])("a message with %j refuses the whole file", async (change) => {
		const zip = exportZip([claudeChat("bad", [{ id: "m", more: change }])]);
		expect(await refusal(zip)).toContain("Claude");
	});

	test("the two kinds are not mixed", async () => {
		const zip = exportZip([chatgptChat("a", two), claudeChat("b", said)]);
		expect(await refusal(zip)).toContain("not an export");
	});
});

describe("secrets", () => {
	const key = `sk-ant-api03-${"A1b2C3d4".repeat(12)}`;
	const env =
		"DATABASE_PASSWORD=hunter2-very-secret\nAPI_TOKEN=abc123def456ghi";

	test.each(["chatgpt", "claude"])(
		"are cut from every text of %s",
		async (service) => {
			const said = [
				{ id: "u1", text: `my key is ${key}` },
				{ id: "a1", role: "assistant", text: `your file:\n${env}` },
			];
			const chat =
				service === "chatgpt"
					? chatgptChat("c", said, { title: `key ${key}` })
					: claudeChat("c", said, { title: `key ${key}` });
			const [cut] = await chats(exportZip([chat]));
			const all = JSON.stringify(cut);
			for (const secret of [key, "hunter2-very-secret", "abc123def456ghi"])
				expect(all).not.toContain(secret);
			expect(all).toContain("secret removed");
		},
	);

	test("a title is one line without controls", async () => {
		const [cut] = await chats(
			exportZip([chatgptChat("c", two, { title: "a\nb\u0007c d" })]),
		);
		expect(cut?.title).toBe("a b c d");
	});
});

describe("hostile and broken files", () => {
	const good = json([chatgptChat("c1", two)]);
	const conversations = (more: Partial<BuildZipEntry> = {}) => ({
		name: "conversations.json",
		data: good,
		method: 8 as const,
		...more,
	});

	test.each([
		["not a zip", Buffer.from("hello, this is not an archive at all")],
		["cut off", buildZip([conversations()]).subarray(0, 120)],
		["without its end", buildZip([conversations()]).subarray(0, -30)],
		["without conversations", buildZip([{ name: "user.json", data: good }])],
		[
			"a name that leads outside",
			buildZip([conversations(), { name: "../x" }]),
		],
		["an absolute name", buildZip([conversations(), { name: "/etc/passwd" }])],
		["encrypted", buildZip([conversations({ flags: 0x0801 })])],
		["two conversations.json", buildZip([conversations(), conversations()])],
		[
			"a conversations.json in two places",
			buildZip([
				conversations(),
				conversations({ name: "x/conversations.json" }),
			]),
		],
		[
			"a whole and a part",
			buildZip([
				conversations(),
				conversations({ name: "conversations-000.json" }),
			]),
		],
		[
			"a part that is missing",
			buildZip([
				conversations({ name: "conversations-000.json" }),
				conversations({ name: "conversations-002.json" }),
			]),
		],
		["a size that says less", buildZip([conversations({ declaredSize: 10 })])],
		[
			"a size that says more",
			buildZip([conversations({ declaredSize: good.length + 10 })]),
		],
		["a link", buildZip([conversations({ mode: 0o120777, method: 0 })])],
		[
			"text that is not UTF-8",
			buildZip([
				conversations({
					data: Buffer.concat([
						good.subarray(0, 40),
						Buffer.from([0xff, 0xfe, 0xc0]),
						good.subarray(40),
					]),
				}),
			]),
		],
		[
			"a list that is cut off",
			buildZip([conversations({ data: good.subarray(0, good.length - 40) })]),
		],
		["not a list", buildZip([conversations({ data: json({ a: 1 }) })])],
		["a list of numbers", buildZip([conversations({ data: json([1, 2]) })])],
		[
			"broken JSON inside",
			buildZip([conversations({ data: Buffer.from("[{a}]") })]),
		],
		["no chats", buildZip([conversations({ data: json([]) })])],
		[
			"a bomb",
			buildZip([
				conversations(),
				{ name: "big.bin", data: Buffer.alloc(40 * 1024 * 1024), method: 8 },
			]),
		],
	])("%s: refused with a plain sentence", async (_, zip) => {
		const message = await refusal(zip);
		expect(message).toMatch(/Nothing was imported\.$/);
		expect(message.length).toBeLessThanOrEqual(300);
		expect(message).not.toMatch(/\/etc|passwd|list files|\.\.\//);
	});
});

describe("a chat over a limit", () => {
	const limits = { chars: 1000, depth: 4, containers: 20 };
	const list = async (text: string, size = 7) => {
		const chunks = async function* () {
			const bytes = Buffer.from(text);
			for (let at = 0; at < bytes.length; at += size)
				yield bytes.subarray(at, at + size);
		};
		const found: unknown[] = [];
		for await (const element of listElements(chunks(), limits))
			found.push(element === null ? null : JSON.parse(element));
		return found;
	};
	const long = { a: "x".repeat(2000) };
	const deep = { a: [[[[1]]]] };
	const many = { a: Array.from({ length: 30 }, () => ({})) };

	test.each([
		["too long", long],
		["nested too deeply", deep],
		["of too many objects", many],
	])("%s is passed over, the others are read", async (_, big) => {
		expect(await list(JSON.stringify([{ n: 1 }, big, { n: 2 }, big]))).toEqual([
			{ n: 1 },
			null,
			{ n: 2 },
			null,
		]);
	});

	test("at the limit is read; braces in a text do not count", async () => {
		const fits = { a: [[[1]]], b: "{[{[{[{[{[{[".repeat(20) };
		expect(await list(JSON.stringify([fits]))).toEqual([fits]);
	});

	test("that is cut off still refuses the file", async () => {
		await expect(list(`[${JSON.stringify(long).slice(0, -1)}`)).rejects.toThrow(
			"cut off",
		);
	});

	/** An export whose chats are `chats`, written as texts. */
	const raw = (...chats: string[]) =>
		buildZip([
			{
				name: "conversations.json",
				data: Buffer.from(`[${chats.join(",")}]`),
				method: 8,
			},
		]);
	const good = JSON.stringify(chatgptChat("good", two));
	const extra = (value: string) =>
		`${JSON.stringify(chatgptChat("big", two)).slice(0, -1)},"x":${value}}`;
	const bigs = [
		["too deep", extra(`${"[".repeat(200)}${"]".repeat(200)}`)],
		["too many objects", extra(`[${"{},".repeat(600_000)}{}]`)],
		["too long", extra(`"${"y".repeat(17 * 1024 * 1024)}"`)],
	];

	test.each(bigs)("%s is left out and counted", async (_, big) => {
		const zip = raw(good, big as string, good);
		expect(await preview(zip)).toMatchObject({ chats: 2, tooLarge: 1 });
		expect(await chats(zip)).toHaveLength(2);
	});

	test("alone refuses the file, and says why", async () => {
		expect(await refusal(raw(bigs[0]?.[1] as string))).toBe(
			"Every chat in this export is too large to import. Nothing was imported.",
		);
	});

	test("beside an empty one does not say that every chat is too large", async () => {
		const empty = JSON.stringify(chatgptChat("empty", []));
		// said by the look through the file; an import only ever follows one that found chats
		expect((await read(raw(empty, bigs[0]?.[1] as string))).at(-1)).toEqual({
			type: "refused",
			message:
				"No chat in this export could be imported: each holds no message or is too large. Nothing was imported.",
		});
	});
});

describe("a refusal", () => {
	test("names only fields of ours, never a key of the file", async () => {
		const zip = exportZip([
			chatgptChat("c", two, {
				more: { mapping: { private_word_of_the_file: 5 } },
			}),
		]);
		const message = await refusal(zip);
		expect(message).toContain('"mapping"');
		expect(message).not.toContain("private");
	});
});

describe("progress", () => {
	test("is said by the bytes read, also with few chats", async () => {
		const zip = exportZip(
			Array.from({ length: 10 }, (_, i) =>
				chatgptChat(`c${i}`, [{ id: `m${i}`, text: "word ".repeat(40_000) }]),
			),
		);
		const said = (await read(zip)).flatMap((event) =>
			event.type === "progress" ? [event.percent] : [],
		);
		expect(said.length).toBeGreaterThan(5);
		expect(said).toEqual([...new Set(said)].sort((a, b) => a - b));
		expect(said.at(-1)).toBe(100);
	});
});

describe("the list of chats", () => {
	const elements = async (text: string, size: number) => {
		const chunks = async function* () {
			const bytes = Buffer.from(text);
			for (let at = 0; at < bytes.length; at += size)
				yield bytes.subarray(at, at + size);
		};
		const found: unknown[] = [];
		for await (const element of listElements(chunks(), {
			chars: 1_000_000,
			depth: 100,
			containers: 1000,
		}))
			found.push(JSON.parse(element as string));
		return found;
	};
	const value = [
		{ text: 'braces } ] { [ and "quotes" \\ and ends\\', list: [[{}]] },
		{ text: "Grüße 😀" },
		{},
	];

	test.each([1, 2, 3, 7, 1000])(
		"is split the same in pieces of %i bytes",
		async (size) => {
			expect(
				await elements(` ${JSON.stringify(value, null, 2)}\n`, size),
			).toEqual(value);
		},
	);

	test.each([
		"",
		"[",
		"[{}",
		"[{},",
		"[{},]",
		"[{}{}]",
		"[{}] x",
		"{}",
		"[1]",
		'[{"a":"}]',
	])("%j is refused", async (text) => {
		await expect(elements(text, 3)).rejects.toThrow("Nothing was imported.");
	});
});

describe("50,000 messages", () => {
	test("are read chat by chat", async () => {
		const many = Array.from({ length: 500 }, (_, c) =>
			chatgptChat(
				`c${c}`,
				Array.from({ length: 100 }, (_, m) => ({
					id: `c${c}m${m}`,
					role: m % 2 ? "assistant" : "user",
					text: `message ${m} of chat ${c}: ${"word ".repeat(20)}`,
					at: m,
				})),
			),
		);
		const zip = exportZip(many);
		expect((await preview(zip)).messages).toBe(50_000);
		let rows = 0;
		let held = 0;
		for await (const event of readExport({
			path: stage(zip),
			mode: "import",
			now: NOW,
		}))
			if (event.type === "chat") {
				rows += event.chat.rows.length;
				held = Math.max(held, event.chat.rows.length);
			}
		expect(rows).toBe(50_000);
		expect(held).toBe(100);
	}, 120_000);
});

// The thread as neod runs it, from the built files (`tsc -b` comes before the tests).
const built = new URL("../../../dist/memory/import/worker.js", import.meta.url);

describe.skipIf(!existsSync(built))("in its own thread", () => {
	const run = async (zip: Buffer, heap?: number) => {
		const events: ReadEvent[] = [];
		for await (const event of threadReader(
			built,
			heap,
		)({
			path: stage(zip),
			mode: "import",
			now: NOW,
		}))
			events.push(event);
		return events;
	};

	test("the same events come out", async () => {
		const zip = exportZip([chatgptChat("c1", two), chatgptChat("c2", two)]);
		expect(await run(zip)).toEqual(await read(zip, "import"));
	}, 30_000);

	test("a refusal comes out as one", async () => {
		const events = await run(Buffer.from("not a zip at all, not at all"));
		expect(events.map((e) => e.type)).toEqual(["refused"]);
	}, 30_000);

	/** What a thread with a heap of `heap` MB says of an export: its last event, or why it failed. */
	const inChild = (zip: Buffer, heap: number) => {
		// in a process of its own: a heap limit given to the test run would override the thread's
		const script = `
			const { threadReader } = await import(${JSON.stringify(new URL("./reader.js", built).href)});
			const read = threadReader(new URL(${JSON.stringify(built.href)}), ${heap});
			let last;
			try {
				for await (const event of read(${JSON.stringify({ path: stage(zip), mode: "import", now: NOW })}))
					last = event;
				console.log(last.type === "refused" ? last.message : "read all of it");
			} catch (error) {
				console.log("failed: " + error.message);
			}
		`;
		const child = spawnSync(
			process.execPath,
			["--input-type=module", "-e", script],
			{ env: {}, encoding: "utf8" },
		);
		expect(child.status).toBe(0);
		return child.stdout.trim();
	};
	const claudeExport = (messages: string) =>
		buildZip([
			{
				name: "conversations.json",
				data: Buffer.from(
					`[{"uuid":"c","created_at":"2026-01-01T00:00:00Z","chat_messages":[${messages}]}]`,
				),
				method: 8,
			},
		]);

	test("a thread that runs out of memory fails, and neod goes on", () => {
		// under the limits of a chat, far over the thread's heap here
		const message = (i: number) =>
			JSON.stringify({
				uuid: `m${i}`,
				sender: "human",
				created_at: "2026-01-01T00:00:00Z",
				text: `message ${i}`,
			});
		const zip = claudeExport(
			Array.from({ length: 100_000 }, (_, i) => message(i)).join(","),
		);
		expect(inChild(zip, 16)).toBe("failed: ERR_WORKER_OUT_OF_MEMORY");
	}, 60_000);

	// a list checked as a whole keeps a complaint for every wrong entry, many times the size of the file
	test.each([
		["messages", "uuid", claudeExport(`${"{},".repeat(200_000)}{}`)],
		[
			"blocks of a message",
			"content",
			claudeExport(
				`{"uuid":"m","sender":"human","created_at":"2026-01-01T00:00:00Z","content":[${"1,".repeat(1_000_000)}1]}`,
			),
		],
		[
			"messages of a tree",
			"mapping",
			buildZip([
				{
					name: "conversations.json",
					data: Buffer.from(
						`[{"id":"c","create_time":1,"mapping":{${Array.from({ length: 300_000 }, (_, i) => `"k${i}":1`).join(",")}}}]`,
					),
					method: 8,
				},
			]),
		],
	])(
		"wrong %s are refused at the first",
		(_, field, zip) => {
			expect(inChild(zip, 96)).toContain(`no readable "${field}"`);
		},
		60_000,
	);
});
