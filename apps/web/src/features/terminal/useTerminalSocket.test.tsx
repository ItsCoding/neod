import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { allowedMore, watchReturn } from "@/lib/allowed-more";
import { meQueryKey } from "@/lib/session";
import { type WindowApi, WindowContext } from "@/lib/window";
import { mockViewport } from "@/test/media";
import { clipboardStore } from "./clipboard";
import { DEVICE, FakeWebSocket, hello, PHONE } from "./test-socket";
import { type SocketIo, useTerminalSocket } from "./useTerminalSocket";

const io = () => {
	const chunks: string[] = [];
	const resets = vi.fn();
	const value: SocketIo = {
		onData: (bytes) => chunks.push(new TextDecoder().decode(bytes)),
		onReset: () => {
			chunks.length = 0;
			resets();
		},
		getSize: () => ({ cols: 100, rows: 30 }),
	};
	return { value, chunks, resets };
};

let queryClient: QueryClient;
const wrapper = ({ children }: { children: ReactNode }) => (
	<QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
);

function setup(mode: "controller" | "mirror" = "controller") {
	const terminal = io();
	const hook = renderHook(
		() => useTerminalSocket("abcde12345", mode, terminal.value),
		{ wrapper },
	);
	const socket = () => FakeWebSocket.last;
	return { ...hook, terminal, socket };
}

/** Opens the socket and answers with `hello`. */
function connect(
	socket: FakeWebSocket,
	role: "controller" | "mirror" = "controller",
) {
	act(() => {
		socket.open();
		socket.serverSend(hello(role));
	});
}

beforeEach(() => {
	vi.useFakeTimers();
	FakeWebSocket.reset();
	vi.stubGlobal("WebSocket", FakeWebSocket);
	mockViewport(true);
	localStorage.setItem("neo-device-id", DEVICE.id);
	queryClient = new QueryClient();
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe("connecting", () => {
	it("opens /ws/terminal/<id> on the same origin with the device, mode and size", () => {
		const { socket, result } = setup();
		const url = new URL(socket().url);
		expect(url.protocol).toBe("ws:");
		expect(url.host).toBe(location.host);
		expect(url.pathname).toBe("/ws/terminal/abcde12345");
		const query = Object.fromEntries(url.searchParams);
		expect(query).toMatchObject({
			device: DEVICE.id,
			kind: "desktop",
			mode: "controller",
			cols: "100",
			rows: "30",
		});
		expect(query.label).toMatch(/^Desktop · /);
		expect(socket().binaryType).toBe("arraybuffer");
		expect(result.current.state).toBe("connecting");
	});

	it("asks for mirror mode when told to", () => {
		const { socket } = setup("mirror");
		expect(socket().query.get("mode")).toBe("mirror");
	});

	it("is live after hello, carries the role and session, and resets the screen", () => {
		const { socket, result, terminal } = setup();
		connect(socket());
		expect(result.current.state).toBe("live");
		expect(result.current.role).toBe("controller");
		expect(result.current.session?.name).toBe("build");
		expect(terminal.resets).toHaveBeenCalledTimes(1);
	});

	it("keeps the replay gap of the hello", () => {
		const { socket, result } = setup();
		act(() => {
			socket().open();
			socket().serverSend(hello("controller", { replay: { gapMs: 192_000 } }));
		});
		expect(result.current.gapMs).toBe(192_000);
	});
});

describe("waiting for another sign-in", () => {
	it("does not count the wait as a session that does not answer", () => {
		const { socket, result } = setup();
		act(() => {
			socket().open();
			socket().serverSend({ t: "waiting", on: true });
		});
		act(() => vi.advanceTimersByTime(60_000));
		expect(result.current.state).toBe("connecting");
		expect(result.current.waiting).toBe(true);
		expect(FakeWebSocket.instances).toHaveLength(1);
		// after the wait the sign-in has the usual 15 seconds
		act(() => socket().serverSend({ t: "waiting", on: false }));
		expect(result.current.waiting).toBe(false);
		act(() => vi.advanceTimersByTime(14_000));
		expect(result.current.state).toBe("connecting");
		act(() => vi.advanceTimersByTime(1_500));
		expect(result.current.state).toBe("unreachable");
	});

	it("has a limit of its own, says what it knows and offers another try", () => {
		const { socket, result } = setup();
		act(() => {
			socket().open();
			socket().serverSend({ t: "waiting", on: true });
		});
		// a connection that died meanwhile says nothing: no pings are sent before the hello
		act(() => vi.advanceTimersByTime(119_000));
		expect(result.current.state).toBe("connecting");
		act(() => vi.advanceTimersByTime(1_500));
		expect(result.current.state).toBe("unreachable");
		expect(result.current.reason).toBe(
			"This tab waited 2 minutes for another sign-in to this server and heard nothing more. The session may still be running.",
		);
		expect(socket().closedWith).toBe(1000);
		act(() => result.current.retry());
		expect(result.current.state).toBe("connecting");
		expect(result.current.waiting).toBe(false);
		expect(FakeWebSocket.instances).toHaveLength(2);
	});

	it("is over with the hello", () => {
		const { socket, result } = setup();
		act(() => {
			socket().open();
			socket().serverSend({ t: "waiting", on: true });
		});
		act(() => socket().serverSend(hello("controller")));
		expect(result.current.state).toBe("live");
		expect(result.current.waiting).toBe(false);
	});

	it("is over when the tab gives up, and when the socket closes", () => {
		const { socket, result } = setup();
		const waitOnce = () =>
			act(() => {
				socket().open();
				socket().serverSend({ t: "waiting", on: true });
			});
		waitOnce();
		act(() => vi.advanceTimersByTime(121_000));
		expect(result.current.state).toBe("unreachable");
		expect(result.current.waiting).toBe(false);
		act(() => result.current.retry());
		waitOnce();
		act(() => socket().serverClose(1006));
		expect(result.current.state).toBe("reconnecting");
		expect(result.current.waiting).toBe(false);
	});
});

describe("input and output", () => {
	it("sends keystrokes as binary frames", () => {
		const { socket, result } = setup();
		connect(socket());
		act(() => result.current.send("ls\r"));
		act(() => result.current.send(new Uint8Array([3])));
		expect(socket().stdin).toEqual(["ls\r", "\u0003"]);
		expect(socket().frames).toEqual([{ t: "ping" }]);
	});

	it("drops input before hello", () => {
		const { socket, result } = setup();
		act(() => socket().open());
		act(() => result.current.send("x"));
		expect(socket().stdin).toEqual([]);
	});

	it("hands binary frames to the terminal", () => {
		const { socket, terminal } = setup();
		connect(socket());
		act(() => socket().serverBytes("héllo"));
		expect(terminal.chunks).toEqual(["héllo"]);
	});

	it("a mirror sends no stdin and no resize", () => {
		const { socket, result } = setup("mirror");
		connect(socket(), "mirror");
		act(() => {
			result.current.send("rm -rf /\r");
			result.current.resize(120, 40);
		});
		expect(socket().stdin).toEqual([]);
		expect(socket().frames.map((f) => f.t)).toEqual(["ping"]);
	});

	it("sends a resize control frame from the controller", () => {
		const { socket, result } = setup();
		connect(socket());
		act(() => result.current.resize(120, 40));
		expect(socket().frames).toContainEqual({
			t: "resize",
			cols: 120,
			rows: 40,
		});
	});

	it("uses the latest size for the next connection", () => {
		const { socket, result } = setup();
		connect(socket());
		act(() => result.current.resize(120, 40));
		act(() => socket().serverClose(1006));
		act(() => vi.advanceTimersByTime(1000));
		expect(socket().query.get("cols")).toBe("120");
		expect(socket().query.get("rows")).toBe("40");
	});
});

describe("roles", () => {
	it("takeover, step down and detach are control frames", () => {
		const { socket, result } = setup("mirror");
		connect(socket(), "mirror");
		act(() => result.current.takeover());
		act(() => socket().serverSend({ ...hello("controller"), t: "role" }));
		expect(result.current.role).toBe("controller");
		act(() => result.current.stepDown());
		act(() => result.current.detach());
		expect(socket().frames.map((f) => f.t)).toEqual([
			"ping",
			"takeover",
			"mirror",
			"detach",
		]);
		expect(result.current.state).toBe("detached");
		expect(socket().closedWith).toBe(1000);
	});

	it("does not reconnect after detach", () => {
		const { socket, result } = setup();
		connect(socket());
		act(() => result.current.detach());
		act(() => vi.advanceTimersByTime(60_000));
		expect(FakeWebSocket.instances).toHaveLength(1);
	});

	it("remembers who moved the session and forgets it when control returns", () => {
		const { socket, result } = setup();
		connect(socket());
		act(() => {
			socket().serverSend({ t: "moved", to: PHONE });
			socket().serverSend({ ...hello("mirror"), t: "role" });
		});
		expect(result.current.moved).toEqual(PHONE);
		expect(result.current.role).toBe("mirror");
		act(() => socket().serverSend({ ...hello("controller"), t: "role" }));
		expect(result.current.moved).toBeNull();
	});

	it("reconnects with the role it has now", () => {
		const { socket, result } = setup();
		connect(socket());
		act(() => socket().serverSend({ ...hello("mirror"), t: "role" }));
		act(() => socket().serverClose(1006));
		act(() => vi.advanceTimersByTime(1000));
		expect(socket().query.get("mode")).toBe("mirror");
		expect(result.current.state).toBe("connecting");
	});
});

describe("reconnect", () => {
	it("backs off 1, 2, 5, 10 s and then stays at 10 s", () => {
		const { socket, result } = setup();
		connect(socket());
		const delays: number[] = [];
		for (let attempt = 0; attempt < 6; attempt++) {
			act(() => socket().serverClose(1006));
			expect(result.current.state).toBe("reconnecting");
			const before = FakeWebSocket.instances.length;
			let waited = 0;
			while (FakeWebSocket.instances.length === before) {
				act(() => vi.advanceTimersByTime(500));
				waited += 500;
			}
			delays.push(waited);
		}
		expect(delays).toEqual([1000, 2000, 5000, 10_000, 10_000, 10_000]);
	});

	it("resets the backoff once a hello arrives", () => {
		const { socket } = setup();
		connect(socket());
		act(() => socket().serverClose(1006));
		act(() => vi.advanceTimersByTime(1000));
		act(() => socket().serverClose(1006));
		act(() => vi.advanceTimersByTime(2000));
		connect(socket());
		act(() => socket().serverClose(1006));
		const before = FakeWebSocket.instances.length;
		act(() => vi.advanceTimersByTime(1000));
		expect(FakeWebSocket.instances).toHaveLength(before + 1);
	});

	it("resets the terminal on every hello, so output is never replayed twice", () => {
		const { socket, terminal, result } = setup();
		connect(socket());
		act(() => socket().serverBytes("$ top\r\n"));
		expect(terminal.chunks).toEqual(["$ top\r\n"]);
		act(() => socket().serverClose(1006));
		expect(result.current.state).toBe("reconnecting");
		act(() => vi.advanceTimersByTime(1000));
		connect(socket());
		expect(terminal.resets).toHaveBeenCalledTimes(2);
		expect(terminal.chunks).toEqual([]);
		act(() => socket().serverBytes("$ top\r\n"));
		expect(terminal.chunks).toEqual(["$ top\r\n"]);
		expect(result.current.state).toBe("live");
	});

	it("retry() reconnects at once", () => {
		const { socket, result } = setup();
		connect(socket());
		act(() => socket().serverClose(1006));
		act(() => result.current.retry());
		expect(FakeWebSocket.instances).toHaveLength(2);
		expect(result.current.state).toBe("connecting");
	});

	it("stops everything when the component unmounts", () => {
		const { socket, unmount } = setup();
		connect(socket());
		const first = socket();
		unmount();
		expect(first.closedWith).toBe(1000);
		act(() => vi.advanceTimersByTime(60_000));
		expect(FakeWebSocket.instances).toHaveLength(1);
		expect(first.frames).toEqual([{ t: "ping" }]);
	});
});

describe("close codes", () => {
	it("4401: expired, re-checks auth.me and does not reconnect", () => {
		const invalidate = vi.spyOn(queryClient, "invalidateQueries");
		const { socket, result } = setup();
		connect(socket());
		act(() => socket().serverClose(4401));
		expect(result.current.state).toBe("expired");
		expect(invalidate).toHaveBeenCalledWith({ queryKey: meQueryKey });
		act(() => vi.advanceTimersByTime(60_000));
		expect(FakeWebSocket.instances).toHaveLength(1);
	});

	it("4403: forbidden with the reason of the error frame", () => {
		const { socket, result } = setup();
		act(() => {
			socket().open();
			socket().serverSend({
				t: "error",
				code: "insecure_transport",
				message: "Use HTTPS or Tailscale to open a terminal.",
			});
			socket().serverClose(4403);
		});
		expect(result.current.state).toBe("forbidden");
		expect(result.current.reason).toBe(
			"Use HTTPS or Tailscale to open a terminal.",
		);
		act(() => vi.advanceTimersByTime(60_000));
		expect(FakeWebSocket.instances).toHaveLength(1);
	});

	it("4403 by the access policy: attaches again once this network may do more", () => {
		const { socket, result } = setup();
		connect(socket());
		act(() => socket().serverClose(4403));
		expect(result.current.state).toBe("forbidden");
		act(() => allowedMore());
		expect(FakeWebSocket.instances).toHaveLength(2);
		connect(socket());
		expect(result.current.state).toBe("live");
	});

	it("a terminal the access policy refused asks again when the tab is looked at again", () => {
		const stop = watchReturn();
		const { socket, result } = setup();
		connect(socket());
		act(() => socket().serverClose(4403));
		expect(result.current.state).toBe("forbidden");
		act(() => {
			document.dispatchEvent(new Event("visibilitychange"));
		});
		expect(FakeWebSocket.instances).toHaveLength(2);
		stop();
	});

	it("4410 ends the session and 4404 says it does not exist", () => {
		const ended = setup();
		connect(ended.socket());
		act(() => ended.socket().serverClose(4410));
		expect(ended.result.current.state).toBe("ended");

		const missing = setup();
		act(() => missing.socket().serverClose(4404));
		expect(missing.result.current.state).toBe("missing");
		act(() => vi.advanceTimersByTime(60_000));
		expect(FakeWebSocket.instances).toHaveLength(2);
	});

	it("4429: too many attachments is final", () => {
		const { socket, result } = setup();
		act(() => socket().serverClose(4429));
		expect(result.current.state).toBe("forbidden");
		expect(result.current.reason).toMatch(/too many/i);
	});

	it("an exit frame is not final: it records the code and the close code decides", () => {
		const { socket, result } = setup();
		connect(socket());
		act(() => {
			socket().serverSend({ t: "exit", code: 130 });
			socket().serverClose(4410);
		});
		expect(result.current.state).toBe("ended");
		expect(result.current.exitCode).toBe(130);
		act(() => vi.advanceTimersByTime(60_000));
		expect(FakeWebSocket.instances).toHaveLength(1);
	});

	it("an exit frame followed by any other close reconnects (tmux was only detached)", () => {
		const { socket, result } = setup();
		connect(socket());
		act(() => {
			socket().serverSend({ t: "exit", code: 0 });
			socket().serverClose(1011);
		});
		expect(result.current.state).toBe("reconnecting");
		act(() => vi.advanceTimersByTime(1000));
		expect(FakeWebSocket.instances).toHaveLength(2);
		connect(socket());
		expect(result.current.state).toBe("live");
		expect(result.current.exitCode).toBeUndefined();
	});

	it("4408: this device was detached on purpose, final, and retry() reattaches", () => {
		const { socket, result } = setup();
		connect(socket());
		act(() => socket().serverClose(4408));
		expect(result.current.state).toBe("detached");
		act(() => vi.advanceTimersByTime(60_000));
		expect(FakeWebSocket.instances).toHaveLength(1);
		act(() => result.current.retry());
		expect(FakeWebSocket.instances).toHaveLength(2);
		connect(socket());
		expect(result.current.state).toBe("live");
	});

	it("1000 is a normal drop and reconnects", () => {
		const { socket, result } = setup();
		connect(socket());
		act(() => socket().serverClose(1000));
		expect(result.current.state).toBe("reconnecting");
	});

	it("4409: another tab took the session over, final, and retry() uses it here", () => {
		const { socket, result } = setup();
		connect(socket());
		act(() => socket().serverClose(4409));
		expect(result.current.state).toBe("replaced");
		act(() => vi.advanceTimersByTime(60_000));
		expect(FakeWebSocket.instances).toHaveLength(1);
		act(() => result.current.retry());
		expect(FakeWebSocket.instances).toHaveLength(2);
	});
});

describe("giving up", () => {
	/** Closes the current socket without a hello `times` times, waiting out the backoff each time. */
	const failTimes = (
		socket: () => FakeWebSocket,
		times: number,
		code = 1006,
	) => {
		for (let i = 0; i < times; i++) {
			act(() => socket().serverClose(code));
			act(() => vi.advanceTimersByTime(10_000));
		}
	};

	it("stops after 6 failed connects without a hello and offers a retry", () => {
		const { socket, result } = setup();
		failTimes(socket, 6);
		expect(FakeWebSocket.instances).toHaveLength(7);
		act(() => socket().serverClose(1006));
		expect(result.current.state).toBe("unreachable");
		act(() => vi.advanceTimersByTime(60_000));
		expect(FakeWebSocket.instances).toHaveLength(7);
		act(() => result.current.retry());
		expect(FakeWebSocket.instances).toHaveLength(8);
		connect(socket());
		expect(result.current.state).toBe("live");
	});

	it("keeps the server's words for the card", () => {
		const { socket, result } = setup();
		failTimes(socket, 6, 1011);
		act(() => {
			socket().serverSend({
				t: "error",
				code: "attach_failed",
				message: "attach failed",
			});
			socket().serverClose(1011);
		});
		expect(result.current.state).toBe("unreachable");
		expect(result.current.reason).toBe("attach failed");
	});

	it("a hello resets the count", () => {
		const { socket, result } = setup();
		failTimes(socket, 5);
		connect(socket());
		failTimes(socket, 5);
		act(() => socket().serverClose(1006));
		expect(result.current.state).toBe("reconnecting");
	});
});

describe("heartbeat", () => {
	it("pings on hello and then every 20 s", () => {
		const { socket } = setup();
		connect(socket());
		const pings = () => socket().frames.filter((f) => f.t === "ping").length;
		expect(pings()).toBe(1);
		act(() => vi.advanceTimersByTime(19_999));
		expect(pings()).toBe(1);
		act(() => vi.advanceTimersByTime(1));
		expect(pings()).toBe(2);
		act(() => vi.advanceTimersByTime(40_000));
		expect(pings()).toBe(4);
	});

	it("measures the latency of the round trip", () => {
		const { socket, result } = setup();
		connect(socket());
		expect(result.current.latencyMs).toBeNull();
		act(() => vi.advanceTimersByTime(42));
		act(() => socket().serverSend({ t: "pong" }));
		expect(result.current.latencyMs).toBe(42);
	});

	it("stops pinging when the socket closes", () => {
		const { socket } = setup();
		connect(socket());
		const first = socket();
		act(() => first.serverClose(1006));
		act(() => vi.advanceTimersByTime(19_000));
		expect(first.frames.filter((f) => f.t === "ping")).toHaveLength(1);
	});
});

describe("bad frames", () => {
	it("ignores malformed JSON and frames that fail the schema", () => {
		const { socket, result } = setup();
		act(() => socket().open());
		expect(() =>
			act(() => {
				socket().serverSend("{not json");
				socket().serverSend({ t: "hello", sessionId: "x" });
				socket().serverSend({ t: "nope" });
				socket().serverSend("null");
			}),
		).not.toThrow();
		expect(result.current.state).toBe("connecting");
		expect(result.current.session).toBeNull();
		connect(socket());
		expect(result.current.state).toBe("live");
	});
});

describe("clipboard frames", () => {
	const entry = (id: number, text: string) => ({
		id,
		at: 1_800_000_000_000,
		bytes: text.length,
		text,
	});
	const copied = vi.fn();
	beforeEach(() => {
		copied.mockReset();
		clipboardStore("abcde12345").clear();
	});

	function withClipboard(role: "controller" | "mirror") {
		const terminal = io();
		terminal.value.onClipboard = copied;
		const hook = renderHook(
			() => useTerminalSocket("abcde12345", role, terminal.value),
			{ wrapper },
		);
		return { socket: () => FakeWebSocket.last, ...hook };
	}

	it("the history after hello fills the store and copies nothing; a live copy is added and reported with the role", () => {
		const { socket } = withClipboard("controller");
		connect(socket());
		act(() => {
			socket().serverSend({
				t: "clipboard-history",
				history: { entries: [entry(1, "old")], dropped: 1 },
			});
		});
		expect(clipboardStore("abcde12345").get()).toMatchObject({
			entries: [{ id: 1, text: "old" }],
			dropped: 1,
		});
		expect(copied).not.toHaveBeenCalled();
		act(() => socket().serverSend({ t: "clipboard", entry: entry(2, "new") }));
		expect(
			clipboardStore("abcde12345")
				.get()
				.entries.map((e) => e.text),
		).toEqual(["old", "new"]);
		expect(copied).toHaveBeenCalledWith(entry(2, "new"), { controller: true });
		act(() => socket().serverSend({ t: "clipboard-cleared" }));
		expect(clipboardStore("abcde12345").get().entries).toEqual([]);
	});

	it("a mirror is told it is not the controller", () => {
		const { socket } = withClipboard("mirror");
		connect(socket(), "mirror");
		act(() => socket().serverSend({ t: "clipboard", entry: entry(1, "x") }));
		expect(copied).toHaveBeenCalledWith(entry(1, "x"), { controller: false });
	});

	it("forgets the history when the terminal closes", () => {
		const { socket, unmount } = withClipboard("controller");
		connect(socket());
		act(() => socket().serverSend({ t: "clipboard", entry: entry(1, "x") }));
		unmount();
		expect(clipboardStore("abcde12345").get().entries).toEqual([]);
	});
});

describe("a hidden page", () => {
	let visibility: "visible" | "hidden" = "visible";
	const setVisibility = (next: "visible" | "hidden") => {
		visibility = next;
		act(() => {
			document.dispatchEvent(new Event("visibilitychange"));
		});
	};
	/** Hidden past the grace period. */
	const hide = () => {
		setVisibility("hidden");
		act(() => {
			vi.advanceTimersByTime(10_000);
		});
	};
	beforeEach(() => {
		visibility = "visible";
		vi.spyOn(document, "visibilityState", "get").mockImplementation(
			() => visibility,
		);
	});
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("keeps the socket open, writes no output while hidden, and asks for a repaint on return", () => {
		const { socket, result, terminal } = setup();
		connect(socket());
		act(() => socket().serverBytes("before"));
		hide();
		expect(socket().closedWith).toBeUndefined();
		expect(result.current.state).toBe("live");
		act(() => socket().serverBytes("while-hidden-1"));
		act(() => socket().serverBytes("while-hidden-2"));
		expect(terminal.chunks).toEqual(["before"]);
		expect(socket().frames.filter((f) => f.t === "redraw")).toHaveLength(0);
		setVisibility("visible");
		expect(socket().frames.filter((f) => f.t === "redraw")).toHaveLength(1);
		expect(FakeWebSocket.instances).toHaveLength(1);
		// Output of the old screen that is still on its way is dropped until the server says the new one starts.
		act(() => socket().serverBytes("stale"));
		expect(terminal.chunks).toEqual(["before"]);
		const resets = terminal.resets.mock.calls.length;
		act(() => socket().serverSend({ t: "redrawn" }));
		expect(terminal.resets).toHaveBeenCalledTimes(resets + 1);
		act(() => socket().serverBytes("fresh"));
		expect(terminal.chunks).toEqual(["fresh"]);
	});

	it("an error answer to the repaint (a server that does not know it) lets output through again", () => {
		const { socket, terminal } = setup();
		connect(socket());
		hide();
		act(() => socket().serverBytes("missed"));
		setVisibility("visible");
		act(() => socket().serverBytes("held"));
		expect(terminal.chunks).toEqual([]);
		act(() =>
			socket().serverSend({
				t: "error",
				code: "BAD_FRAME",
				message: "Unrecognised frame",
			}),
		);
		act(() => socket().serverBytes("shown"));
		expect(terminal.chunks).toEqual(["shown"]);
	});

	it("a server that never answers the repaint does not freeze the screen for more than a few seconds", () => {
		const { socket, terminal } = setup();
		connect(socket());
		hide();
		act(() => socket().serverBytes("missed"));
		setVisibility("visible");
		act(() => socket().serverBytes("held"));
		expect(terminal.chunks).toEqual([]);
		act(() => {
			vi.advanceTimersByTime(5000);
		});
		act(() => socket().serverBytes("shown"));
		expect(terminal.chunks).toEqual(["shown"]);
	});

	it("hidden again before the repaint arrived: the next return asks again", () => {
		const { socket, terminal } = setup();
		connect(socket());
		hide();
		act(() => socket().serverBytes("missed"));
		setVisibility("visible");
		expect(socket().frames.filter((f) => f.t === "redraw")).toHaveLength(1);
		hide();
		act(() => socket().serverBytes("old-screen-still-arriving"));
		setVisibility("visible");
		expect(socket().frames.filter((f) => f.t === "redraw")).toHaveLength(2);
		act(() => socket().serverSend({ t: "redrawn" }));
		act(() => socket().serverBytes("screen"));
		expect(terminal.chunks).toEqual(["screen"]);
	});

	it("a mirror asks for the repaint too, and stays a mirror", () => {
		const { socket, result, terminal } = setup("mirror");
		connect(socket(), "mirror");
		hide();
		act(() => socket().serverBytes("missed"));
		setVisibility("visible");
		expect(socket().frames.filter((f) => f.t === "redraw")).toHaveLength(1);
		act(() => socket().serverSend({ t: "redrawn" }));
		act(() => socket().serverBytes("screen"));
		expect(terminal.chunks).toEqual(["screen"]);
		expect(result.current.role).toBe("mirror");
	});

	it("never asks the network policy: no reconnect, no failure state, however long and whatever the unlock", () => {
		const check = vi.fn(() => null);
		const refresh = vi.fn(() => Promise.resolve());
		const terminal = io();
		const hook = renderHook(
			() =>
				useTerminalSocket("abcde12345", "controller", terminal.value, {
					check,
					refresh,
					key: "open",
				}),
			{ wrapper },
		);
		connect(FakeWebSocket.last);
		check.mockClear();
		hide();
		act(() => {
			vi.advanceTimersByTime(30 * 60_000);
		});
		setVisibility("visible");
		expect(check).not.toHaveBeenCalled();
		expect(refresh).not.toHaveBeenCalled();
		expect(FakeWebSocket.instances).toHaveLength(1);
		expect(hook.result.current.state).toBe("live");
	});

	it("keeps the role: a controller types again at once after the repaint is asked for", () => {
		const { socket, result } = setup("controller");
		connect(socket());
		hide();
		act(() => socket().serverBytes("x"));
		setVisibility("visible");
		act(() => result.current.send("ls\r"));
		expect(socket().stdin).toEqual(["ls\r"]);
	});

	it("keeps writing through a quick look at another tab and asks for no repaint", () => {
		const { socket, terminal } = setup();
		connect(socket());
		setVisibility("hidden");
		act(() => {
			vi.advanceTimersByTime(9_000);
		});
		act(() => socket().serverBytes("during"));
		setVisibility("visible");
		act(() => {
			vi.advanceTimersByTime(60_000);
		});
		expect(terminal.chunks).toEqual(["during"]);
		expect(socket().frames.filter((f) => f.t === "redraw")).toHaveLength(0);
	});

	it("asks for no repaint when nothing was missed", () => {
		const { socket } = setup();
		connect(socket());
		hide();
		setVisibility("visible");
		expect(socket().frames.filter((f) => f.t === "redraw")).toHaveLength(0);
	});

	it("a socket that was reconnecting while hidden gets the screen from its hello, with no repaint frame", () => {
		const { socket, result, terminal } = setup();
		connect(socket());
		hide();
		act(() => socket().serverClose(1006));
		act(() => {
			vi.advanceTimersByTime(1000);
		});
		const second = socket();
		act(() => {
			second.open();
			second.serverSend(hello("controller"));
			second.serverBytes("redraw-from-hello");
		});
		expect(terminal.chunks).toEqual([]);
		setVisibility("visible");
		expect(second.frames.filter((f) => f.t === "redraw")).toHaveLength(1);
		act(() => second.serverSend({ t: "redrawn" }));
		act(() => second.serverBytes("screen"));
		expect(terminal.chunks).toEqual(["screen"]);
		expect(result.current.state).toBe("live");
	});

	it("a window that is minimized while the page is visible drops its output too", () => {
		const terminal = io();
		let windowVisible = true;
		const shell = ({ children }: { children: ReactNode }) => (
			<QueryClientProvider client={queryClient}>
				<WindowContext.Provider
					value={{ window: {} as WindowApi, visible: windowVisible }}
				>
					{children}
				</WindowContext.Provider>
			</QueryClientProvider>
		);
		const hook = renderHook(
			() => useTerminalSocket("abcde12345", "controller", terminal.value),
			{ wrapper: shell },
		);
		connect(FakeWebSocket.last);
		windowVisible = false;
		hook.rerender();
		act(() => {
			vi.advanceTimersByTime(10_000);
		});
		act(() => FakeWebSocket.last.serverBytes("hidden"));
		expect(terminal.chunks).toEqual([]);
		windowVisible = true;
		hook.rerender();
		expect(
			FakeWebSocket.last.frames.filter((f) => f.t === "redraw"),
		).toHaveLength(1);
	});
});

describe("the access look after a drop", () => {
	function gated() {
		let finishLook: () => void = () => {};
		const gate = {
			check: () => null,
			refresh: () =>
				new Promise<void>((resolve) => {
					finishLook = resolve;
				}),
			key: "open",
		};
		const terminal = io();
		const hook = renderHook(
			() => useTerminalSocket("abcde12345", "controller", terminal.value, gate),
			{ wrapper },
		);
		return { ...hook, finishLook: () => finishLook() };
	}

	it("a retry within the look cancels it: a final close of the new socket is not overwritten", async () => {
		const { result, finishLook } = gated();
		connect(FakeWebSocket.last);
		act(() => FakeWebSocket.last.serverClose(1006));
		expect(result.current.state).toBe("reconnecting");
		act(() => result.current.retry());
		expect(FakeWebSocket.instances).toHaveLength(2);
		act(() => FakeWebSocket.last.serverClose(4410));
		expect(result.current.state).toBe("ended");
		await act(async () => {
			finishLook();
			await Promise.resolve();
		});
		expect(result.current.state).toBe("ended");
		expect(FakeWebSocket.instances).toHaveLength(2);
	});

	it("a detach within the look cancels it", async () => {
		const { result, finishLook } = gated();
		connect(FakeWebSocket.last);
		act(() => FakeWebSocket.last.serverClose(1006));
		act(() => result.current.detach());
		await act(async () => {
			finishLook();
			await Promise.resolve();
		});
		expect(result.current.state).toBe("detached");
		expect(FakeWebSocket.instances).toHaveLength(1);
	});
});
