import { describe, expect, test } from "vitest";
import {
	ClientFrame,
	CreateSessionInput,
	DEFAULT_TERMINAL_SETTINGS,
	DetachSessionInput,
	HistoryInput,
	RenameSessionInput,
	ServerFrame,
	SessionId,
	TERMINAL_CLOSE,
	TerminalConnectQuery,
	TerminalSession,
	TerminalSettings,
	TerminalSettingsPatch,
	tmuxName,
} from "./terminal.js";

const device = {
	id: "6f1c1d3e-8f0b-4f6e-9c1a-2b7d6a4e5f10",
	label: "Desktop · Chrome",
	kind: "desktop",
};
const attachment = { device, attachedAt: 1, lastSeenAt: 2 };
const session = {
	id: "abcde12345",
	name: "build",
	target: "host",
	user: "user",
	cwd: "/home/user",
	createdAt: 1,
	lastActivityAt: 2,
	paneCommand: null,
	scrollbackLines: 5000,
	state: "running",
	controller: attachment,
	mirrors: [],
};

const hostile = [
	["newline", "a\nb"],
	["carriage return", "a\rb"],
	["escape", "a\u001bb"],
	["NUL", "a\0b"],
	["DEL", "a\u007fb"],
	["C1", "a\u0085b"],
	["line separator", "a b"],
] as const;

describe("session ids", () => {
	test("accepts 10 chars of [a-z0-9] and names the tmux session neo-<id>", () => {
		expect(SessionId.safeParse("abcde12345").success).toBe(true);
		expect(tmuxName("abcde12345")).toBe("neo-abcde12345");
	});

	test.each([
		"",
		"abcde1234",
		"abcde123456",
		"ABCDE12345",
		"abcde-2345",
		"abcde 2345",
		"../../etc/",
		"abcde1234\n",
	])("rejects %j", (value) => {
		expect(SessionId.safeParse(value).success).toBe(false);
	});
});

describe("TerminalSession", () => {
	test("accepts a canonical session", () => {
		expect(TerminalSession.safeParse(session).success).toBe(true);
	});

	test("rejects an unknown state and a bad id", () => {
		expect(
			TerminalSession.safeParse({ ...session, state: "paused" }).success,
		).toBe(false);
		expect(TerminalSession.safeParse({ ...session, id: "x" }).success).toBe(
			false,
		);
	});
});

describe("TerminalSettings", () => {
	test("the defaults are valid and as specified", () => {
		expect(TerminalSettings.safeParse(DEFAULT_TERMINAL_SETTINGS).success).toBe(
			true,
		);
		expect(DEFAULT_TERMINAL_SETTINGS.scrollbackLines).toBe(5000);
	});

	test.each([
		["scrollbackLines", 499],
		["scrollbackLines", 50_001],
		["fontSize", 10],
		["fontSize", 21],
		["scheme", "pink"],
		["autoDetachMin", 0],
	])("a patch with %s = %j is rejected", (key, value) => {
		expect(TerminalSettingsPatch.safeParse({ [key]: value }).success).toBe(
			false,
		);
	});

	test("the range edges and a partial patch are accepted", () => {
		expect(
			TerminalSettingsPatch.safeParse({
				scrollbackLines: 500,
				fontSize: 20,
			}).success,
		).toBe(true);
		expect(TerminalSettingsPatch.safeParse({}).success).toBe(true);
		expect(
			TerminalSettingsPatch.safeParse({ scrollbackLines: 50_000 }).success,
		).toBe(true);
	});
});

describe("CreateSessionInput", () => {
	test("accepts a canonical input and a minimal one", () => {
		expect(
			CreateSessionInput.safeParse({
				name: "build server",
				target: "host",
				cwd: "/home/user/src",
				command: "htop",
			}).success,
		).toBe(true);
		expect(CreateSessionInput.safeParse({ target: "host" }).success).toBe(true);
	});

	test.each(hostile)("rejects %s in name and cwd", (_label, value) => {
		expect(
			CreateSessionInput.safeParse({ target: "host", name: value }).success,
		).toBe(false);
		expect(
			CreateSessionInput.safeParse({ target: "host", cwd: `/tmp/${value}` })
				.success,
		).toBe(false);
	});

	test.each(["tmp", "./tmp", "../etc", "~", ""])(
		"rejects the relative cwd %j",
		(cwd) => {
			expect(
				CreateSessionInput.safeParse({ target: "host", cwd }).success,
			).toBe(false);
		},
	);

	test("command: 500 chars pass, 501 and NUL fail", () => {
		const ok = (command: string) =>
			CreateSessionInput.safeParse({ target: "host", command }).success;
		expect(ok("x".repeat(500))).toBe(true);
		expect(ok("x".repeat(501))).toBe(false);
		expect(ok("ls\0")).toBe(false);
	});

	test("name: 60 chars pass, 61 and empty fail", () => {
		const ok = (name: string) =>
			CreateSessionInput.safeParse({ target: "host", name }).success;
		expect(ok("n".repeat(60))).toBe(true);
		expect(ok("n".repeat(61))).toBe(false);
		expect(ok("")).toBe(false);
	});

	test.each(["../host", "Host", "a b", "a;b", "$(id)", ""])(
		"rejects the target %j",
		(target) => {
			expect(CreateSessionInput.safeParse({ target }).success).toBe(false);
		},
	);
});

describe("session procedure inputs", () => {
	test("rename needs a valid id and a clean name", () => {
		expect(
			RenameSessionInput.safeParse({ id: "abcde12345", name: "new" }).success,
		).toBe(true);
		expect(
			RenameSessionInput.safeParse({ id: "abcde12345", name: "a\nb" }).success,
		).toBe(false);
		expect(
			RenameSessionInput.safeParse({ id: "nope", name: "new" }).success,
		).toBe(false);
	});

	test("detach needs a uuid device", () => {
		expect(
			DetachSessionInput.safeParse({ id: "abcde12345", deviceId: device.id })
				.success,
		).toBe(true);
		expect(
			DetachSessionInput.safeParse({ id: "abcde12345", deviceId: "x" }).success,
		).toBe(false);
	});

	test("history lines: 1 to 50000", () => {
		const ok = (lines: number) =>
			HistoryInput.safeParse({ id: "abcde12345", lines }).success;
		expect(ok(1)).toBe(true);
		expect(ok(50_000)).toBe(true);
		expect(ok(0)).toBe(false);
		expect(ok(50_001)).toBe(false);
		expect(ok(1.5)).toBe(false);
	});
});

describe("frames", () => {
	test.each([
		{ t: "resize", cols: 80, rows: 24 },
		{ t: "ping" },
		{ t: "takeover" },
		{ t: "mirror" },
		{ t: "detach" },
	])("client frame %j is accepted", (frame) => {
		expect(ClientFrame.safeParse(frame).success).toBe(true);
	});

	test.each([
		{ t: "bogus" },
		{},
		{ t: "resize", cols: 0, rows: 24 },
		{ t: "resize", cols: 80 },
		{ t: "resize", cols: "80", rows: 24 },
	])("client frame %j is rejected", (frame) => {
		expect(ClientFrame.safeParse(frame).success).toBe(false);
	});

	test.each([
		{
			t: "hello",
			sessionId: "abcde12345",
			role: "controller",
			session,
			replay: { gapMs: null },
		},
		{ t: "role", role: "mirror", session },
		{ t: "moved", to: device },
		{ t: "pong" },
		{ t: "exit", code: null },
		{ t: "error", code: "x", message: "y" },
	])("server frame %j is accepted", (frame) => {
		expect(ServerFrame.safeParse(frame).success).toBe(true);
	});

	test.each([
		{ t: "bogus" },
		{ t: "hello", sessionId: "abcde12345", role: "owner", session },
		{ t: "moved" },
		{ t: "exit", code: "0" },
	])("server frame %j is rejected", (frame) => {
		expect(ServerFrame.safeParse(frame).success).toBe(false);
	});

	test("the upgrade query is parsed from strings", () => {
		const query = {
			device: device.id,
			label: "Phone · Safari",
			kind: "phone",
			mode: "mirror",
			cols: "80",
			rows: "24",
		};
		expect(TerminalConnectQuery.parse(query)).toMatchObject({
			cols: 80,
			rows: 24,
		});
		expect(
			TerminalConnectQuery.safeParse({ ...query, mode: "root" }).success,
		).toBe(false);
		expect(
			TerminalConnectQuery.safeParse({ ...query, cols: "0" }).success,
		).toBe(false);
		expect(
			TerminalConnectQuery.safeParse({ ...query, label: "a\nb" }).success,
		).toBe(false);
	});

	test("close codes", () => {
		expect(Object.values(TERMINAL_CLOSE).sort()).toEqual([
			4401, 4403, 4404, 4408, 4409, 4410, 4429,
		]);
	});
});
