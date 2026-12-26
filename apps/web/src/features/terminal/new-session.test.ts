// @vitest-environment jsdom
import type { QuickStart, TerminalSession, TerminalTarget } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import {
	blockedReason,
	isUnseen,
	LAST_TARGET_KEY,
	markSeen,
	NO_NETWORK_REASON,
	plusTarget,
	readLastTarget,
	readRecentTargets,
	rememberTarget,
	startAgainInput,
	startInput,
	visibleCommand,
} from "./new-session";

const host: TerminalTarget = { id: "host", kind: "host", label: "This host" };
const web: TerminalTarget = {
	id: "web-01",
	kind: "vm",
	label: "web-01",
	state: "available",
};
const stopped: TerminalTarget = { ...web, id: "db-01", state: "stopped" };
const away: TerminalTarget = {
	...web,
	id: "nas-01",
	state: "unreachable",
	away: "box-two",
};
const box: TerminalTarget = {
	id: "immich_server",
	kind: "container",
	label: "immich_server",
};
const targets = [host, web, stopped, away, box];
const full = {
	hostTerminal: "full",
	shells: "full",
} as Parameters<typeof blockedReason>[0]["levels"];

const session = (over: Partial<TerminalSession>): TerminalSession =>
	({
		id: "abcde12345",
		name: "Host shell",
		target: "host",
		cwd: "/root",
		state: "running",
		...over,
	}) as TerminalSession;

afterEach(() => localStorage.clear());

describe("the target of +", () => {
	test("is the target of the running session in front", () => {
		expect(plusTarget(session({ target: "web-01" }), "host")).toEqual({
			target: "web-01",
			from: "tab",
		});
	});

	test("is the last used one with no session in front, or an ended one", () => {
		expect(plusTarget(undefined, "web-01")).toEqual({
			target: "web-01",
			from: "last",
		});
		expect(
			plusTarget(session({ state: "ended", target: "db-01" }), "host"),
		).toEqual({ target: "host", from: "last" });
	});

	test("the last used target is the host until a session was started", () => {
		expect(readLastTarget()).toBe("host");
		rememberTarget("web-01");
		expect(readLastTarget()).toBe("web-01");
		localStorage.setItem(LAST_TARGET_KEY, "../nonsense");
		expect(readLastTarget()).toBe("host");
	});

	test("the places used before are kept newest first, each once, at most four", () => {
		expect(readRecentTargets()).toEqual([]);
		for (const id of ["host", "a", "b", "c", "a", "d"]) rememberTarget(id);
		expect(readRecentTargets()).toEqual(["d", "a", "c", "b"]);
		localStorage.setItem("neo-terminal-recent-targets", '["../x",3,"web-01"]');
		expect(readRecentTargets()).toEqual(["web-01"]);
		localStorage.setItem("neo-terminal-recent-targets", "{");
		expect(readRecentTargets()).toEqual([]);
	});

	test("a browser from before offers the last used place", () => {
		localStorage.setItem(LAST_TARGET_KEY, "web-01");
		expect(readRecentTargets()).toEqual(["web-01"]);
	});
});

describe("why a target cannot be used", () => {
	const why = (id: string, levels = full) =>
		blockedReason({ id, targets, levels });

	test("nothing for a usable one", () => {
		expect(why("host")).toBeUndefined();
		expect(why("web-01")).toBeUndefined();
		expect(why("immich_server")).toBeUndefined();
	});

	test("says stopped, away and gone", () => {
		expect(why("db-01")).toBe("Stopped. Start it to open a terminal.");
		expect(why("nas-01")).toBe("box-two is away. Sessions in it are kept.");
		expect(why("gone-container")).toBe("neod does not list it any more.");
		expect(
			blockedReason({
				id: "web-01",
				targets: [{ ...web, state: "unreachable" }],
				levels: full,
			}),
		).toBe("Not reachable over ssh right now.");
	});

	test("says when this network may only look", () => {
		expect(why("host", { ...full, hostTerminal: "view" })).toBe(
			NO_NETWORK_REASON,
		);
		expect(why("web-01", { ...full, hostTerminal: "view" })).toBeUndefined();
		expect(why("web-01", { ...full, shells: "hidden" })).toBe(
			NO_NETWORK_REASON,
		);
		// a dev container is judged as the server says
		expect(
			blockedReason({
				id: "dev",
				targets: [
					{ id: "dev", kind: "container", label: "dev", app: "shells" },
				],
				levels: { ...full, shells: "view" },
			}),
		).toBe(NO_NETWORK_REASON);
	});

	test("says what a saved server waits for", () => {
		expect(
			blockedReason({
				id: "srv-00000001",
				targets: [{ id: "srv-00000001", kind: "server", label: "s" }],
				levels: full,
				server: { blocked: true, line: "Not signed in" },
			}),
		).toBe("Not signed in");
	});
});

describe("what is sent", () => {
	test("an automatic name gives way to what runs there, the first free one", () => {
		expect(
			startInput(web, [session({ target: "web-01", name: "web-01" })], {}),
		).toEqual({ target: "web-01", name: "web-01 2", named: false });
		// an ended session's name is free again, and another target's does not count
		expect(
			startInput(
				web,
				[
					session({ target: "web-01", name: "web-01", state: "ended" }),
					session({ target: "host", name: "web-01" }),
				],
				{},
			),
		).toEqual({ target: "web-01", name: "web-01", named: false });
		expect(startInput(host, [], {}).name).toBe("This host");
	});

	test("a typed name stays, and a container takes no folder and no command", () => {
		expect(
			startInput(web, [], { name: "Logs", cwd: "/srv", command: "top" }),
		).toEqual({
			target: "web-01",
			name: "Logs",
			named: true,
			cwd: "/srv",
			command: "top",
		});
		expect(startInput(box, [], { cwd: "/srv", command: "top" })).toEqual({
			target: "immich_server",
			name: "immich_server",
			named: false,
		});
	});

	test("Start again takes the folder neod last saw and never a command", () => {
		const ended = session({
			target: "web-01",
			name: "build",
			named: true,
			cwd: "/srv/app",
			paneCommand: "make",
			state: "ended",
		});
		expect(startAgainInput(ended)).toEqual({
			target: "web-01",
			name: "build",
			named: true,
			cwd: "/srv/app",
		});
		expect(startAgainInput({ ...ended, cwd: "", named: false })).toEqual({
			target: "web-01",
			name: "build",
			named: false,
		});
	});
});

describe("a quick start changed somewhere else", () => {
	const quick: QuickStart = {
		id: "q1",
		name: "Logs",
		target: "host",
		command: "docker compose logs -f",
	};

	test("is unseen until looked at here, and again after a change of what runs", () => {
		expect(isUnseen(quick)).toBe(true);
		markSeen(quick);
		expect(isUnseen(quick)).toBe(false);
		expect(isUnseen({ ...quick, name: "Other name" })).toBe(false);
		expect(isUnseen({ ...quick, command: "rm -r x" })).toBe(true);
		expect(isUnseen({ ...quick, cwd: "/tmp" })).toBe(true);
		expect(isUnseen({ ...quick, target: "web-01" })).toBe(true);
	});

	test("one without a command runs nothing, so nothing is asked", () => {
		expect(isUnseen({ id: "q2", name: "Shell", target: "host" })).toBe(false);
	});

	test("the command is not kept in this browser's storage", () => {
		markSeen({ ...quick, command: "TOKEN=hunter2 deploy" });
		expect(JSON.stringify({ ...localStorage })).not.toContain("hunter2");
	});

	test("control and direction characters are shown, not obeyed", () => {
		expect(visibleCommand("a\nb")).toBe("a\nb");
		expect(visibleCommand("ls\r\u001b[2K\u202eexe.sh")).toBe(
			"ls\\u000d\\u001b[2K\\u202eexe.sh",
		);
	});
});
