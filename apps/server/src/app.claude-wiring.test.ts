import { createHost } from "@neo/host";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createApp } from "./app.js";
import { createAuth } from "./auth/sessions.js";
import { createClaudeBridge } from "./claude-view/bridge/services.js";
import type { EventHub } from "./claude-view/events.js";
import { ClaudeViewService } from "./claude-view/service.js";
import { TmuxSender } from "./claude-view/tmux-sender.js";
import { runMigrations } from "./db/migrate.js";
import { openDb } from "./db/open.js";

// What createApp wires for the chat view's senders: a message that waits keeps its machine's link open, and the tmux route is
// handed to the chat view service and to the sender once all three exist.

const T0 = 1_800_000_000_000;
const SESSION = "11111111-1111-4111-8111-111111111111";

let db: ReturnType<typeof openDb>;
let app: FastifyInstance | undefined;

beforeEach(() => {
	db = openDb(":memory:");
	runMigrations(db);
});
afterEach(async () => {
	const running = app;
	app = undefined;
	await running?.close();
	db.$client.close();
});

const fakeHub = () => {
	const released: string[] = [];
	const acquire = vi.fn((target: string) => {
		let done = false;
		return () => {
			if (!done) released.push(target);
			done = true;
		};
	});
	const hub = {
		acquire,
		stop: () => {},
		subscribe: () => () => {},
		transport: () => "off",
		pluginTrusted: () => null,
		hookState: () => undefined,
		seen: () => new Set(),
	} as unknown as EventHub;
	return { hub, acquire, released };
};

async function start(services: Record<string, unknown>) {
	const host = createHost({ NEO_HOST: "mock" });
	app = await createApp({
		db,
		auth: createAuth(db, { now: () => T0 }),
		host,
		clock: () => T0,
		config: {
			port: 8080,
			origins: ["https://neo.test"],
			features: ["home", "terminal"] as never,
			version: "9.9.9",
			cookieSecure: "false",
		},
		services,
	} as never);
	await app.ready();
	return host;
}

const message = (clientId: string) => ({
	kind: "prompt" as const,
	text: "hi",
	clientId,
	owner: "login1",
	audit: {},
});

describe("the chat view's senders in the app", () => {
	test("a message that waits keeps its machine's link open until it is settled, and the app's close lets it go", async () => {
		const { hub, acquire, released } = fakeHub();
		const bridge = createClaudeBridge({
			db,
			now: () => T0,
			run: async () => ({ code: 0, stdout: "", stderr: "" }),
		});
		await start({ claudeBridge: bridge, claudeEvents: hub });
		expect(acquire).not.toHaveBeenCalled();
		const key = { target: "host", claudeSession: SESSION };
		const queued = bridge.inbox.enqueue(key, message("c1"));
		expect(acquire).toHaveBeenCalledTimes(1);
		expect(acquire).toHaveBeenCalledWith("host", undefined);
		// a second message of the same machine holds the same link
		const second = bridge.inbox.enqueue(key, message("c2"));
		expect(acquire).toHaveBeenCalledTimes(1);
		bridge.inbox.cancel(key, queued.id);
		expect(released).toEqual([]);
		bridge.inbox.cancel(key, second.id);
		expect(released).toEqual(["host"]);
		// a new message takes the link again, and closing the app lets it go
		bridge.inbox.enqueue(key, message("c3"));
		expect(acquire).toHaveBeenCalledTimes(2);
		const running = app;
		app = undefined;
		await running?.close();
		expect(released).toEqual(["host", "host"]);
	});

	test("the tmux route is handed to the chat view and to the sender", async () => {
		const { hub } = fakeHub();
		const bridge = createClaudeBridge({
			db,
			now: () => T0,
			run: async () => ({ code: 0, stdout: "", stderr: "" }),
		});
		const host = createHost({ NEO_HOST: "mock" });
		const claudeView = new ClaudeViewService({ driver: () => host.terminal });
		const enable = vi.spyOn(claudeView, "enableTmuxRoute");
		const setTmux = vi.spyOn(bridge.sender, "setTmux");
		const tmux = new TmuxSender({
			inbox: bridge.inbox,
			service: claudeView,
			driver: () => host.terminal,
		});
		await start({
			claudeBridge: bridge,
			claudeEvents: hub,
			claudeView,
			claudeTmux: tmux,
		});
		expect(enable).toHaveBeenCalledTimes(1);
		expect(setTmux).toHaveBeenCalledWith(tmux);
	});

	test("without a supplied tmux route the app makes its own and wires it", async () => {
		const { hub } = fakeHub();
		const bridge = createClaudeBridge({
			db,
			now: () => T0,
			run: async () => ({ code: 0, stdout: "", stderr: "" }),
		});
		const setTmux = vi.spyOn(bridge.sender, "setTmux");
		await start({ claudeBridge: bridge, claudeEvents: hub });
		expect(setTmux).toHaveBeenCalledTimes(1);
		expect(setTmux.mock.calls[0]?.[0]).toBeInstanceOf(TmuxSender);
	});
});
