// A formula or a diagram whose drawing part was never loaded, without a connection: its place says so.
import { describe, expect, it, vi } from "vitest";
import { createDrawer } from "./diagram-draw";
import { NOT_LOADED, renderFormula } from "./formula";

vi.mock("./formula-library", () => {
	throw new TypeError("Failed to fetch dynamically imported module");
});

describe("a drawing part that could not be loaded", () => {
	it("is named for a formula", async () => {
		const target = document.createElement("span");
		const result = await renderFormula(target, "x^2", false);
		expect(result).toEqual({ ok: false, reason: NOT_LOADED });
		expect(target.childNodes).toHaveLength(0);
	});

	it("is named for a diagram, and asked for again later", async () => {
		let starts = 0;
		const draw = createDrawer(() => {
			starts++;
			const worker = {
				onerror: null as null | (() => void),
				onmessage: null,
				postMessage: () => queueMicrotask(() => worker.onerror?.()),
				terminate: () => {},
			};
			return worker as unknown as Worker;
		});
		expect(await draw("flowchart TD", "light")).toEqual({
			ok: false,
			reason: NOT_LOADED,
		});
		await draw("flowchart TD", "light");
		expect(starts).toBe(2);
	});
});
