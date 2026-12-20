import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { MAX_RESULT, parseLine } from "./parse.js";
import {
	PROJECTION,
	persistedSize,
	projectPermission,
	projectToolUseResult,
} from "./project.js";
import type { ViewEvent } from "./types.js";

const dir = join(dirname(fileURLToPath(import.meta.url)), "fixtures");

type ToolResultEvent = Extract<ViewEvent, { kind: "tool-result" }>;

/** The tool-result events of session-tools.jsonl, keyed by the case name (`toolu_<Case>`). */
function toolResults(): Record<string, ToolResultEvent> {
	const out: Record<string, ToolResultEvent> = {};
	for (const line of readFileSync(join(dir, "session-tools.jsonl"), "utf8")
		.split("\n")
		.filter(Boolean))
		for (const event of parseLine(line).events)
			if (event.kind === "tool-result")
				out[event.toolCallId.replace(/^toolu_/, "")] = event;
	return out;
}

describe("projection of toolUseResult", () => {
	it("projects only whitelisted fields of every tool shape", () => {
		const results = toolResults();
		expect(results.Bash?.view).toEqual({
			stdout: "out",
			stderr: "err",
			interrupted: false,
			isImage: false,
			noOutputExpected: false,
		});
		expect(results.Bash?.permission).toEqual({
			decision: "accept",
			source: "config",
			reasonType: "mode",
		});
		expect(results.Edit?.view?.structuredPatch?.[0]?.lines).toEqual([
			" a",
			"-b",
			"+c",
		]);
		expect(results.Edit?.view?.filePath).toBe("/w/a.ts");
		expect(results.Write?.view?.writeType).toBe("create");
		expect(results.ReadText?.view?.file).toEqual({
			filePath: "/w/a.ts",
			numLines: 20,
			startLine: 1,
			totalLines: 300,
		});
		expect(results.ReadImage?.view?.file?.image).toEqual({
			type: "image/png",
			width: 800,
			height: 600,
		});
		expect(results.ReadImage?.images).toBe(1);
		expect(results.Grep?.view).toMatchObject({
			numFiles: 2,
			filenames: ["/w/a.ts", "/w/b.ts"],
			mode: "files_with_matches",
		});
		expect(results.Glob?.view).toMatchObject({ numFiles: 3, truncated: false });
		expect(results.WebFetch?.view).toMatchObject({
			url: "https://docs.example.org/x",
			code: 200,
			codeText: "OK",
		});
		expect(results.WebSearch?.view?.links).toEqual([
			{ title: "T", url: "https://example.org/a" },
		]);
		expect(results.WebSearch?.view).toMatchObject({
			query: "q",
			searchCount: 1,
			durationSeconds: 1.5,
		});
		expect(results.AgentAsync?.view).toMatchObject({
			isAsync: true,
			agentId: "a1",
			status: "async_launched",
		});
		expect(results.AgentTeammate?.view).toMatchObject({
			agentType: "reviewer",
			name: "rev",
			color: "green",
			resolvedModel: "claude-sonnet-5-5",
		});
		expect(results.AskUserQuestion?.view?.answers).toEqual({
			"Which one?": "A",
		});
		expect(results.SendMessage?.view).toMatchObject({
			success: true,
			target: "lead",
			summary: "sum",
		});
		expect(results.TaskStop?.view).toMatchObject({
			taskType: "local_bash",
			command: "npm run dev",
			taskId: "t1",
		});
		expect(results.Monitor?.view).toMatchObject({ taskId: "m1" });
		expect(results.Skill?.view).toMatchObject({
			success: true,
			commandName: "review",
		});
		expect(results.ToolSearch?.view).toMatchObject({
			matches: 2,
			query: "slack",
		});
	});

	it("never copies file bodies, base64, original files, routed text or tmux fields", () => {
		const json = JSON.stringify(toolResults());
		for (const secret of [
			"SECRET-FILE-BODY",
			"QUJD",
			"SECRET-ORIGINAL",
			"SECRET-WRITE",
			"SECRET-ROUTED",
			"%9",
			"outputFile",
			"tmux",
		])
			expect(json).not.toContain(secret);
	});

	it("works without a toolUseResult and ignores a string or array one", () => {
		const results = toolResults();
		expect(results.BashNoResult?.view).toBeUndefined();
		expect(results.BashNoResult?.isError).toBe(true);
		expect(results.BashNoResult?.text).toContain("boom");
		expect(results.StringError?.view).toBeUndefined();
		expect(results.StringError?.text).toBe("Error: boom");
		expect(results.Mcp?.view).toBeUndefined();
		expect(results.Mcp?.text).toBe("hi");
		expect(results.Mcp?.permission).toBeUndefined();
	});

	it("caps patches, links, filenames, answers and every string", () => {
		const hunk = (count: number) => ({
			oldStart: 1,
			oldLines: count,
			newStart: 1,
			newLines: count,
			lines: Array.from({ length: count }, (_, i) => `+l${i}`),
		});
		const patch = projectToolUseResult({
			structuredPatch: [hunk(600), hunk(400)],
		});
		const total = patch?.structuredPatch?.reduce(
			(sum, h) => sum + h.lines.length,
			0,
		);
		expect(total).toBe(PROJECTION.patchLines);
		expect(patch?.patchTruncated).toBe(true);
		expect(
			projectToolUseResult({
				results: [
					{
						content: Array.from({ length: 50 }, (_, i) => ({
							title: `t${i}`,
							url: `https://example.org/${i}`,
						})),
					},
				],
			})?.links,
		).toHaveLength(PROJECTION.links);
		expect(
			projectToolUseResult({
				filenames: Array.from({ length: 300 }, (_, i) => `/f${i}`),
			})?.filenames,
		).toHaveLength(PROJECTION.filenames);
		expect(
			Object.keys(
				projectToolUseResult({
					answers: Object.fromEntries(
						Array.from({ length: 20 }, (_, i) => [`q${i}`, "a"]),
					),
				})?.answers ?? {},
			),
		).toHaveLength(PROJECTION.answers);
		const name = projectToolUseResult({ name: "n".repeat(10_000) })?.name ?? "";
		expect(name.length).toBeLessThan(PROJECTION.string + 60);
		expect(name).toMatch(/\[\.\.\. \d+ more characters\]$/);
		const stdout =
			projectToolUseResult({ stdout: "o".repeat(50_000) })?.stdout ?? "";
		expect(stdout.length).toBeLessThan(MAX_RESULT + 60);
		expect(stdout).toMatch(/\[\.\.\. \d+ more characters\]$/);
	});

	it("strips ANSI from projected stdout and stderr", () => {
		expect(
			projectToolUseResult({ stdout: "\u001b[32mok", stderr: "\u001b[31mbad" }),
		).toEqual({ stdout: "ok", stderr: "bad" });
	});

	it("drops values of the wrong type instead of failing", () => {
		expect(
			projectToolUseResult({
				stdout: 5,
				interrupted: "yes",
				structuredPatch: "x",
				filenames: [1, "ok"],
				file: "x",
				answers: { q: 1, r: "ok" },
			}),
		).toEqual({ filenames: ["ok"], answers: { r: "ok" } });
		expect(projectToolUseResult(null)).toBeUndefined();
		expect(projectToolUseResult({})).toBeUndefined();
		expect(projectToolUseResult({ unknownKey: "x" })).toBeUndefined();
	});

	it("reads the size of a persisted output", () => {
		expect(
			persistedSize(
				"<persisted-output> Output too large (15.8KB). Full output saved to: /x",
			),
		).toBe("15.8KB");
		expect(persistedSize("plain")).toBeUndefined();
		expect(toolResults().Persisted?.persisted).toBe("15.8KB");
		expect(toolResults().Bash?.persisted).toBeUndefined();
	});
});

describe("permission decision", () => {
	it("reads accept and reject and refuses anything else", () => {
		expect(
			projectPermission({
				decision: "reject",
				source: "hook",
				reasonType: "hook",
				reasonCode: "secret",
			}),
		).toEqual({ decision: "reject", source: "hook", reasonType: "hook" });
		expect(projectPermission({ decision: "maybe" })).toBeUndefined();
		expect(projectPermission("accept")).toBeUndefined();
		expect(projectPermission(undefined)).toBeUndefined();
	});
});

describe("the task tool results", () => {
	it("projects TaskCreate, TaskUpdate, TeamCreate and the teammate spawn", () => {
		expect(
			projectToolUseResult({
				task: { id: "1", subject: "say ok", description: "SECRET" },
			}),
		).toEqual({ task: { id: "1", subject: "say ok" } });
		expect(
			projectToolUseResult({
				success: true,
				taskId: "1",
				updatedFields: ["status", 3, "owner"],
				statusChange: { from: "pending", to: "completed" },
			}),
		).toMatchObject({
			success: true,
			taskId: "1",
			updatedFields: ["status", "owner"],
			statusChange: { from: "pending", to: "completed" },
		});
		expect(
			projectToolUseResult({ team_name: "m3t", lead_agent_id: "x" }),
		).toEqual({ teamName: "m3t" });
		const spawn = projectToolUseResult({
			status: "teammate_spawned",
			name: "scout",
			color: "blue",
			agent_id: "scout@session-1",
			tmux_pane_id: "%1",
			prompt: "SECRET",
		});
		expect(spawn).toMatchObject({
			status: "teammate_spawned",
			name: "scout",
			color: "blue",
		});
		expect(JSON.stringify(spawn)).not.toContain("SECRET");
		expect(JSON.stringify(spawn)).not.toContain("%1");
	});
	it("caps the lists", () => {
		const view = projectToolUseResult({
			updatedFields: Array.from({ length: 50 }, () => "f"),
		});
		expect(view?.updatedFields).toHaveLength(20);
	});
});
