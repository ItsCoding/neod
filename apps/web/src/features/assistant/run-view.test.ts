import { describe, expect, it } from "vitest";
import {
	EMPTY_RUN_VIEW,
	foldMessages,
	isActiveState,
	reduceDataPart,
	settleSteps,
	stepLimitNotice,
	toUiMessages,
} from "./run-view";

const state = (chatId: string, s: string) => ({
	type: "data-run-state",
	data: { chatId, state: s },
});
const cost = (chatId: string, costMicros: number, monthMicros: number) => ({
	type: "data-cost",
	data: { chatId, costMicros, monthMicros },
});
const step = (stepNo: number, shotId: string | null = `shot-${stepNo}`) => ({
	type: "data-step",
	data: { stepNo, machine: "web01", shotId, x: 10, y: 20, label: "Language" },
});
const action = () => ({
	type: "data-console-action",
	data: {
		machine: "web01",
		kind: "click",
		x: 10,
		y: 20,
		label: "click",
		at: 1,
	},
});

describe("the stream reducer", () => {
	it("maps the run state, the cost, the steps and the console action to the view", () => {
		let view = reduceDataPart("c1", EMPTY_RUN_VIEW, state("c1", "running"));
		view = reduceDataPart("c1", view, cost("c1", 41_000, 62_000_000));
		view = reduceDataPart("c1", view, step(1));
		view = reduceDataPart("c1", view, action());
		expect(view.state).toBe("running");
		expect(view.costMicros).toBe(41_000);
		expect(view.monthMicros).toBe(62_000_000);
		expect(view.steps.map((s) => s.stepNo)).toEqual([1]);
		expect(view.machine).toBe("web01");
		expect(view.lastAction?.label).toBe("click");
	});

	it("keeps the job each waiting call named", () => {
		const job = (toolCallId: string, jobId: string) => ({
			type: "data-job",
			transient: true,
			data: { toolCallId, jobId },
		});
		let view = reduceDataPart("c1", EMPTY_RUN_VIEW, job("t1", "j1"));
		view = reduceDataPart("c1", view, job("t2", "j2"));
		expect(view.jobs).toEqual({ t1: "j1", t2: "j2" });
	});

	it("ignores a part that names another chat", () => {
		const view = reduceDataPart("c1", EMPTY_RUN_VIEW, state("c2", "done"));
		expect(view).toBe(EMPTY_RUN_VIEW);
		expect(reduceDataPart("c1", EMPTY_RUN_VIEW, cost("c2", 5, 5))).toBe(
			EMPTY_RUN_VIEW,
		);
	});

	it("ignores parts that do not parse or are not the Assistant's", () => {
		for (const part of [
			null,
			"text",
			{ type: "text", text: "hi" },
			{ type: "data-run-state", data: { chatId: "c1", state: "exploding" } },
			{
				type: "data-cost",
				data: { chatId: "c1", costMicros: -1, monthMicros: 0 },
			},
			{ type: "data-step", data: { stepNo: 0 } },
		]) {
			expect(reduceDataPart("c1", EMPTY_RUN_VIEW, part)).toBe(EMPTY_RUN_VIEW);
		}
	});

	it("keeps one card per step, even when the part comes twice", () => {
		let view = reduceDataPart("c1", EMPTY_RUN_VIEW, step(1));
		view = reduceDataPart("c1", view, step(1));
		view = reduceDataPart("c1", view, step(2));
		expect(view.steps).toHaveLength(2);
	});

	it("leaves no agent marker once the run is over (a stopped run has no stale pointer)", () => {
		let view = reduceDataPart("c1", EMPTY_RUN_VIEW, state("c1", "running"));
		view = reduceDataPart("c1", view, action());
		expect(view.lastAction).not.toBeNull();
		for (const ended of ["done", "failed", "interrupted"]) {
			const after = reduceDataPart("c1", view, state("c1", ended));
			expect(after.lastAction).toBeNull();
			// and a late action part after the end draws nothing
			expect(reduceDataPart("c1", after, action()).lastAction).toBeNull();
		}
		// a waiting or paused run keeps its last action
		expect(
			reduceDataPart("c1", view, state("c1", "waiting")).lastAction,
		).not.toBeNull();
	});

	it("tells which states hold the run slot", () => {
		expect(
			(["running", "waiting", "paused", "stopping"] as const).every(
				isActiveState,
			),
		).toBe(true);
		expect(
			(["idle", "done", "failed", "interrupted", null] as const).some(
				isActiveState,
			),
		).toBe(false);
	});

	it("folds a whole stored thread", () => {
		const view = foldMessages("c1", [
			{ parts: [step(1), step(2)] },
			{ parts: [{ type: "text", text: "x" }, step(3)] },
		]);
		expect(view.steps.map((s) => s.stepNo)).toEqual([1, 2, 3]);
	});

	it("takes the machine and the last point from the last stored step (the action part is not stored)", () => {
		const view = foldMessages("c1", [
			{ parts: [step(1)] },
			{ parts: [{ type: "text", text: "x" }, step(2, "shot-9")] },
		]);
		expect(view.machine).toBe("web01");
		expect(view.lastAction).toEqual({
			machine: "web01",
			kind: "step",
			x: 10,
			y: 20,
			label: "Language",
			at: 0,
		});
		// no step stored, no point invented
		expect(foldMessages("c1", [{ parts: [] }]).lastAction).toBeNull();
	});

	it("draws no ring from a step of an earlier run: a new run starts with its owner's message, and no step of it exists yet (N4)", () => {
		const earlier = [
			{ role: "user", parts: [{ type: "text", text: "first" }] },
			{ role: "assistant", parts: [step(1), step(2)] },
		];
		// the run of the last message is still the one that made the step: the ring stays
		expect(foldMessages("c1", earlier).lastAction?.kind).toBe("step");
		// the owner sends again: a new run on the same machine has done nothing yet
		const started = [
			...earlier,
			{ role: "user", parts: [{ type: "text", text: "second" }] },
		];
		const view = foldMessages("c1", started);
		expect(view.lastAction).toBeNull();
		// the cards of the earlier steps stay in the thread
		expect(view.steps.map((s) => s.stepNo)).toEqual([1, 2]);
		// the first step of the new run brings the ring back, at its own place
		const next = foldMessages("c1", [
			...started,
			{ role: "assistant", parts: [step(1, "shot-new")] },
		]);
		expect(next.lastAction?.kind).toBe("step");
		// a system note of the harness does not start a run
		expect(
			foldMessages("c1", [
				...earlier,
				{ role: "system", parts: [{ type: "text", text: "note" }] },
			]).lastAction?.kind,
		).toBe("step");
	});

	it("does not let the stored point replace a live console action", () => {
		const live = reduceDataPart("c1", EMPTY_RUN_VIEW, action());
		const view = foldMessages("c1", [{ parts: [step(1)] }], live);
		expect(view.lastAction?.kind).toBe("click");
	});

	it("leaves the view alone for the approval part (the watch carries it)", () => {
		const approval = {
			type: "data-approval",
			id: "a1",
			data: { chatId: "c1", approvalId: "a1", state: "pending" },
		};
		expect(reduceDataPart("c1", EMPTY_RUN_VIEW, approval)).toBe(EMPTY_RUN_VIEW);
	});
});

describe("the step-limit notice", () => {
	const notice = { type: "data-step-limit", data: { steps: 150, limit: 150 } };
	it("is the notice in the latest message", () => {
		expect(
			stepLimitNotice([{ parts: [{ type: "text" }] }, { parts: [notice] }]),
		).toEqual({ steps: 150, limit: 150 });
	});
	it("is old once a later message came (the next send, or the continued run)", () => {
		expect(
			stepLimitNotice([{ parts: [notice] }, { parts: [{ type: "text" }] }]),
		).toBeNull();
		expect(stepLimitNotice([])).toBeNull();
	});
	it("ignores a malformed notice", () => {
		expect(
			stepLimitNotice([
				{ parts: [{ type: "data-step-limit", data: { steps: -1, limit: 0 } }] },
			]),
		).toBeNull();
	});
});

describe("stored messages", () => {
	it("become UI messages with the stored parts", () => {
		const [message] = toUiMessages([
			{
				id: "m1",
				chatId: "c1",
				parentId: null,
				role: "user",
				content: [{ type: "text", text: "hi" }],
				status: "complete",
				runId: null,
				createdAt: 1,
			},
		]);
		expect(message).toEqual({
			id: "m1",
			role: "user",
			parts: [{ type: "text", text: "hi" }],
		});
	});
});

describe("one card per step in a live message (settleSteps)", () => {
	const start = { type: "step-start" };
	const tool = (id: string) => ({
		type: "tool-computer",
		toolCallId: id,
		state: "output-available",
	});
	const card = (
		stepNo: number,
		label: string,
		shotId: string | null = null,
	) => ({
		type: "data-step",
		data: { stepNo, machine: "web01", shotId, x: null, y: null, label },
	});
	const cards = (parts: readonly { type: string }[]) =>
		parts.flatMap((p) =>
			p.type === "data-step"
				? [
						{
							n: (p as ReturnType<typeof card>).data.stepNo,
							label: (p as ReturnType<typeof card>).data.label,
						},
					]
				: [],
		);

	it("draws the tool's own card, then the stored card of the step, once", () => {
		// The tool's card, then the stored one of the same step (its number is the step's, the tool's counter is not).
		const parts = [start, tool("a"), card(5, "Click"), card(1, "")];
		expect(cards(settleSteps(parts))).toEqual([{ n: 1, label: "" }]);
	});

	it("draws one card while the step is still running, numbered as the step", () => {
		const parts = [start, tool("a"), card(1, "Use web01")];
		expect(cards(settleSteps(parts))).toEqual([{ n: 1, label: "Use web01" }]);
		// The second step: the tool counted 5 calls, the step is the second one of the run.
		const next = [
			...parts,
			card(1, "Use web01"),
			start,
			tool("b"),
			card(5, "Shot"),
		];
		expect(cards(settleSteps(next)).at(-1)).toEqual({ n: 2, label: "Shot" });
	});

	it("keeps one card per step across steps and drops the extra cards of calls inside one step", () => {
		const parts = [
			start,
			tool("a"),
			card(1, "Use web01"),
			card(1, "Use web01"),
			start,
			tool("b"),
			card(2, "Click"),
			tool("c"),
			card(3, "Type"),
			card(2, "Type"),
			start,
			{ type: "text", text: "Done." },
		];
		expect(cards(settleSteps(parts))).toEqual([
			{ n: 1, label: "Use web01" },
			{ n: 2, label: "Type" },
		]);
		expect(settleSteps(parts).map((p) => p.type)).toEqual([
			"step-start",
			"tool-computer",
			"data-step",
			"step-start",
			"tool-computer",
			"tool-computer",
			"data-step",
			"step-start",
			"text",
		]);
	});

	it("leaves a stored message, and the other parts, as they are", () => {
		const stored = [tool("a"), card(1, "Use web01"), tool("b"), card(2, "x")];
		expect(settleSteps(stored)).toBe(stored);
		const noCards = [start, tool("a"), { type: "text", text: "hi" }];
		expect(settleSteps(noCards)).toEqual(noCards);
	});

	it("does not change the parts it is given", () => {
		const parts = [start, card(5, "Click"), card(1, "")];
		const copy = structuredClone(parts);
		settleSteps(parts);
		expect(parts).toEqual(copy);
	});
});
