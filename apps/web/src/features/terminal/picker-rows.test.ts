import type { QuickStart, TerminalTarget } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { STOPPED_REASON } from "./new-session";
import { type PickerInput, pickerRows } from "./picker-rows";

const targets: TerminalTarget[] = [
	{ id: "host", kind: "host", label: "This host" },
	{ id: "web-01", kind: "vm", label: "web-01", state: "available" },
	{ id: "db-01", kind: "vm", label: "db-01", state: "stopped" },
	{
		id: "immich_server",
		kind: "container",
		label: "immich_server",
		stack: "immich",
		warning: "This container can reach the host",
	},
	{ id: "srv-00000001", kind: "server", label: "vps" },
];
const quick: QuickStart = {
	id: "q1",
	name: "Logs",
	target: "gone",
	command: "docker compose logs -f",
};
const rows = (over: Partial<PickerInput> = {}) =>
	pickerRows({
		view: "main",
		query: "",
		targets,
		quickStarts: [quick],
		plus: { target: "web-01", from: "tab" },
		blockedOf: (id) =>
			id === "db-01"
				? STOPPED_REASON
				: id === "gone"
					? "neod does not list it any more."
					: undefined,
		...over,
	});
const labels = (list: ReturnType<typeof rows>) => list.map((r) => r.label);

describe("the picker's rows", () => {
	test("what + takes first, then the others, containers as one row, quick starts and the two pages", () => {
		const list = rows();
		expect(labels(list)).toEqual([
			"web-01",
			"This host",
			"db-01",
			"vps",
			"Containers…",
			"Logs",
			"Start screen",
			"New session with options…",
		]);
		expect(list[0]).toMatchObject({ mark: "Same as this tab" });
		expect(list[1]).toMatchObject({ heading: "Other targets" });
	});

	test("with no terminal in front the first row is the last used one", () => {
		expect(rows({ plus: { target: "host", from: "last" } })[0]).toMatchObject({
			label: "This host",
			mark: "Last used",
		});
	});

	test("a stopped machine says why and leads to Machines; a lost quick start says so", () => {
		const list = rows();
		expect(list.find((r) => r.label === "db-01")).toMatchObject({
			reason: STOPPED_REASON,
			openMachine: true,
		});
		expect(list.find((r) => r.label === "Logs")).toMatchObject({
			reason: "Machine not available",
		});
	});

	test("the containers are a list of their own, with the warning", () => {
		const list = rows({ view: "containers" });
		expect(labels(list)).toEqual(["Back", "immich_server"]);
		expect(list[1]).toMatchObject({
			warning: "This container can reach the host",
			sub: "Stack immich",
		});
	});

	test("a search looks through everything, containers too", () => {
		expect(labels(rows({ query: "immich" }))).toEqual(["immich_server"]);
		expect(labels(rows({ query: "compose" }))).toEqual(["Logs"]);
		expect(labels(rows({ query: "zzz" }))).toEqual([]);
	});
});
