import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { MemoryRow } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { memoryAnswer, memoryProject } from "../db/schema.js";
import { MemoryLater } from "./errors.js";
import { createExport } from "./export.js";
import { createRawStore, type RawStore } from "./raw-store.js";
import {
	filesBelow,
	makeStorage,
	NOW,
	row,
	type StorageHarness,
} from "./test-support.js";

let h: StorageHarness;
let raw: RawStore;
beforeEach(async () => {
	h = await makeStorage();
	raw = createRawStore({ db: h.db, keys: h.keys, places: h.places });
});
afterEach(async () => {
	await h.cleanup();
});

const make = () =>
	createExport({
		db: h.db,
		raw,
		places: h.places,
		clock: h.clock,
		keepMonths: () => 12,
	});

/** The zip unpacked with the system's `unzip`: path to text. */
async function unpacked(body: AsyncIterable<Buffer>) {
	const parts: Buffer[] = [];
	for await (const part of body) parts.push(part);
	const file = join(h.dir, "export.zip");
	const out = join(h.dir, "out");
	await writeFile(file, Buffer.concat(parts));
	await mkdir(out, { recursive: true });
	await promisify(execFile)("/usr/bin/unzip", ["-q", file, "-d", out]);
	const found: Record<string, string> = {};
	for (const name of await filesBelow(out))
		found[name] = await readFile(join(out, name), "utf8");
	return found;
}

describe("the export of everything", () => {
	test("an index and one file of JSON lines per session, readable", async () => {
		const a = h.session("p1");
		const b = h.session("p2");
		h.db.update(memoryProject).set({ name: "demo" }).run();
		h.db
			.insert(memoryAnswer)
			.values({
				projectId: "p1",
				deviceId: "dev1",
				localId: "l1",
				answer: "yes",
				folder: "~/code/demo",
			})
			.run();
		const command: MemoryRow = {
			uuid: "u2",
			at: NOW,
			kind: "command",
			text: "pnpm test",
			output: "1 passed",
		};
		await raw.append(a, [row("u1", "Grüße, a question"), command]);
		await raw.append(b, [row("u9")]);
		const files = await unpacked((await make().open()).body);
		expect(Object.keys(files).sort()).toEqual(
			[
				"memory/index.json",
				`memory/sessions/p1/${a.id}.jsonl`,
				`memory/sessions/p2/${b.id}.jsonl`,
			].sort(),
		);
		expect(
			(files[`memory/sessions/p1/${a.id}.jsonl`] as string)
				.trimEnd()
				.split("\n")
				.map((line) => JSON.parse(line)),
		).toEqual([
			{ number: 1, ...row("u1", "Grüße, a question") },
			{ number: 2, ...command },
		]);
		const index = JSON.parse(files["memory/index.json"] as string);
		expect(index).toMatchObject({
			version: 1,
			exportedAt: new Date(NOW).toISOString(),
			settings: { keepMonths: 12, location: "disk" },
			computers: [{ id: "dev1", name: "laptop", platform: "linux" }],
		});
		expect(index.projects[0]).toMatchObject({
			id: "p1",
			name: "demo",
			blocked: false,
			computers: [{ id: "dev1", answer: "yes", folder: "~/code/demo" }],
		});
		expect(index.sessions).toHaveLength(2);
		expect(index.sessions[0]).toMatchObject({
			file: `sessions/${index.sessions[0].project}/${index.sessions[0].id}.jsonl`,
			computer: "dev1",
			rows: expect.any(Number),
		});
		// neither a key nor a token is in it
		expect(JSON.stringify(files)).not.toContain("tok1");
	});

	test("more rows than one read, in order", async () => {
		const a = h.session("p1");
		const rows = Array.from({ length: 1203 }, (_, i) => row(`u${i}`, `n${i}`));
		await raw.append(a, rows);
		const files = await unpacked((await make().open()).body);
		const lines = (files[`memory/sessions/p1/${a.id}.jsonl`] as string)
			.trimEnd()
			.split("\n");
		expect(lines).toHaveLength(1203);
		expect(JSON.parse(lines[1202] as string)).toMatchObject({
			number: 1203,
			text: "n1202",
		});
	});

	test("nothing is written to the disk, and progress is told while it runs", async () => {
		const a = h.session("p1");
		const b = h.session("p1");
		await raw.append(a, [row("u1")]);
		await raw.append(b, [row("u2")]);
		const before = await filesBelow(h.dir);
		const exporter = make();
		expect(exporter.percent()).toBeNull();
		const seen: (number | null)[] = [];
		for await (const _ of (await exporter.open()).body)
			seen.push(exporter.percent());
		expect(await filesBelow(h.dir)).toEqual(before);
		expect(seen[0]).toBe(0);
		expect(seen.some((p) => p !== null && p > 0)).toBe(true);
		expect(exporter.percent()).toBeNull();
	});

	test("with the NAS away it does not start: 'later', not half a file", async () => {
		h.neoShare();
		await raw.moveTo("nas");
		await raw.append(h.session("p1"), [row("u1")]);
		h.nas.state.gone = true;
		await expect(make().open()).rejects.toBeInstanceOf(MemoryLater);
	});

	test("a file that cannot be read breaks the download off instead of leaving a session out", async () => {
		h.neoShare();
		await raw.moveTo("nas");
		const a = h.session("p1");
		await raw.append(a, [row("u1")]);
		const { body } = await make().open();
		h.nas.state.gone = true;
		await expect(
			(async () => {
				for await (const _ of body);
			})(),
		).rejects.toBeInstanceOf(MemoryLater);
	});

	test("a ticket works once, for the session that asked, and for a minute", () => {
		const exporter = make();
		const ticket = exporter.ticket("s1");
		expect(exporter.redeem("s2", ticket)).toBe(false);
		expect(exporter.redeem("s1", ticket)).toBe(true);
		expect(exporter.redeem("s1", ticket)).toBe(false);
		const late = exporter.ticket("s1");
		h.now.value += 61_000;
		expect(exporter.redeem("s1", late)).toBe(false);
	});
});
