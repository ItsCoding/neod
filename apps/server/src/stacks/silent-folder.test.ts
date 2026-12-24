import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { StackRow } from "./store.js";
import {
	inlineInput,
	SIMPLE_COMPOSE,
	type StackHarness,
	stackHarness,
} from "./test-support.js";

// A stack's folder on a share whose server is gone: a look there never ends, and neod goes on answering.

const gone = vi.hoisted(() => ({ folder: "", asked: [] as string[] }));
vi.mock("node:fs/promises", async (original) => {
	const real = await original<typeof import("node:fs/promises")>();
	return {
		...real,
		statfs: (path: string, ...rest: unknown[]) => {
			if (gone.folder === "" || !String(path).startsWith(gone.folder))
				return real.statfs(path, ...(rest as []));
			gone.asked.push(String(path));
			return new Promise(() => {});
		},
	};
});

let h: StackHarness;
let row: StackRow;

beforeEach(async () => {
	gone.folder = "";
	gone.asked = [];
	h = stackHarness();
	const dir = join(h.dirs.base, "share", "site");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "compose.yaml"), SIMPLE_COMPOSE);
	await h.service.create(
		inlineInput("site", {
			source: { kind: "directory", path: dir, composeFile: "compose.yaml" },
			compose: undefined,
		}),
	);
	row = h.service.store.byName("site") as StackRow;
});
afterEach(async () => {
	vi.useRealTimers();
	await h.close();
});

/** How `work` ended within `ms` of a clock that the test moves; "waiting" when it has not. */
async function after(work: Promise<unknown>, ms: number): Promise<string> {
	let end = "waiting";
	work.then(
		(value) => {
			end = `gave ${value === null ? "nothing" : "text"}`;
		},
		(error: Error) => {
			end = error.message;
		},
	);
	await vi.advanceTimersByTimeAsync(ms);
	return end;
}

describe("a stack whose folder does not answer", () => {
	test("its compose file is refused after a short wait, and one thread waits for it", async () => {
		expect(await h.service.composeText(row)).toBe(SIMPLE_COMPOSE);
		gone.folder = h.service.layoutOf(row).projectDir;
		vi.useFakeTimers();
		expect(await after(h.service.composeText(row), 5_000)).toMatch(
			/compose\.yaml: its folder did not answer within 5 seconds/,
		);
		expect(await after(h.service.composeText(row), 5_000)).toMatch(
			/did not answer/,
		);
		// asked once for both: more questions would take neod's other file threads, one each
		expect(gone.asked).toEqual([join(gone.folder, "compose.yaml")]);
	});

	test("a deploy waits as long as a sleeping disk may need", async () => {
		gone.folder = h.service.layoutOf(row).projectDir;
		vi.useFakeTimers();
		const read = h.service.composeText(row, true);
		expect(await after(read, 20_000)).toBe("waiting");
		expect(await after(read, 20_000)).toMatch(/within 30 seconds/);
	});

	test("its variables are listed without the folder's .env", async () => {
		writeFileSync(
			join(h.service.layoutOf(row).projectDir, ".env"),
			"FROM_FOLDER=1\n",
		);
		const keys = async () =>
			(await h.service.env.list("site")).vars.map((v) => v.key);
		expect(await keys()).toContain("FROM_FOLDER");
		gone.folder = h.service.layoutOf(row).projectDir;
		vi.useFakeTimers();
		const listed = keys();
		await vi.advanceTimersByTimeAsync(10_000);
		expect(await listed).not.toContain("FROM_FOLDER");
	});
});
