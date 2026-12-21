import type { TerminalTarget } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { appOfSession } from "./gate";

const targets: TerminalTarget[] = [
	{ id: "host", label: "This host", kind: "host" },
	{ id: "win11", label: "win11", kind: "vm", state: "available" },
	{ id: "aaaaaaaaaaaa", label: "jellyfin", kind: "container" },
	{
		id: "bbbbbbbbbbbb",
		label: "hello-dev-dev-1",
		kind: "container",
		app: "shells",
	},
	{
		id: "cccccccccccc",
		label: "proxy",
		kind: "container",
		app: "hostTerminal",
		warning: "This container can reach the host (it runs privileged)",
	},
];

describe("appOfSession", () => {
	test("the host is the host's terminal, a machine is shells", () => {
		expect(appOfSession(undefined, targets)).toBe("hostTerminal");
		expect(appOfSession("host", targets)).toBe("hostTerminal");
		expect(appOfSession("win11", targets)).toBe("shells");
	});

	test("a container is the host's terminal, except an app's proven dev container", () => {
		expect(appOfSession("aaaaaaaaaaaa", targets)).toBe("hostTerminal");
		expect(appOfSession("cccccccccccc", targets)).toBe("hostTerminal");
		expect(appOfSession("bbbbbbbbbbbb", targets)).toBe("shells");
	});

	test("a box is the host terminal's: its login user has sudo like the host's", () => {
		const withBox: TerminalTarget[] = [
			...targets,
			{
				id: "box-0a1b2c3d",
				label: "box-2",
				kind: "box",
				state: "available",
			},
		];
		expect(appOfSession("box-0a1b2c3d", withBox)).toBe("hostTerminal");
	});

	test("a target the list does not know is taken for a machine's; the server decides again", () => {
		expect(appOfSession("dddddddddddd", targets)).toBe("shells");
		expect(appOfSession("dddddddddddd")).toBe("shells");
	});
});
