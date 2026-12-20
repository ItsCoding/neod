import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { NeoError } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	createFakeVm,
	type FakeVm,
} from "../../../../tests/fakes/fake-vm-ssh.js";
import { contentDisposition } from "./routes.js";
import { FilesFailure, FilesService } from "./service.js";
import { createSshExecutor } from "./vm-executor.js";

/** A machine whose `node` is not the helper: what it prints is up to it (a compromised VM). */
const headerLine = (header: object) =>
	`process.stdout.write(${JSON.stringify(`NEOFILES1 ${JSON.stringify(header)}\n`)});`;
/** Writes 1 MiB blocks for as long as the reader reads. */
const FLOOD = `
const block = Buffer.alloc(1 << 20, 97);
process.stdout.on("error", () => process.exit(0));
(function go() { while (process.stdout.write(block)) {} process.stdout.once("drain", go); })();
process.stdin.resume();
`;
const OK_TEXT = {
	ok: true,
	result: { kind: "text", token: "1:1", size: 1, mtime: 1, mode: 420 },
};

/**
 * The time limits of the service and of the executor, set so far out that no test of a machine that sends too much can
 * reach them, however starved of CPU the run is: what such a test proves is the size limit that ends the call, and
 * a limit that fails to do so shows as the test's own timeout. A short limit here is a race between the two.
 */
const NO_TIME_LIMIT = 10 * 60_000;

let dir = "";
let vm: FakeVm | undefined;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-hostile-"));
});
afterEach(() => {
	vm?.dropAll();
	rmSync(dir, { recursive: true, force: true });
});

function service(
	rogue: string,
	options: {
		afterAnswerMs?: number;
		graceMs?: number;
		uploadAnswerMs?: number;
	} = {},
) {
	vm = createFakeVm({ rogue });
	return {
		vm,
		service: new FilesService({
			executor: createSshExecutor({
				driver: () => vm?.driver,
				target: "vm1",
				headerTimeoutMs: NO_TIME_LIMIT,
			}),
			machine: "vm1",
			user: "vm1",
			maxUploadBytes: 1 << 20,
			maxQuick: 4,
			maxTransfers: 2,
			quickTimeoutMs: NO_TIME_LIMIT,
			afterAnswerMs: NO_TIME_LIMIT,
			...options,
		}),
	};
}

const failure = (promise: Promise<unknown>) =>
	promise.then(
		() => {
			throw new Error("expected a failure");
		},
		(error: unknown) => error as Error,
	);

describe("a machine that sends too much", () => {
	test("a small call (list, stat) that streams after its answer is stopped at once", async () => {
		const t = service(
			headerLine({
				ok: true,
				result: { path: dir, entries: [], truncated: false },
			}) + FLOOD,
		);
		const error = await failure(t.service.list(dir));
		expect(error).toBeInstanceOf(NeoError);
		expect(error.message).toContain("vm1 sent more data than it should have");
		expect(t.vm.killed).toBeGreaterThan(0);
		const stat = await failure(t.service.stat(dir));
		expect(stat.message).toContain("sent more data");
	});

	test("a read is capped at the editor's size, not at the quick call's small one", async () => {
		const t = service(headerLine(OK_TEXT) + FLOOD);
		const error = await failure(t.service.read(`${dir}/x`));
		expect(error.message).toContain("sent more data");
		expect(t.vm.killed).toBeGreaterThan(0);
	});

	test("four calls at once do not add up to more than four small caps", async () => {
		const t = service(headerLine({ ok: true, result: {} }) + FLOOD);
		const all = await Promise.all(
			[1, 2, 3, 4].map((i) => failure(t.service.stat(`${dir}/${i}`))),
		);
		for (const error of all) expect(error.message).toContain("sent more data");
		expect(t.vm.killed).toBeGreaterThanOrEqual(4);
	});

	test("a download stops when the body is longer than the header said", async () => {
		const t = service(
			headerLine({ ok: true, result: { size: 10, mtime: 1, name: "f" } }) +
				FLOOD,
		);
		const download = await t.service.download(`${dir}/f`);
		let received = 0;
		const error = await failure(
			(async () => {
				for await (const chunk of download.body) {
					received += (chunk as Buffer).length;
				}
			})(),
		);
		download.done();
		expect(error).toBeInstanceOf(FilesFailure);
		expect((error as FilesFailure).filesCode).toBe("INCOMPLETE");
		// at most what fitted in the first chunk, not megabytes
		expect(received).toBeLessThanOrEqual(10);
		await new Promise((r) => setTimeout(r, 100));
		expect(t.vm.killed).toBeGreaterThan(0);
	});

	test("an upload answer that goes on streaming is stopped and fails", async () => {
		const t = service(
			headerLine({ ok: true, result: { size: 3, name: "x" } }) + FLOOD,
		);
		const error = await failure(
			t.service.upload({
				dir,
				name: "x",
				size: 3,
				overwrite: false,
				stream: Readable.from([Buffer.from("abc")]),
			}),
		);
		expect(error.message).toContain("did not end the upload properly");
		expect(t.vm.killed).toBeGreaterThan(0);
	});

	test("an upload whose helper never goes away after its answer is stopped", async () => {
		const t = service(
			`${headerLine({ ok: true, result: { size: 3, name: "x" } })} process.stdin.resume(); setInterval(() => {}, 1000);`,
			{ afterAnswerMs: 300 },
		);
		const error = await failure(
			t.service.upload({
				dir,
				name: "x",
				size: 3,
				overwrite: false,
				stream: Readable.from([Buffer.from("abc")]),
			}),
		);
		expect(error.message).toContain("did not end the upload properly");
		expect(t.vm.killed).toBeGreaterThan(0);
	});
});

describe("a machine that sends a giant line", () => {
	test("a header line without an end is stopped at the header limit", async () => {
		const t = service(`
process.stdout.write("NEOFILES1 {");
const block = Buffer.alloc(1 << 20, 97);
process.stdout.on("error", () => process.exit(0));
(function go() { while (process.stdout.write(block)) {} process.stdout.once("drain", go); })();
process.stdin.resume();
`);
		const error = await failure(t.service.stat(dir));
		expect(error.message).toContain("garbled");
		expect(t.vm.killed).toBeGreaterThan(0);
	}, 120_000);

	test("a banner line without an end is stopped at the small noise limit", async () => {
		const t = service(`
const block = Buffer.alloc(32 * 1024, 120);
process.stdout.on("error", () => process.exit(0));
(function go() { while (process.stdout.write(block)) {} process.stdout.once("drain", go); })();
process.stdin.resume();
`);
		const error = await failure(t.service.stat(dir));
		expect(error.message).toContain("garbled");
		expect(t.vm.killed).toBeGreaterThan(0);
		// No wall-clock bound, and no time limit of the service that could end the call first (NO_TIME_LIMIT): the flooding
		// child competes with the whole parallel run for CPU (39 ms alone, 14 to 18 s inside `pnpm check`, which made the
		// 20 s quick timeout win and the error "did not answer in time"). Without the noise limit the flood is never ended.
	}, 120_000);
});

describe("a machine that sends an answer that makes no sense", () => {
	test.each([
		["size is not a number", { size: "NaN", mtime: 1, name: "f" }],
		["size is negative", { size: -1, mtime: 1, name: "f" }],
		["size is fractional", { size: 1.5, mtime: 1, name: "f" }],
		["mtime is not a number", { size: 1, mtime: "soon", name: "f" }],
		["name is not a string", { size: 1, mtime: 1, name: 7 }],
		["name is huge", { size: 1, mtime: 1, name: "n".repeat(5000) }],
	])("a download header where %s is refused", async (_why, result) => {
		const t = service(
			`${headerLine({ ok: true, result })} process.stdin.resume(); setInterval(() => {}, 1000);`,
		);
		const error = await failure(t.service.download(`${dir}/f`));
		expect((error as FilesFailure).filesCode).toBe("IO");
		expect(error.message).toContain("does not make sense");
		expect(t.vm.killed).toBeGreaterThan(0);
	});

	test("a name with a lone surrogate does not break the download header", () => {
		const header = contentDisposition("bad\uD800name.txt");
		expect(header).toContain("attachment");
		expect(header).toContain("%EF%BF%BD");
	});
});
