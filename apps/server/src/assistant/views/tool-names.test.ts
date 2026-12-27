// The page names every tool on its row from one list of its own. This holds that list against the real registry: a new tool
// gets a plain name with it, and a name whose tool is gone does not stay.
import { describe, expect, test } from "vitest";
import { everyTool } from "./test-support.js";

// a file of the web app, loaded by address: the server's types do not reach over to it
const LIST = new URL(
	"../../../../web/src/features/assistant/tool-names.ts",
	import.meta.url,
).href;
// the provider's two searches are no tools of the registry
const PROVIDER = ["web_search", "web_fetch"];

const names = async () =>
	((await import(LIST)) as { TOOL_NAMES: Record<string, string> }).TOOL_NAMES;

describe("the plain names of the tools", () => {
	test("every tool has one", async () => {
		const listed = await names();
		const missing = [
			...everyTool().map((tool) => tool.name),
			...PROVIDER,
		].filter((name) => !Object.hasOwn(listed, name));
		expect(missing).toEqual([]);
	});

	test("none is left for a tool that is gone", async () => {
		const known = new Set([
			...everyTool().map((tool) => tool.name),
			...PROVIDER,
		]);
		expect(
			Object.keys(await names()).filter((name) => !known.has(name)),
		).toEqual([]);
	});

	test("each is short plain words", async () => {
		for (const [tool, name] of Object.entries(await names())) {
			expect(name, tool).toMatch(/^[A-Z][A-Za-z-]*( [A-Za-z-]+){0,4}$/);
			expect(name.length, tool).toBeLessThanOrEqual(28);
		}
	});
});
