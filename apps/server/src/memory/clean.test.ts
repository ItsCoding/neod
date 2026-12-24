import {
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
		expect(command).toMatchObject({ text: "cat .env" });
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
