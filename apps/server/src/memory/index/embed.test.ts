import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
	createEmbedder,
	type Embedder,
	embedderFrom,
	indexThreads,
} from "./embed.js";
import { modelFolder } from "./model.js";

/** One id per letter between a start and an end token; the model's numbers say which token and which place they are of. */
function parts(hidden = 384) {
	const runs: { ids: number[][]; mask: number[][] }[] = [];
	return {
		runs,
		tokenize: (text: string) => [
			1,
			...[...text].map((c) => c.charCodeAt(0)),
			2,
		],
		async run(ids: number[][], mask: number[][]) {
			runs.push({ ids, mask });
			const [tokens] = ids as [number[]];
			const data = new Float32Array(tokens.length * hidden);
			for (const [t, id] of tokens.entries()) {
				data[t * hidden] = 3 * (t + 1);
				data[t * hidden + 1] = 4 * (t + 1);
				// every token but the first says something else
				if (t > 0) data[t * hidden + 2] = id;
			}
			return { data, hidden };
		},
		close: vi.fn(async () => {}),
	};
}

describe("createEmbedder", () => {
	it("takes the first token and makes its length 1", async () => {
		const [vector] = await createEmbedder(parts()).embed(["ab"]);
		expect(vector).toHaveLength(384);
		expect(vector?.[0]).toBeCloseTo(0.6, 6);
		expect(vector?.[1]).toBeCloseTo(0.8, 6);
		expect(vector?.[2]).toBe(0);
		expect(Math.hypot(...(vector ?? []))).toBeCloseTo(1, 6);
	});

	it("gives the same numbers for a text alone and in a list, one text in each run", async () => {
		const made = parts();
		const embedder = createEmbedder(made);
		const [alone] = await embedder.embed(["short"]);
		const [, listed] = await embedder.embed(["a much longer text", "short"]);
		expect(listed).toEqual(alone);
		expect(made.runs.map((r) => r.ids.length)).toEqual([1, 1, 1]);
		for (const { ids, mask } of made.runs)
			expect(mask).toEqual([ids[0]?.map(() => 1)]);
	});

	it("cuts to 512 tokens and keeps the end token", async () => {
		const made = parts();
		await createEmbedder(made).embed(["x".repeat(2000)]);
		const ids = made.runs[0]?.ids[0] ?? [];
		expect(ids).toHaveLength(512);
		expect([ids[0], ids[510], ids[511]]).toEqual([1, "x".charCodeAt(0), 2]);
	});

	it("refuses a model of another width", async () => {
		await expect(createEmbedder(parts(768)).embed(["a"])).rejects.toThrow();
	});

	it("closes what it was made of", async () => {
		const made = parts();
		await createEmbedder(made).close();
		expect(made.close).toHaveBeenCalled();
	});
});

describe("indexThreads", () => {
	it("is half the processors, at least 1 and at most 4", () => {
		expect([1, 2, 3, 4, 6, 8, 64].map(indexThreads)).toEqual([
			1, 1, 1, 2, 3, 4, 4,
		]);
	});
});

describe("embedderFrom", () => {
	it("loads nothing before the files are checked", async () => {
		const dir = await mkdtemp(join(tmpdir(), "neo-model-"));
		const loaded = {} as Embedder;
		const load = vi.fn(async () => loaded);
		const embedder = embedderFrom(dir, 2, load);
		expect(await embedder()).toBeNull();
		await mkdir(modelFolder(dir), { recursive: true });
		await writeFile(join(modelFolder(dir), "model.onnx"), "not checked yet");
		expect(await embedder()).toBeNull();
		expect(load).not.toHaveBeenCalled();
		await writeFile(join(modelFolder(dir), "verified.json"), "{}");
		expect(await embedder()).toBe(loaded);
		expect(load).toHaveBeenCalledWith(modelFolder(dir), { threads: 2 });
		await rm(dir, { recursive: true, force: true });
	});
});
