import {
	fencedMemory,
	MEMORY_FILE_MAX,
	MEMORY_NAME_MAX,
	MEMORY_TEXT_MAX,
	MEMORY_TITLE_MAX,
	MemoryFolder,
	MemoryName,
	type MemoryRow,
	MemoryTitle,
	MemoryViewRow,
} from "@neo/shared";
import { describe, expect, test } from "vitest";
import { cleanFolder, cleanName, cleanRows, cleanTitle } from "./clean.js";
import { NOW } from "./test-support.js";

// A made-up token in the shape of a real one.
const TOKEN = `ghp_${"a1B2c3D4e5".repeat(4)}`;

const base = (extra: Partial<MemoryRow>): MemoryRow => ({
	uuid: "u1",
	at: NOW,
	kind: "message",
	text: "hello",
	...extra,
});
const one = async (row: MemoryRow) =>
	(await cleanRows([row], NOW))[0] as MemoryRow;

describe("the second pass over what a computer sends", () => {
	test("in what a command printed, a name in capitals loses its value", async () => {
		const row = await one(
			base({
				kind: "command",
				text: "git log -p",
				output: "@@ -1 +1 @@\n+INTERNAL_HOST=VALUE\n SIGNING: VALUE",
			}),
		);
		expect(row.output).not.toContain("VALUE");
		expect(row.output).toContain("INTERNAL_HOST=[secret removed");
		// words that are not a command's output stay as they are
		const said = await one(base({ text: "set REGION=VALUE first" }));
		expect(said.text).toContain("VALUE");
	});

	test("secrets go from text, output, file, lane, title, name and folder", async () => {
		const row = await one(
			base({
				kind: "command",
				text: `curl -H 'Authorization: Bearer ${TOKEN}' https://example.com`,
				output: `token=${TOKEN}`,
				file: `/tmp/${TOKEN}`,
				lane: TOKEN,
			}),
		);
		expect(JSON.stringify(row)).not.toContain(TOKEN);
		expect(row.text).toContain("[secret removed:");
		for (const value of [
			cleanTitle(`use ${TOKEN} now`),
			cleanName(TOKEN),
			cleanFolder(`~/code/${TOKEN}`),
		])
			expect(value).not.toContain(TOKEN);
		expect(MemoryTitle.parse(cleanTitle(`use ${TOKEN}`))).toBeTruthy();
		expect(MemoryName.parse(cleanName(TOKEN))).toBeTruthy();
		expect(MemoryFolder.parse(cleanFolder(`~/${TOKEN}`))).toBeTruthy();
	});

	test("what grows by a mark is cut to the maxima, and says so", async () => {
		const secret = "password=hunter2hunter2\n";
		const text = `${"x".repeat(MEMORY_TEXT_MAX - secret.length)}\n${secret}`;
		const row = await one(
			base({
				kind: "command",
				text: text.slice(-MEMORY_TEXT_MAX),
				output: text.slice(-MEMORY_TEXT_MAX),
				file: `${"d/".repeat(2040)}password=hunter2`.slice(0, MEMORY_FILE_MAX),
			}),
		);
		expect(row.cut).toBe(true);
		expect(MemoryViewRow.safeParse({ ...row, number: 1 }).success).toBe(true);
		const long = `${"t".repeat(MEMORY_TITLE_MAX - 12)} token=abcd1`;
		expect(cleanTitle(long).length).toBeLessThanOrEqual(MEMORY_TITLE_MAX);
		expect(cleanName("n".repeat(MEMORY_NAME_MAX)).length).toBe(MEMORY_NAME_MAX);
		// never half a character
		const emoji = await one(
			base({ text: `password=abc12345 ${"a".repeat(63_981)}😀` }),
		);
		expect(/\p{Surrogate}/u.test(emoji.text)).toBe(false);
	});

	test("nothing from a secret file is kept", async () => {
		const change = await one(
			base({ kind: "change", file: "/x/.env", text: "KEY=plainvalue" }),
		);
		expect(change).toMatchObject({
			file: "/x/.env",
			text: "[secret removed: secret file]",
		});
		const read = await one(
			base({ kind: "read", file: "~/.ssh/id_ed25519", text: "plainvalue" }),
		);
		expect(read.text).toBe("");
		const command = await one(
			base({ kind: "command", text: "cat .env", output: "KEY=plainvalue" }),
		);
		expect(command).toMatchObject({ text: "cat" });
		expect(command.output).toBeUndefined();
		expect(JSON.stringify([change, read, command])).not.toContain("plainvalue");
	});

	test("output dropped for a secret file is marked, whatever the computer did", async () => {
		// the computer sent the output all the same
		const sent = await one(
			base({ kind: "command", text: "cat .env", output: "KEY=plainvalue" }),
		);
		expect(sent.outputLeftOut).toBe(true);
		// a plugin that drops it without saying so
		const silent = await one(base({ kind: "command", text: "cat .env" }));
		expect(silent.outputLeftOut).toBe(true);
		const byFile = await one(
			base({ kind: "command", text: "show", file: "/x/.env", output: "K=v" }),
		);
		expect(byFile.outputLeftOut).toBe(true);
		expect(byFile.output).toBeUndefined();
	});

	// The same rules again, for a plugin that did not apply them.
	test("a diff of a secret file goes from any text and output", async () => {
		const diff =
			"diff --git a/.env b/.env\n@@ -1 +1 @@\n-A=plainvalue\n+A=othervalue";
		for (const row of [
			base({ text: `look\n${diff}` }),
			base({ kind: "answer", text: diff }),
			base({ kind: "command", text: "git diff", output: diff }),
			base({
				kind: "command",
				text: "git grep A",
				output: ".env:A=plainvalue",
			}),
			base({ kind: "change", file: "/x/notes.md", text: diff }),
		]) {
			const out = await one(row);
			expect(JSON.stringify(out)).not.toMatch(/plainvalue|othervalue/);
			expect(JSON.stringify(out)).toContain("[secret removed: secret file]");
		}
		const title = cleanTitle(".env:A=plainvalue");
		expect(title).not.toContain("plainvalue");
	});

	test("a command that names a secret file keeps its program's name only", async () => {
		for (const [text, name] of [
			["sed -i 's/^A=.*/A=plainvalue/' .env", "sed"],
			[`python3 -c 'open(".env","w").write("A=plainvalue")'`, "python3"],
			["echo plainvalue | tee -a .env.production", "echo"],
		] as const) {
			const out = await one(base({ kind: "command", text, output: "done" }));
			expect(out).toMatchObject({ text: name, outputLeftOut: true });
			expect(out.output).toBeUndefined();
		}
		// a search in a secret file that came as a read: what was looked for goes
		const read = await one(
			base({ kind: "read", file: ".env", text: "grep A=plainvalue .env" }),
		);
		expect(read.text).toBe("");
	});

	test("what prints the environment or a filled-in configuration keeps no output", async () => {
		for (const text of [
			"helm template app",
			"kubectl get pod app -o yaml",
			"terraform output",
			"node -e 'console.log(process.env)'",
		]) {
			const out = await one(
				base({ kind: "command", text, output: "A=plainvalue" }),
			);
			expect(out).toMatchObject({ text, outputLeftOut: true });
			expect(out.output).toBeUndefined();
		}
	});

	test("the computer's mark holds, and nothing printed is kept beside it", async () => {
		const row = await one(
			base({
				kind: "command",
				text: "cat settings",
				outputLeftOut: true,
				output: "plainvalue",
			}),
		);
		expect(row.outputLeftOut).toBe(true);
		expect(row.output).toBeUndefined();
	});

	test("other rows carry no such mark", async () => {
		for (const row of [
			base({ kind: "command", text: "ls", output: "a.txt" }),
			base({ kind: "command", text: "true" }),
			base({ kind: "message", text: "open .env please" }),
			base({ kind: "change", file: "/x/.env", text: "K=v" }),
			base({ kind: "read", file: "/x/.env", text: "" }),
		])
			expect(await one(row)).not.toHaveProperty("outputLeftOut");
	});

	test("a read keeps its name and target, never a content", async () => {
		const row = await one(
			base({ kind: "read", file: "a.txt", text: "line\n".repeat(5000) }),
		);
		expect(row.text.length).toBeLessThanOrEqual(MEMORY_FILE_MAX);
	});

	test("a time ahead of neod's clock is brought back", async () => {
		expect((await one(base({ at: NOW + 10 ** 10 }))).at).toBe(NOW);
		expect((await one(base({ at: 5 }))).at).toBe(5);
	});

	test("others get a turn while a large delivery is cleaned", async () => {
		const text = "const value = fetch(url); // nothing secret here\n".repeat(
			1200,
		);
		const rows = Array.from({ length: 30 }, (_, i) =>
			base({ uuid: `u${i}`, text }),
		);
		let turns = 0;
		let running = true;
		const tick = () => {
			turns++;
			if (running) setImmediate(tick);
		};
		setImmediate(tick);
		await cleanRows(rows, NOW);
		running = false;
		// 1.7 MB of text in pieces of a few hundred KB
		expect(turns).toBeGreaterThanOrEqual(5);
	});
});

// What neod's plugin appends to a conversation after a compaction: facts and running notes, in neod's own blocks.
describe("neod's own notes in a conversation", () => {
	const block = fencedMemory("a1", ["p1"], ["MARKERnote of this session"]);
	const kept = async (row: MemoryRow) => cleanRows([row], NOW);

	test.each(["message", "answer"] as const)(
		"are not stored: a %s that is such a block",
		async (kind) => {
			for (const text of [
				block,
				`\n${block}\n\n${block}\n`,
				block.replaceAll("\n", "\r\n"),
				// of the projects' own notes, which name no project of neod
				fencedMemory("a1", [], ["MARKERnote"]),
			])
				expect(await kept(base({ kind, text }))).toEqual([]);
		},
	);

	test("a first line that looks like theirs takes nothing with it", async () => {
		for (const text of [
			// no notice as the second line
			'<neod-memory tag="a" projects="p1">\nMARKERreal work\n</neod-memory>',
			'<neod-memory tag="a" projects="p1">\nMARKERreal work',
			// no end
			block.slice(0, -20),
		])
			expect((await kept(base({ text })))[0]?.text).toBe(text);
		// after a whole block, what only looks like the next one stays
		const rest = '<neod-memory tag="a" projects="p1">\nMARKERrest';
		expect((await kept(base({ text: `${block}\n${rest}` })))[0]?.text).toBe(
			rest,
		);
	});

	test("leave what follows them, and the other rows of the delivery", async () => {
		const rows = await cleanRows(
			[
				base({ uuid: "a", text: block }),
				base({ uuid: "b", text: `${block}\n\nuse tabs`, typed: true }),
				base({ uuid: "c" }),
			],
			NOW,
		);
		expect(rows.map((r) => [r.uuid, r.text])).toEqual([
			["b", "use tabs"],
			["c", "hello"],
		]);
	});

	test("are left alone where they are only spoken of", async () => {
		for (const text of [
			"what is <neod-memory> for?",
			`I got this:\n${block}`,
			'<neod-memory tag="a" projects="p1"> is the first line',
		])
			expect((await kept(base({ text })))[0]?.text).toBe(text);
		// a change to a file that holds one, say a test of neod itself
		const change = base({ kind: "change", text: block, file: "a.test.ts" });
		expect((await kept(change))[0]?.text).toBe(block);
	});
});
