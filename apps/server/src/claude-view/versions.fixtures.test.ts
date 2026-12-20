import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CHECKED_CLAUDE_VERSIONS } from "./bridge/commands.js";
import { SessionModel, type ToolCallItem } from "./model.js";
import { parseLine } from "./parse.js";
import {
	compareVersions,
	newerThanTested,
	TESTED_VERSIONS,
} from "./versions.js";

const versionsDir = join(
	dirname(fileURLToPath(import.meta.url)),
	"fixtures",
	"versions",
);
const files = readdirSync(versionsDir).filter((f) => f.endsWith(".jsonl"));
const linesOf = (file: string) =>
	readFileSync(join(versionsDir, file), "utf8").split("\n").filter(Boolean);

it("TESTED_VERSIONS is exactly the list of version fixtures", () => {
	expect([...TESTED_VERSIONS].sort(compareVersions)).toEqual(
		files.map((f) => f.replace(/\.jsonl$/, "")).sort(compareVersions),
	);
});

it("every version whose built-in commands were compared has a fixture", () => {
	for (const version of CHECKED_CLAUDE_VERSIONS)
		expect(TESTED_VERSIONS as readonly string[]).toContain(version);
});

it("a version above the newest fixture is flagged, the fixture versions are not", () => {
	for (const version of TESTED_VERSIONS)
		expect(newerThanTested(version)).toBe(false);
	const newest = [...TESTED_VERSIONS].sort(compareVersions).at(-1) ?? "0";
	const [major, minor, patch] = newest.split(".").map(Number);
	expect(newerThanTested(`${major}.${minor}.${(patch ?? 0) + 1}`)).toBe(true);
});

describe.each(files)("fixture %s", (file) => {
	const version = file.replace(/\.jsonl$/, "");
	// 2.1.348 and 2.1.349 are synthetic and hold every kind; 2.1.353 is a real recording (a prompt, one Bash call, its answer)
	const recorded = !["2.1.348", "2.1.349"].includes(version);

	it("parses without unreadable lines and yields every kind the view needs", () => {
		const kinds = new Set<string>();
		const tools = new Map<string, ToolCallItem["result"]>();
		let withVersion = 0;
		for (const line of linesOf(file)) {
			const parsed = parseLine(line, "main");
			expect(parsed.skipped ?? "").not.toMatch(
				/bad-json|unknown-type|oversize/,
			);
			const raw = JSON.parse(line) as { version?: string };
			if (raw.version !== undefined) {
				withVersion++;
				expect(raw.version).toBe(version);
			}
			for (const event of parsed.events) {
				kinds.add(event.kind);
				if (event.kind === "tool-result")
					tools.set(event.toolCallId, {
						at: event.at,
						text: event.text,
						isError: event.isError,
						truncated: event.truncated,
						images: event.images,
						...(event.view ? { view: event.view } : {}),
					});
			}
		}
		expect(withVersion).toBeGreaterThan(0);
		for (const kind of [
			"user-message",
			"assistant-text",
			"tool-call",
			"tool-result",
			...(recorded ? [] : ["assistant-thinking", "local-command"]),
		])
			expect(kinds, kind).toContain(kind);
		expect(
			[...tools.values()].some((r) => r?.view?.stdout === "cv-record"),
		).toBe(true);
		if (!recorded)
			expect(tools.get("toolu_edit1")?.view?.structuredPatch?.length).toBe(1);
	});

	it("builds a thread with every tool call paired", () => {
		const model = new SessionModel();
		for (const line of linesOf(file))
			model.applyAll(parseLine(line, "main").events);
		const calls = model
			.lane("main")
			.filter((i): i is ToolCallItem => i.kind === "tool-call");
		expect(calls.map((c) => c.name)).toEqual(
			recorded ? ["Bash"] : ["Bash", "Edit"],
		);
		for (const call of calls) {
			expect(call.orphan).toBeUndefined();
			expect(call.status).toBe("done");
			expect(call.result).toBeDefined();
		}
		expect(model.summary.turn).toBe("idle");
	});
});
