// A short number names a note within its project, so a call that reads one goes with the project of the folder it is made
// in, unless it names another. Made-up projects only.

import { describe, expect, it } from "vitest";
import { session } from "./mod-memory-session.js";

/** What the last memory tool call sent to neod. */
function sentArguments(neod: Awaited<ReturnType<typeof session>>["neod"]) {
	const body = neod.sent.filter((s) => s.url.endsWith("/mcp")).at(-1)?.body;
	return (
		JSON.parse(body ?? "{}") as {
			params: { arguments: Record<string, unknown> };
		}
	).params.arguments;
}

describe("a note read by its short number", () => {
	it("is asked for in the project of the folder", async () => {
		const s = await session();
		await s.claude.tool("memory_read", { address: "#12" });
		expect(sentArguments(s.neod)).toEqual({
			address: "#12",
			project: expect.any(String),
			// the project the session is in, from which one that is kept to itself is seen
			from_project: expect.any(String),
		});
	});

	it("is asked for in another project where one is named, and a long address goes as it is", async () => {
		const s = await session();
		await s.claude.tool("memory_read", { address: "#12", project: "p-shed" });
		expect(sentArguments(s.neod)).toEqual({
			address: "#12",
			project: "p-shed",
			from_project: expect.any(String),
		});
		await s.claude.tool("memory_read", { address: "note:abc" });
		expect(sentArguments(s.neod)).toEqual({
			address: "note:abc",
			from_project: expect.any(String),
		});
	});
});
