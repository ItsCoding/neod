// Run with `claude plugin test` from this plugin's directory: Claude Code's own test kit, no session, no sign-in, no network.
// (Excluded from the repo's vitest and tsc: it imports `claude-code/testing`, which only that command provides.)
import { expect, mock, test } from "claude-code/testing";

const TOKEN = "t".repeat(32);
const CONFIG = JSON.stringify({
	v: 1,
	socket: "/run/neo/bridge.sock",
	token: TOKEN,
	commands: ["forecast"],
});

interface Fake {
	status: string;
	draft: string;
	polls: unknown[];
	inbox: unknown[][];
	submitted: unknown[];
	ran: unknown[];
}

// biome-ignore lint/suspicious/noExplicitAny: the kit types `on` itself; this helper only forwards it
function setup(on: any, fake: Fake) {
	const clock = mock.clock(on);
	on("env.get", (_$: unknown, e: { name: string }) => ({
		value: e.name === "NEO_BRIDGE_CONFIG" ? "/cfg/bridge.json" : "/home/x",
	}));
	on("fs.read", () => ({ value: CONFIG }));
	on("command.register", () => ({ value: undefined }));
	on("command.list", () => ({ value: [] }));
	on("session.id", () => ({ value: "11111111-1111-4111-8111-111111111111" }));
	on("session.info", () => ({
		value: { transcriptPath: "", state: { status: fake.status } },
	}));
	on("prompt.read", () => ({
		value: { text: fake.draft, cursor: fake.draft.length },
	}));
	on(
		"http.fetch",
		(
			_$: unknown,
			e: {
				url: string;
				init: {
					body: string;
					headers: Record<string, string>;
					socketPath?: string;
				};
			},
		) => {
			fake.polls.push({
				url: e.url,
				auth: e.init.headers.authorization,
				socketPath: e.init.socketPath,
				body: JSON.parse(e.init.body),
			});
			return {
				value: {
					status: 200,
					ok: true,
					headers: {},
					text: JSON.stringify({ v: 1, messages: fake.inbox.shift() ?? [] }),
				},
			};
		},
	);
	on(
		"prompt.submit",
		(
			_$: unknown,
			e: { text: string; origin?: { kind: string; asUser?: boolean } },
		) => {
			fake.submitted.push({ text: e.text, asUser: e.origin?.asUser });
			return { text: e.text };
		},
	);
	return clock;
}
const fresh = (): Fake => ({
	status: "idle",
	draft: "",
	polls: [],
	inbox: [],
	submitted: [],
	ran: [],
});

test("session.start reads the config, registers /neo-status, polls over the unix socket with the token", async ($, on) => {
	const fake = fresh();
	const clock = setup(on, fake);
	on("session.start", () => ({ cwd: "/work" }));
	await $.session.start({
		surface: "terminal",
		isInteractive: true,
		cwd: "/work",
	});
	await clock.advance(1600);
	expect(fake.polls.length).toBe(1);
	const poll = fake.polls[0] as {
		url: string;
		auth: string;
		socketPath: string;
		body: { state: string; v: number };
	};
	expect(poll.socketPath).toBe("/run/neo/bridge.sock");
	expect(poll.auth).toBe(`Bearer ${TOKEN}`);
	expect(poll.body).toMatchObject({ v: 1, state: "idle" });
	const answer = await $.command.run({
		command: "neo-status",
		args: "",
		origin: { kind: "composer" },
		presentation: { isFullscreen: false, columns: 80 },
	});
	expect(answer.text).toContain("connected");
});

test("an idle session gets the prompt as the user's own words", async ($, on) => {
	const fake = fresh();
	fake.inbox.push([{ id: "m1", kind: "prompt", text: "run the tests" }]);
	const clock = setup(on, fake);
	on("session.start", () => ({ cwd: "/work" }));
	await $.session.start({
		surface: "terminal",
		isInteractive: true,
		cwd: "/work",
	});
	await clock.advance(1600);
	expect(fake.submitted).toEqual([{ text: "run the tests", asUser: true }]);
	await clock.advance(1600);
	const second = fake.polls[1] as {
		body: { acks: { id: string; outcome: string }[] };
	};
	expect(second.body.acks).toEqual([{ id: "m1", outcome: "submitted" }]);
});

test("a busy session or a draft in the prompt box holds the message", async ($, on) => {
	const fake = fresh();
	fake.status = "busy";
	fake.inbox.push([{ id: "m1", kind: "prompt", text: "hello" }]);
	const clock = setup(on, fake);
	on("session.start", () => ({ cwd: "/work" }));
	await $.session.start({
		surface: "terminal",
		isInteractive: true,
		cwd: "/work",
	});
	await clock.advance(1600);
	expect(fake.submitted).toEqual([]);
	fake.status = "idle";
	fake.draft = "half a sentence";
	fake.inbox.push([{ id: "m1", kind: "prompt", text: "hello" }]);
	await clock.advance(1600);
	expect(fake.submitted).toEqual([]);
	fake.draft = "";
	fake.inbox.push([{ id: "m1", kind: "prompt", text: "hello" }]);
	await clock.advance(1600);
	expect(fake.submitted).toEqual([{ text: "hello", asUser: true }]);
});

test("a command that is not on the local allowlist is refused and never run (login, reload-plugins and anything unlisted)", async ($, on) => {
	const fake = fresh();
	fake.inbox.push([
		{ id: "c1", kind: "command", command: "login", args: "" },
		{ id: "c2", kind: "command", command: "reload-plugins", args: "" },
	]);
	const clock = setup(on, fake);
	on("session.start", () => ({ cwd: "/work" }));
	await $.session.start({
		surface: "terminal",
		isInteractive: true,
		cwd: "/work",
	});
	await clock.advance(1600);
	await clock.advance(1600);
	const second = fake.polls[1] as {
		body: { acks: { id: string; outcome: string }[] };
	};
	expect(second.body.acks.map((a) => a.outcome)).toEqual([
		"refused:command",
		"refused:command",
	]);
});
