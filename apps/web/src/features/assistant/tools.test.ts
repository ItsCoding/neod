import { describe, expect, it } from "vitest";
import { markerPosition } from "./StepCard";
import {
	approvalView,
	humanizeTool,
	outcomeOf,
	toolDetail,
	toolLabel,
	toolResult,
	toolView,
} from "./tools";
import type { PendingApproval } from "./watch";

const pending = (patch: Partial<PendingApproval> = {}): PendingApproval => ({
	chatId: "c1",
	approvalId: "t1",
	tool: "host_shell",
	summary: "Run a command on the host?",
	risk: "shell",
	input: { command: "uptime" },
	...patch,
});

/** A stored or streamed tool part as the real server makes it (never the AI SDK approval protocol). */
const part = (patch: Record<string, unknown> = {}) => ({
	type: "tool-host_shell",
	toolCallId: "t1",
	state: "input-available",
	input: { command: "uptime" },
	...patch,
});

describe("tool parts", () => {
	it("reads static and dynamic tool parts and nothing else", () => {
		expect(toolView({ type: "text", text: "x" })).toBeNull();
		expect(toolView({ type: "data-step", data: {} })).toBeNull();
		expect(toolView({ type: "tool-machine_list" })).toBeNull(); // no call id
		expect(
			toolView({
				type: "tool-machine_get",
				toolCallId: "a",
				state: "output-available",
				input: { machine: "web01" },
				output: { text: "running" },
			}),
		).toMatchObject({ name: "machine_get", state: "ok" });
		expect(
			toolView({
				type: "dynamic-tool",
				toolName: "x_y",
				toolCallId: "a",
				state: "input-available",
			}),
		).toMatchObject({ name: "x_y", state: "running" });
	});

	it("takes the state of a stored call from its outcome", () => {
		const at = (outcome: string, state = "output-available") =>
			toolView(part({ outcome, state }))?.state;
		expect(at("ran")).toBe("ok");
		expect(at("denied")).toBe("denied");
		expect(at("stopped")).toBe("stopped");
		expect(at("failed", "output-error")).toBe("failed");
	});

	it("reads the same outcome from the flags of a live final part (the chunk cannot carry `outcome`)", () => {
		const out = (output: unknown) =>
			outcomeOf(part({ state: "output-available", output }));
		expect(out({ text: "ok" })).toBe("ran");
		expect(out({ text: "x", denied: true })).toBe("denied");
		expect(out({ text: "x", stopped: true })).toBe("stopped");
		expect(out({ text: "x", failed: true })).toBe("failed");
		expect(outcomeOf(part({ state: "output-error" }))).toBe("failed");
		expect(outcomeOf(part({ state: "input-available" }))).toBeNull();
	});

	it("falls back to the state for a message stored before outcomes existed", () => {
		expect(toolView(part({ state: "output-available" }))?.state).toBe("ok");
		expect(toolView(part({ state: "output-error" }))?.state).toBe("failed");
	});

	it("labels a row with the first named field of its input", () => {
		const view = toolView({
			type: "tool-machine_power",
			toolCallId: "t",
			state: "output-available",
			input: { action: "start", machine: "web01" },
			output: { text: "started\nmore" },
		});
		expect(view && toolLabel(view)).toEqual({
			verb: "Machine power",
			target: "web01",
		});
		expect(humanizeTool("host_status")).toBe("Host status");
	});

	it("shows the text of an object output as the short result, never the opening brace", () => {
		const view = toolView({
			type: "tool-machine_power",
			toolCallId: "t",
			state: "output-available",
			input: {},
			output: { text: "started\nmore", shotIds: ["s1"] },
		});
		expect(view && toolResult(view)).toBe("started");
		expect(view && toolDetail(view)).toContain("started\nmore");
		expect(view && toolDetail(view)).not.toContain("shotIds");
		// a plain string output (an old message) still works
		const old = toolView({
			type: "tool-a",
			toolCallId: "t",
			state: "output-available",
			input: {},
			output: "line one\nline two",
		});
		expect(old && toolResult(old)).toBe("line one");
	});

	it("says denied and stopped in the row, and shows the fixed sentence of a failed tool", () => {
		const denied = toolView(
			part({ outcome: "denied", state: "output-available" }),
		);
		expect(denied && toolResult(denied)).toBe("denied");
		const stopped = toolView(
			part({ outcome: "stopped", state: "output-available" }),
		);
		expect(stopped && toolResult(stopped)).toBe("stopped");
		const view = toolView({
			type: "tool-a",
			toolCallId: "t",
			state: "output-error",
			input: {},
			errorText: "The tool failed.",
		});
		expect(view && toolResult(view)).toBe("The tool failed.");
		expect(view && toolDetail(view)).toContain("The tool failed.");
	});
});

describe("approval cards", () => {
	it("shows the exact host shell command, never cut", () => {
		const long = `virsh domifaddr web01 --source agent ${"--x ".repeat(100)}`;
		const card = approvalView(
			toolView(part({ input: { command: long } })),
			pending({ input: { command: long } }),
		);
		expect(card?.command).toBe(long);
		expect(card?.status).toBe("wait");
	});

	it("draws a card from the event alone when no tool part exists (a reload, another tab)", () => {
		const card = approvalView(null, pending({ input: { command: "df -h" } }));
		expect(card).toMatchObject({
			approvalId: "t1",
			toolCallId: "t1",
			tool: "host_shell",
			status: "wait",
			command: "df -h",
		});
	});

	it("a pending host shell call never says it ran", () => {
		for (const view of [toolView(part()), null]) {
			const card = approvalView(view, pending());
			expect(card?.status).toBe("wait");
			expect(card?.output).toBeNull();
		}
		// and a call with no pending approval that has not finished is "running", not "ran"
		expect(approvalView(toolView(part()), undefined)?.status).toBe("running");
	});

	it("takes a finished host shell call from its stored outcome", () => {
		const at = (patch: Record<string, unknown>) =>
			approvalView(toolView(part(patch)), undefined);
		expect(
			at({
				outcome: "ran",
				state: "output-available",
				output: { text: " 10:00 up 3 days" },
			}),
		).toMatchObject({
			status: "ran",
			command: "uptime",
			output: " 10:00 up 3 days",
		});
		expect(
			at({
				outcome: "denied",
				state: "output-available",
				output: { text: "[the owner did not allow this call]", denied: true },
			}),
		).toMatchObject({ status: "denied", output: null });
		expect(
			at({
				outcome: "stopped",
				state: "output-available",
				output: {
					text: "[stopped by the owner before it finished]",
					stopped: true,
				},
			}),
		).toMatchObject({ status: "stopped", output: null });
		expect(
			at({ outcome: "failed", state: "output-error", errorText: "No route." }),
		).toMatchObject({ status: "failed", failure: "No route." });
	});

	it("shows a denied or stopped call of any tool as a card, and a call that simply ran as a row", () => {
		const view = (patch: Record<string, unknown>) =>
			toolView({
				type: "tool-machine_exec",
				toolCallId: "t",
				input: { machine: "web01", command: "ls" },
				...patch,
			});
		expect(
			approvalView(
				view({ outcome: "denied", state: "output-available" }),
				undefined,
			)?.status,
		).toBe("denied");
		expect(
			approvalView(
				view({ outcome: "stopped", state: "output-available" }),
				undefined,
			)?.status,
		).toBe("stopped");
		expect(
			approvalView(
				view({
					outcome: "ran",
					state: "output-available",
					output: { text: "" },
				}),
				undefined,
			),
		).toBeNull();
		expect(
			approvalView(view({ state: "input-available" }), undefined),
		).toBeNull();
	});

	it("keeps the card of a call the owner was asked about, and says it ran", () => {
		const ran = toolView({
			type: "tool-machine_exec",
			toolCallId: "t",
			input: { machine: "web01", command: "ls" },
			outcome: "ran",
			state: "output-available",
			output: { text: "files" },
		});
		expect(approvalView(ran, undefined)).toBeNull();
		expect(approvalView(ran, undefined, true)?.status).toBe("ran");
	});

	it("shows the exact input of a pending call that is not a shell command", () => {
		const input = { action: "left_click", coordinate: [640, 262] };
		const card = approvalView(
			null,
			pending({ tool: "computer", risk: "control", machine: "web01", input }),
		);
		expect(card?.command).toBeNull();
		expect(card?.details).toBe(JSON.stringify(input, null, 2));
	});

	it("offers Allow for this chat only for a control call on a machine, using the event's machine", () => {
		const grant = (patch: Partial<PendingApproval>) =>
			approvalView(null, pending(patch))?.canGrant;
		expect(
			grant({
				tool: "machine_exec",
				risk: "control",
				machine: "web01",
				input: { command: "ls" },
			}),
		).toBe(true);
		// `computer` has no machine in its input: the event carries the run's active machine
		expect(
			grant({
				tool: "computer",
				risk: "control",
				machine: "web01",
				input: { action: "screenshot" },
			}),
		).toBe(true);
		// never for an always-ask or a shell call, even with a machine
		expect(grant({ risk: "always", machine: "web01" })).toBe(false);
		expect(grant({ risk: "shell", machine: "web01" })).toBe(false);
		// never without a machine, even when the input names one
		expect(
			grant({
				tool: "machine_exec",
				risk: "control",
				input: { machine: "web01" },
			}),
		).toBe(false);
		// and only while it waits
		expect(
			approvalView(
				toolView(
					part({
						type: "tool-computer",
						outcome: "denied",
						state: "output-available",
					}),
				),
				undefined,
			)?.canGrant,
		).toBe(false);
	});

	it("uses neod's summary as the title, never a model reason", () => {
		const card = approvalView(
			toolView(part({ type: "tool-machine_exec" })),
			pending({
				tool: "machine_exec",
				risk: "control",
				summary: "Run a command in web01?",
			}),
		);
		expect(card?.title).toBe("Run a command in web01?");
		expect(card).not.toHaveProperty("claim");
	});
});

describe("the AI SDK approval protocol is not what the server speaks", () => {
	// The real server waits inside the tool call and tells the page through the watch. A part that carries the AI SDK's approval
	// fields must not make a card with buttons, and the web must not read those fields again.
	it("makes no waiting card from `approval-requested` or `part.approval`", () => {
		const sdk = {
			type: "tool-machine_exec",
			toolCallId: "t",
			state: "approval-requested",
			input: { machine: "web01", command: "rm -rf /tmp/x" },
			approval: { id: "ap", reason: "Nothing outside web01 is touched." },
		};
		const view = toolView(sdk);
		expect(view?.state).toBe("running");
		expect(approvalView(view, undefined)).toBeNull();
	});

	it("does not read `output-denied` or an `approval.approved` flag as the owner's answer", () => {
		const view = toolView({
			type: "tool-machine_exec",
			toolCallId: "t",
			state: "output-denied",
			input: {},
			approval: { id: "x", approved: false },
		});
		expect(view?.state).toBe("running");
		expect(approvalView(view, undefined)).toBeNull();
	});

	it("keeps those field names out of the sources that draw a card", () => {
		const sources = import.meta.glob(
			[
				"./tools.ts",
				"./Thread.tsx",
				"./ApprovalCard.tsx",
				"./AssistantPage.tsx",
			],
			{ query: "?raw", import: "default", eager: true },
		) as Record<string, string>;
		expect(Object.keys(sources)).toHaveLength(4);
		for (const [file, source] of Object.entries(sources)) {
			for (const word of [
				"approval-requested",
				"approval-responded",
				"output-denied",
				"isAutomatic",
				"tool-approval",
				"addToolApprovalResponse",
				"part.approval",
			]) {
				expect(source.includes(word), `${file} mentions ${word}`).toBe(false);
			}
		}
	});
});

describe("the sentence of a failed call, live and stored", () => {
	const SENTENCE = 'There is no machine named "web01".';
	// The live final part: the server returns a failure as a result, so the part is `output-available` with `failed: true`.
	const live = part({
		type: "tool-machine_use",
		state: "output-available",
		input: { machine: "web01" },
		output: { text: SENTENCE, failed: true },
	});
	// The stored part: the same call after the step was stored (`messages.ts` turns the failed result into `output-error`).
	const stored = part({
		type: "tool-machine_use",
		state: "output-error",
		input: { machine: "web01" },
		errorText: SENTENCE,
		outcome: "failed",
	});

	it("reads output.text of a live failed result", () => {
		const view = toolView(live);
		expect(view).toMatchObject({ state: "failed", errorText: SENTENCE });
		expect(toolResult(view as NonNullable<typeof view>)).toBe(SENTENCE);
		expect(toolDetail(view as NonNullable<typeof view>)).toContain(SENTENCE);
	});

	it("gives the same words live and stored, in the row and in the approval card", () => {
		const a = toolView(live);
		const b = toolView(stored);
		expect(a && toolResult(a)).toBe(b && toolResult(b));
		expect(a && toolDetail(a).split("result\n")[1]).toBe(
			b && toolDetail(b).split("result\n")[1],
		);
		const card = (view: typeof a) =>
			approvalView(view, undefined, true)?.failure;
		expect(card(a)).toBe(SENTENCE);
		expect(card(b)).toBe(SENTENCE);
	});

	it("keeps the generic sentence only when no sentence exists", () => {
		const bare = toolView(
			part({ state: "output-available", output: { failed: true } }),
		);
		expect(bare?.state).toBe("failed");
		expect(bare && toolResult(bare)).toBe("The tool failed.");
		// A result that did not fail never turns its text into an error.
		const ok = toolView(
			part({ state: "output-available", output: { text: "fine" } }),
		);
		expect(ok?.errorText).toBeNull();
	});
});

describe("the click marker of a step card", () => {
	it("is placed in percent of the screenshot's own size", () => {
		expect(
			markerPosition({ x: 640, y: 262 }, { width: 1280, height: 720 }),
		).toEqual({ left: 50, top: (262 / 720) * 100 });
	});
	it("stays inside the picture and is absent without a click or a size", () => {
		expect(
			markerPosition({ x: 5000, y: 5000 }, { width: 1280, height: 720 }),
		).toEqual({ left: 100, top: 100 });
		expect(
			markerPosition({ x: null, y: null }, { width: 10, height: 10 }),
		).toBeNull();
		expect(markerPosition({ x: 1, y: 1 }, null)).toBeNull();
		expect(markerPosition({ x: 1, y: 1 }, { width: 0, height: 0 })).toBeNull();
	});
});

describe("web access in tool rows and cards", () => {
	const search = (patch: Record<string, unknown> = {}) =>
		toolView({
			type: "tool-web_search",
			toolCallId: "s1",
			providerExecuted: true,
			state: "output-available",
			outcome: "ran",
			input: { query: "nginx 1.27 release notes" },
			output: {
				text: "2 results",
				results: [
					{ url: "https://nginx.org/en/CHANGES", title: "nginx changes" },
					{ url: "https://example.org/x", title: "" },
				],
			},
			...patch,
		}) as NonNullable<ReturnType<typeof toolView>>;

	it("a search reads 'Search on the web <query>' with its result count, and expands to the found pages", () => {
		const view = search();
		expect(toolLabel(view)).toEqual({
			verb: "Search on the web",
			target: "nginx 1.27 release notes",
		});
		expect(toolResult(view)).toBe("2 results");
		expect(toolDetail(view)).toBe(
			[
				"nginx 1.27 release notes",
				"nginx changes - https://nginx.org/en/CHANGES",
				"https://example.org/x",
			].join("\n"),
		);
	});

	it("a search that is still streaming has the provider's own result list", () => {
		const view = search({
			output: [
				{ url: "https://a.example/", title: "A", encryptedContent: "x" },
				{ url: "https://b.example/", encryptedContent: "y" },
				{ url: "https://c.example/" },
			],
		});
		expect(toolResult(view)).toBe("3 results");
		expect(toolDetail(view)).not.toContain("encryptedContent");
	});

	it("a fetch reads 'Read page <address>' with the page's title", () => {
		const view = toolView({
			type: "tool-web_fetch",
			toolCallId: "f1",
			providerExecuted: true,
			state: "output-available",
			outcome: "ran",
			input: { url: "https://nginx.org/en/CHANGES" },
			output: {
				text: "Fetched nginx changes",
				url: "https://nginx.org/en/CHANGES",
				title: "nginx changes",
			},
		}) as NonNullable<ReturnType<typeof toolView>>;
		expect(toolLabel(view)).toEqual({
			verb: "Read page",
			target: "https://nginx.org/en/CHANGES",
		});
		expect(toolResult(view)).toBe("Fetched nginx changes");
	});

	it("a failed search shows the API's code as the failed row", () => {
		const view = toolView({
			type: "tool-web_search",
			toolCallId: "s2",
			providerExecuted: true,
			state: "output-error",
			outcome: "failed",
			input: { query: "q" },
			errorText: "Search failed: max_uses_exceeded",
		}) as NonNullable<ReturnType<typeof toolView>>;
		expect(view.state).toBe("failed");
		expect(toolResult(view)).toBe("Search failed: max_uses_exceeded");
	});

	it("the card of the web gate carries the reason and the queries, and offers the conversation's grant in Normal only", () => {
		const info = pending({
			tool: "web_access",
			risk: "web",
			summary: "web_access",
			input: { reason: "Read the release notes", queries: ["a", "b"] },
		});
		const normal = approvalView(null, info, false, "normal");
		expect(normal).toMatchObject({
			title: "Web access",
			web: { reason: "Read the release notes", queries: ["a", "b"] },
			canGrantWeb: true,
			canGrant: false,
			details: null,
		});
		expect(approvalView(null, info, false, "ask")?.canGrantWeb).toBe(false);
		expect(approvalView(null, info, false, "auto")?.canGrantWeb).toBe(false);
		expect(approvalView(null, info)?.canGrantWeb).toBe(false);
	});

	it("an answered web card keeps its reason and offers nothing", () => {
		const view = toolView({
			type: "tool-web_access",
			toolCallId: "t1",
			state: "output-available",
			outcome: "denied",
			input: { reason: "why", queries: ["q"] },
			output: { text: "The owner declined web access.", denied: true },
		});
		const card = approvalView(view, undefined, true, "normal");
		expect(card).toMatchObject({
			status: "denied",
			web: { reason: "why", queries: ["q"] },
			canGrantWeb: false,
		});
	});
});
