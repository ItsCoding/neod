import { describe, expect, it } from "vitest";
import { approvalView, rowLabel, toolView } from "./tools";

const call = (name: string, input: unknown, patch = {}) =>
	toolView({
		type: `tool-${name}`,
		toolCallId: "c1",
		state: "input-available",
		input,
		...patch,
	}) as NonNullable<ReturnType<typeof toolView>>;

describe("the name of a tool on its row", () => {
	it.each([
		["stack_deploy", { name: "tracker" }, "Deploy", "tracker"],
		["stack_logs", { stack: "tracker" }, "Logs", "tracker"],
		["containers_list", {}, "Containers", ""],
		["machines_list", {}, "Machines", ""],
		["files_read", { path: "compose.yaml" }, "Read file", "compose.yaml"],
		["files_edit", { path: "compose.yaml" }, "Change file", "compose.yaml"],
		["machine_exec", { machine: "dev-debian-01" }, "Command", "dev-debian-01"],
		["files_grep", { query: "TOKEN" }, "Search in files", "TOKEN"],
		["web_search", { query: "nginx" }, "Search on the web", "nginx"],
		[
			"web_fetch",
			{ url: "https://example.com/a" },
			"Read page",
			"https://example.com/a",
		],
		["memory_delete", { id: 4 }, "Delete a fact", ""],
	])("%s reads as plain words", (name, input, verb, target) => {
		expect(rowLabel(call(name, input))).toEqual({ verb, target });
	});

	it("a tool the page does not know keeps the wording of its name or title", () => {
		expect(rowLabel(call("weather_report", { name: "home" }))).toEqual({
			verb: "Weather report",
			target: "home",
		});
		expect(
			rowLabel(call("weather_report", {}, { title: "Weather" })).verb,
		).toBe("Weather");
		// a name that is also a word every object has
		expect(rowLabel(call("constructor", {})).verb).toBe("Constructor");
	});

	it("leaves the question of an approval card as it was", () => {
		const view = call("stack_delete", { name: "tracker" });
		const card = approvalView(view, {
			approvalId: "c1",
			toolCallId: "c1",
			tool: "stack_delete",
			input: { name: "tracker" },
			summary: "",
			risk: "destructive",
			machine: null,
		} as unknown as Parameters<typeof approvalView>[1]);
		expect(card?.title).toBe("Stack delete tracker");
	});
});
