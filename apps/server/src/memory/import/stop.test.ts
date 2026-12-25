import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createDecisionLog } from "../decisions.js";
import { makeStorage, type StorageHarness } from "../test-support.js";
import type { ReadEvent } from "./read.js";
import { type ExportReader, threadReader } from "./reader.js";
import {
	type ChatImportDeps,
	type ChatImports,
	createChatImports,
} from "./service.js";
import { chatgptChat, exportZip } from "./test-support.js";

// Ending an import: whatever hangs, cancel, a deletion and shutdown do not wait for it, and the file goes at once.

let h: StorageHarness;
let dir: string;
let made: ChatImports[];
beforeEach(async () => {
	h = await makeStorage();
	dir = join(h.dir, "memory-import");
	made = [];
});
afterEach(async () => {
	for (const imports of made) await imports.stop();
	await h.cleanup();
});

/** A reader that never says anything. */
const hangs: ExportReader = async function* () {
	await new Promise(() => {});
};

function service(over: Partial<ChatImportDeps> = {}) {
	const imports = createChatImports({
		db: h.db,
		raw: {
			append: async () => ({ stored: 0, known: 0 }),
		},
		dir,
		reader: hangs,
		decisions: createDecisionLog(join(h.dir, "deletions")),
		devices: { known: () => false },
		keepMonths: () => null,
		open: () => true,
		clock: h.clock,
		stored() {},
		...over,
	});
	made.push(imports);
	return imports;
}

/** Some bytes, then nothing, and no end: a lid closed. */
async function* stalled(sent = "PK a secret in the staged file") {
	yield Buffer.from(sent);
	await new Promise(() => {});
}
async function* all(text: string) {
	yield Buffer.from(text);
}

const staged = () => (existsSync(dir) ? readdirSync(dir) : []);
/** An upload of a stalled body that has its first bytes on disk; `ended` is what became of it. */
async function stalledUpload(imports: ChatImports) {
	const ended = imports.upload(stalled(), 1000).then(
		() => "stored",
		(error: { code?: string }) => error.code,
	);
	await expect.poll(() => imports.status().percent).toBeGreaterThan(0);
	return { ended };
}

describe("a stalled upload", () => {
	test("cancel ends it at once: the file goes, and the next upload is taken", async () => {
		const imports = service();
		const { ended } = await stalledUpload(imports);
		await imports.cancel();
		expect(imports.status().state).toBe("idle");
		expect(staged()).toEqual([]);
		expect(await ended).toBe("CONFLICT");
		await expect(imports.upload(all("12345"), 5)).resolves.toMatchObject({
			received: 5,
		});
	});

	test("deleting everything takes its file in the same step", async () => {
		const imports = service();
		const { ended } = await stalledUpload(imports);
		expect(staged()).toHaveLength(1);
		imports.deleted({ by: "everything" });
		expect(staged()).toEqual([]);
		expect(imports.status().state).toBe("idle");
		expect(await ended).toBe("CONFLICT");
		expect(staged()).toEqual([]);
	});

	test("the body is destroyed", async () => {
		const imports = service();
		let destroyed = false;
		const body = Object.assign(stalled(), {
			destroy: () => {
				destroyed = true;
			},
		});
		const ended = imports.upload(body, 1000).catch(() => {});
		await expect.poll(() => imports.status().percent).toBeGreaterThan(0);
		await imports.cancel();
		await ended;
		expect(destroyed).toBe(true);
	});

	test("ends by itself when no byte arrives for the idle time", async () => {
		const imports = service({ uploadIdleMs: 60 });
		const { ended } = await stalledUpload(imports);
		expect(await ended).toBe("CONFLICT");
		expect(imports.status()).toMatchObject({
			state: "refused",
			message: expect.stringContaining("Nothing was imported."),
		});
		expect(staged()).toEqual([]);
		await expect(imports.upload(all("x"), 1)).resolves.toBeDefined();
	});

	test("bytes that keep coming are not cut off", async () => {
		const imports = service({ uploadIdleMs: 120 });
		async function* slowly() {
			for (let i = 0; i < 8; i++) {
				await sleep(40);
				yield Buffer.from("x");
			}
		}
		await expect(imports.upload(slowly(), 8)).resolves.toMatchObject({
			received: 8,
		});
	});

	test("a part that never follows ends it too", async () => {
		const imports = service({ uploadIdleMs: 60 });
		await imports.upload(all("abc"), 3, 10);
		expect(imports.status().state).toBe("uploading");
		await expect.poll(() => imports.status().state).toBe("refused");
		expect(staged()).toEqual([]);
	});

	test("shutdown does not wait for it", async () => {
		const imports = service();
		const { ended } = await stalledUpload(imports);
		await imports.stop();
		expect(staged()).toEqual([]);
		await ended;
	});
});

/** `run` after `turns` turns of the microtask queue: no answer of the disk comes in between. */
const afterTurns = (turns: number, run: () => void) => {
	if (turns === 0) run();
	else queueMicrotask(() => afterTurns(turns - 1, run));
};
/** A body of one chunk; `ended` runs shortly after its end, while the part closes its file. */
async function* ending(text: string, ended: () => void) {
	yield Buffer.from(text);
	afterTurns(20, ended);
}
const answer = (promise: Promise<{ received: number }>) =>
	promise.then(
		({ received }) => ({ received }),
		(error: { code?: string; received?: number }) => ({
			code: error.code,
			received: error.received,
		}),
	);

describe("the same part again", () => {
	/** An upload of nine bytes, the first three of which are there. */
	async function begun() {
		const imports = service();
		const { id } = await imports.upload(all("abc"), 3, 9);
		return { imports, id, file: join(dir, `${id}.zip`) };
	}

	test("takes over from one that hangs", async () => {
		const { imports, id, file } = await begun();
		let destroyed = false;
		const hanging = Object.assign(stalled("xy"), {
			destroy: () => {
				destroyed = true;
			},
		});
		const first = answer(imports.append(id, 3, hanging, 3));
		await expect.poll(() => imports.status().percent).toBeGreaterThan(33);
		await expect(imports.append(id, 3, all("def"), 3)).resolves.toMatchObject({
			received: 6,
		});
		expect(await first).toMatchObject({ code: "CONFLICT" });
		expect(destroyed).toBe(true);
		expect(readFileSync(file, "utf8")).toBe("abcdef");
		expect(imports.status().state).toBe("uploading");
	});

	test("sent twice at once: the later one is taken", async () => {
		const { imports, id, file } = await begun();
		const first = answer(imports.append(id, 3, stalled("xy"), 3));
		await expect.poll(() => imports.status().percent).toBeGreaterThan(33);
		const second = answer(imports.append(id, 3, stalled("z"), 3));
		const third = answer(imports.append(id, 3, all("def"), 3));
		expect(await third).toEqual({ received: 6 });
		expect(await first).toMatchObject({ code: "CONFLICT" });
		expect(await second).toMatchObject({ code: "CONFLICT" });
		expect(readFileSync(file, "utf8")).toBe("abcdef");
	});

	test("does not end the one that hangs when it is wrong itself", async () => {
		const { imports, id } = await begun();
		const first = answer(imports.append(id, 3, stalled("xy"), 3));
		await expect.poll(() => imports.status().percent).toBeGreaterThan(33);
		expect(await answer(imports.append(id, 6, all("ghi"), 3))).toMatchObject({
			code: "CONFLICT",
			received: 3,
		});
		expect(
			await answer(imports.append(id, 3, all("too long"), 8)),
		).toMatchObject({ code: "INVALID" });
		await imports.cancel();
		expect(await first).toMatchObject({ code: "CONFLICT" });
	});

	test("while the first one closes its file is told where the upload stands", async () => {
		const { imports, id } = await begun();
		let again: ReturnType<typeof answer> | undefined;
		const first = imports.append(
			id,
			3,
			ending("def", () => {
				again = answer(imports.append(id, 3, all("def"), 3));
			}),
			3,
		);
		await expect(first).resolves.toMatchObject({ received: 6 });
		expect(await again).toEqual({ code: "CONFLICT", received: 6 });
	});

	test("a part whose upload ended while it closed its file is not taken", async () => {
		const { imports, id } = await begun();
		const first = answer(
			imports.append(
				id,
				3,
				ending("defghi", () => void imports.cancel()),
				6,
			),
		);
		expect(await first).toMatchObject({ code: "CONFLICT" });
		expect(imports.status().state).toBe("idle");
		expect(staged()).toEqual([]);
	});
});

describe("a check that hangs", () => {
	async function checking(over: Partial<ChatImportDeps> = {}) {
		const imports = service(over);
		await imports.upload(all("zip"), 3);
		expect(imports.status().state).toBe("checking");
		return imports;
	}

	test("cancel returns, the file goes, the next upload is taken", async () => {
		const imports = await checking();
		await imports.cancel();
		expect(imports.status().state).toBe("idle");
		expect(staged()).toEqual([]);
		await expect(imports.upload(all("zip"), 3)).resolves.toBeDefined();
	});

	test("deleting everything takes the file in the same step", async () => {
		const imports = await checking();
		imports.deleted({ by: "everything" });
		expect(staged()).toEqual([]);
		expect(imports.status().state).toBe("idle");
		await imports.idle();
	});

	test("shutdown does not wait for it", async () => {
		const imports = await checking();
		await imports.stop();
		expect(staged()).toEqual([]);
	});

	test("the reader is told to end", async () => {
		let told: AbortSignal | undefined;
		const imports = await checking({
			reader: async function* (_, signal) {
				told = signal;
				await new Promise(() => {});
			},
		});
		expect(told?.aborted).toBe(false);
		await imports.cancel();
		expect(told?.aborted).toBe(true);
	});

	test("an import that hangs ends the same way", async () => {
		const preview = {
			source: "chatgpt" as const,
			chats: 1,
			messages: 1,
			firstAt: 1,
			lastAt: 1,
			attachments: 0,
			empty: 0,
			tooLarge: 0,
			otherVersions: 0,
			otherParts: 0,
		};
		const imports = await checking({
			reader: async function* (request) {
				if (request.mode === "import") await new Promise(() => {});
				yield { type: "done", preview } satisfies ReadEvent;
			},
		});
		await expect.poll(() => imports.status().state).toBe("ready");
		imports.start(imports.status().id as string, null);
		await imports.cancel();
		expect(imports.status()).toMatchObject({
			state: "stopped",
			reason: "cancelled",
		});
		expect(staged()).toEqual([]);
	});
});

describe("a disk that fills up", () => {
	test("is said as no room, and nothing stays", async () => {
		const imports = service({
			write: async () => {
				throw Object.assign(new Error("write failed"), { code: "ENOSPC" });
			},
		});
		await expect(imports.upload(all("abc"), 3)).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: expect.stringContaining("free space"),
		});
		expect(staged()).toEqual([]);
		expect(imports.status().state).toBe("idle");
	});
});

const built = new URL("../../../dist/memory/import/worker.js", import.meta.url);

describe.skipIf(!existsSync(built))("the reading thread", () => {
	test("ends when it is told to, in the middle of a file", async () => {
		const path = join(h.dir, "big.zip");
		const chats = Array.from({ length: 3000 }, (_, c) =>
			chatgptChat(
				`c${c}`,
				Array.from({ length: 30 }, (_, m) => ({ id: `${c}-${m}` })),
			),
		);
		writeFileSync(path, exportZip(chats));
		const stop = new AbortController();
		const events = threadReader(built)(
			{ path, mode: "check", now: Date.now() },
			stop.signal,
		);
		const next = events.next();
		setTimeout(() => stop.abort(), 20);
		const started = Date.now();
		// the first event may arrive before the end does
		await next
			.then(async () => {
				stop.abort();
				await events.next();
			})
			.catch(() => {});
		await expect(events.next()).resolves.toMatchObject({ done: true });
		expect(Date.now() - started).toBeLessThan(5000);
	}, 30_000);
});
