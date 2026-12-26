import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createRef, StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { axe } from "vitest-axe";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { allowedMore, watchReturn } from "@/lib/allowed-more";
import { WindowContext } from "@/lib/window";
import { ConsoleView } from "./ConsoleView";
import { resetConsoleSlots } from "./console-slots";
import { FakeRfb, FakeVncSocket, stubSocket } from "./test-vnc";
import type { ConsoleState, VncControls } from "./useVnc";

const mocks = vi.hoisted(() => ({
	ticket: vi.fn(),
	confirm: vi.fn(),
	totpStatus: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		machines: { console: { ticket: { mutate: mocks.ticket } } },
		auth: { confirm: { mutate: mocks.confirm } },
		totp: { status: { query: mocks.totpStatus } },
	},
}));
vi.mock("@novnc/novnc", async () => {
	const { rfbModule } = await import("./test-vnc");
	return rfbModule();
});

let n = 0;
const issue = () => {
	n += 1;
	const ticket = String(n).padStart(43, "A");
	return Promise.resolve({
		ticket,
		expiresAt: Date.now() + 30_000,
		url: `/ws/console/dev-01?ticket=${ticket}`,
	});
};

function mount(props: Partial<Parameters<typeof ConsoleView>[0]> = {}) {
	const queryClient = new QueryClient();
	const states: ConsoleState[] = [];
	const controls = createRef<VncControls>();
	const result = render(
		<QueryClientProvider client={queryClient}>
			<ConfirmProvider>
				<ConsoleView
					machine="dev-01"
					onState={(s) => states.push(s)}
					controls={controls}
					{...props}
				/>
			</ConfirmProvider>
		</QueryClientProvider>,
	);
	return { ...result, states, controls };
}

beforeEach(() => {
	n = 0;
	FakeVncSocket.reset();
	FakeRfb.reset();
	stubSocket();
	mocks.ticket.mockImplementation(issue);
	mocks.totpStatus.mockResolvedValue({ enabled: false });
	mocks.confirm.mockResolvedValue({ csrfToken: "t" });
	Object.defineProperty(window, "isSecureContext", {
		value: true,
		configurable: true,
	});
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.clearAllMocks();
});

const connected = async () => {
	await waitFor(() => expect(FakeRfb.instances).toHaveLength(1));
	act(() => {
		FakeVncSocket.last.open();
		FakeRfb.last.connect();
	});
};

describe("ConsoleView", () => {
	test("connects with a fresh ticket, on the WebSocket path of the ticket, with the binary subprotocol", async () => {
		const { states } = mount();
		await waitFor(() => expect(FakeVncSocket.instances).toHaveLength(1));
		expect(mocks.ticket).toHaveBeenCalledWith({ name: "dev-01" });
		const socket = FakeVncSocket.last;
		expect(socket.url).toBe(
			`ws://${location.host}/ws/console/dev-01?ticket=${"1".padStart(43, "A")}`,
		);
		expect(socket.protocols).toEqual(["binary"]);
		expect(FakeRfb.last.channel).toBe(socket);
		// noVNC settings of the card
		expect(FakeRfb.last.scaleViewport).toBe(true);
		expect(FakeRfb.last.resizeSession).toBe(false);
		expect(FakeRfb.last.qualityLevel).toBe(6);
		expect(states.at(-1)).toBe("connecting");
		await connected();
		await waitFor(() => expect(states.at(-1)).toBe("live"));
	});

	test("the secure scheme follows the page", async () => {
		vi.stubGlobal("location", {
			...window.location,
			protocol: "https:",
			host: "neo.test",
		});
		mount();
		await waitFor(() => expect(FakeVncSocket.instances).toHaveLength(1));
		expect(
			FakeVncSocket.last.url.startsWith("wss://neo.test/ws/console/"),
		).toBe(true);
	});

	test("a console that never shows the screen ends in an error after 15 s, with Try again and the machine logs", async () => {
		vi.useFakeTimers();
		const { states } = mount();
		await act(async () => {
			await vi.advanceTimersByTimeAsync(0);
		});
		// the socket opens but the picture never comes
		act(() => FakeVncSocket.last.open());
		await act(async () => {
			await vi.advanceTimersByTimeAsync(14_999);
		});
		expect(states.at(-1)).toBe("connecting");
		await act(async () => {
			await vi.advanceTimersByTimeAsync(1);
		});
		expect(states.at(-1)).toBe("error");
		expect(screen.getByText(/did not answer within 15 seconds/)).toBeTruthy();
		expect(
			screen.getByRole("button", { name: "Open machine logs" }),
		).toBeTruthy();
		await act(async () => {
			screen.getByRole("button", { name: "Try again" }).click();
			await vi.advanceTimersByTimeAsync(0);
		});
		expect(mocks.ticket).toHaveBeenCalledTimes(2);
	});

	test("StrictMode mints one ticket for one connect", async () => {
		const queryClient = new QueryClient();
		render(
			<StrictMode>
				<QueryClientProvider client={queryClient}>
					<ConfirmProvider>
						<ConsoleView machine="dev-01" />
					</ConfirmProvider>
				</QueryClientProvider>
			</StrictMode>,
		);
		await waitFor(() => expect(FakeVncSocket.instances).toHaveLength(1));
		expect(mocks.ticket).toHaveBeenCalledTimes(1);
	});

	test("4403 shows the reason the server gave", async () => {
		const { states } = mount();
		await connected();
		act(() =>
			FakeVncSocket.last.serverClose(4403, "This console link has expired"),
		);
		await waitFor(() => expect(states.at(-1)).toBe("forbidden"));
		expect(screen.getByText("This console link has expired")).toBeTruthy();
		// final: no new ticket, no new socket
		await new Promise((done) => setTimeout(done, 50));
		expect(mocks.ticket).toHaveBeenCalledTimes(1);
		// until this network may do more
		act(() => allowedMore());
		await waitFor(() => expect(mocks.ticket).toHaveBeenCalledTimes(2));
	});

	test("a refused console asks again when the tab is looked at again", async () => {
		const stop = watchReturn();
		const { states } = mount();
		await connected();
		act(() => FakeVncSocket.last.serverClose(4403, "Not from here"));
		await waitFor(() => expect(states.at(-1)).toBe("forbidden"));
		act(() => {
			document.dispatchEvent(new Event("visibilitychange"));
		});
		await waitFor(() => expect(mocks.ticket).toHaveBeenCalledTimes(2));
		stop();
	});

	test.each([
		[4409, "stopped"],
		[4410, "stopped"],
		[4401, "expired"],
		[4429, "forbidden"],
	] as const)(
		"close %s ends in %s and does not reconnect",
		async (code, state) => {
			const { states } = mount();
			await connected();
			act(() => FakeVncSocket.last.serverClose(code, "why"));
			await waitFor(() => expect(states.at(-1)).toBe(state));
			await new Promise((done) => setTimeout(done, 30));
			expect(FakeVncSocket.instances).toHaveLength(1);
		},
	);

	test("a page that shows the machine as running retries a 'not running' ticket answer instead of stopping (the Console tab race)", async () => {
		mocks.ticket.mockRejectedValueOnce(
			Object.assign(new Error("dev-01 is not running"), {
				data: { code: "CONFLICT", neoCode: "CONFLICT" },
			}),
		);
		vi.useFakeTimers();
		const { states } = mount({ expectRunning: true });
		await act(async () => {
			await vi.advanceTimersByTimeAsync(0);
		});
		expect(states).toContain("reconnecting");
		expect(states).not.toContain("stopped");
		await act(async () => {
			await vi.advanceTimersByTimeAsync(1000);
		});
		expect(mocks.ticket).toHaveBeenCalledTimes(2);
		expect(FakeVncSocket.instances).toHaveLength(1);
		act(() => {
			FakeVncSocket.last.open();
			FakeRfb.last.connect();
		});
		expect(states.at(-1)).toBe("live");
	});

	test("a 4409 on a page that shows the machine as running is retried; 4410 (it stopped while open) is final", async () => {
		vi.useFakeTimers();
		const { states } = mount({ expectRunning: true });
		await act(async () => {
			await vi.advanceTimersByTimeAsync(0);
		});
		act(() => FakeVncSocket.last.serverClose(4409, "dev-01 is not running"));
		expect(states.at(-1)).toBe("reconnecting");
		await act(async () => {
			await vi.advanceTimersByTimeAsync(1000);
		});
		expect(FakeVncSocket.instances).toHaveLength(2);
		act(() => FakeVncSocket.last.serverClose(4410, "stopped"));
		expect(states.at(-1)).toBe("stopped");
	});

	test("without that expectation a 'not running' ticket answer is final", async () => {
		mocks.ticket.mockRejectedValueOnce(
			Object.assign(new Error("dev-01 is not running"), {
				data: { code: "CONFLICT", neoCode: "CONFLICT" },
			}),
		);
		const { states } = mount();
		await waitFor(() => expect(states.at(-1)).toBe("stopped"));
	});

	test("another close reconnects after 1, 2, 5, 10 s with a new ticket each time", async () => {
		vi.useFakeTimers();
		mount();
		await act(async () => {
			await vi.advanceTimersByTimeAsync(0);
		});
		expect(FakeVncSocket.instances).toHaveLength(1);
		for (const [i, delay] of [1000, 2000, 5000, 10_000, 10_000].entries()) {
			act(() => FakeVncSocket.last.serverClose(1006, ""));
			await act(async () => {
				await vi.advanceTimersByTimeAsync(delay - 1);
			});
			expect(FakeVncSocket.instances).toHaveLength(i + 1);
			await act(async () => {
				await vi.advanceTimersByTimeAsync(1);
			});
			expect(FakeVncSocket.instances).toHaveLength(i + 2);
		}
		expect(mocks.ticket).toHaveBeenCalledTimes(6);
	});

	test("without a secure context the clipboard is unsupported and typed paste is what works", async () => {
		Object.defineProperty(window, "isSecureContext", {
			value: false,
			configurable: true,
		});
		const { controls } = mount();
		await connected();
		expect(controls.current?.clipboard.supported).toBe(false);
		controls.current?.clipboard.push("secret");
		expect(FakeRfb.last.pasted).toEqual([]);
		const result = await controls.current?.typeText("aä€\n", "de");
		expect(result).toEqual({ sent: 4, unsupported: [] });
		// keysyms only, no DOM code: QEMU maps them through the VM's keymap
		expect(FakeRfb.last.keys).toEqual([
			[0x61, null, undefined],
			[0xe4, null, undefined],
			[0x20ac, null, undefined],
			[0xff0d, null, undefined],
		]);
	});

	test("typed text reports what the layout cannot type", async () => {
		const { controls } = mount();
		await connected();
		const result = await controls.current?.typeText("5€", "en-us");
		expect(result).toEqual({ sent: 1, unsupported: ["€"] });
	});

	test("in a secure context the clipboard is pushed to the guest and the guest's text arrives", async () => {
		const writeText = vi.fn().mockResolvedValue(undefined);
		vi.stubGlobal("navigator", {
			...navigator,
			clipboard: { writeText, readText: vi.fn() },
		});
		const { controls } = mount();
		await connected();
		expect(controls.current?.clipboard.supported).toBe(true);
		controls.current?.clipboard.push("hello");
		expect(FakeRfb.last.pasted).toEqual(["hello"]);
		const seen: string[] = [];
		controls.current?.clipboard.onText((t) => seen.push(t));
		// the owner is not in the console (focus is elsewhere): the guest does not touch the local clipboard (M-4)
		act(() => FakeRfb.last.serverClipboard("from guest"));
		expect(writeText).not.toHaveBeenCalled();
		expect(seen).toEqual(["from guest"]);
		// with focus inside the console it does
		const inside = document.createElement("button");
		FakeRfb.last.target.appendChild(inside);
		inside.focus();
		act(() => FakeRfb.last.serverClipboard("copied in the guest"));
		expect(writeText).toHaveBeenCalledWith("copied in the guest");
		expect(writeText).toHaveBeenCalledTimes(1);
	});

	test("clipboard text over 1 MiB is never handed to noVNC", async () => {
		vi.stubGlobal("navigator", {
			...navigator,
			clipboard: { writeText: vi.fn(), readText: vi.fn() },
		});
		const { controls } = mount();
		await connected();
		controls.current?.clipboard.push("a".repeat(1024 * 1024 + 1));
		expect(FakeRfb.last.pasted).toEqual([]);
		controls.current?.clipboard.push("a".repeat(1024 * 1024));
		expect(FakeRfb.last.pasted).toHaveLength(1);
	});

	test("Ctrl+Alt+Del and helper keys go through noVNC", async () => {
		const { controls } = mount();
		await connected();
		controls.current?.sendCtrlAltDel();
		expect(FakeRfb.last.ctrlAltDel).toBe(1);
		controls.current?.sendKeys([{ keysym: 0xff1b, code: "Escape" }]);
		expect(FakeRfb.last.keys).toEqual([[0xff1b, "Escape", undefined]]);
	});

	test("a view-only console sends nothing", async () => {
		const { controls } = mount({ viewOnly: true });
		await connected();
		expect(FakeRfb.last.viewOnly).toBe(true);
		controls.current?.sendCtrlAltDel();
		controls.current?.sendKeys([{ keysym: 1, code: null }]);
		await controls.current?.typeText("abc", "en-us");
		expect(FakeRfb.last.ctrlAltDel).toBe(0);
		expect(FakeRfb.last.keys).toEqual([]);
	});

	test("unmounting disconnects noVNC and closes the socket", async () => {
		const { unmount } = mount();
		await connected();
		unmount();
		expect(FakeRfb.last.disconnected).toBe(true);
		expect(FakeVncSocket.last.closedWith).toBe(1000);
	});

	test("the overlay states are accessible", async () => {
		const { container, states } = mount();
		await connected();
		act(() => FakeVncSocket.last.serverClose(4409, ""));
		await waitFor(() => expect(states.at(-1)).toBe("stopped"));
		expect(screen.getByText("dev-01 is not running.")).toBeTruthy();
		expect((await axe(container)).violations.map((v) => v.id)).toEqual([]);
	});
});

describe("ConsoleView in a desktop window", () => {
	const windowApi = {
		id: "w1",
		key: "console:dev-01",
		focused: true,
		close: vi.fn(),
		setTitle: vi.fn(),
		setBadge: vi.fn(),
		setChromeless: vi.fn(),
		setKeyboardCapture: vi.fn(),
		setCloseGuard: vi.fn(),
		toggleFullscreen: vi.fn(),
	};
	const client = new QueryClient();
	const ui = (visible: boolean, machine = "dev-01") => (
		<QueryClientProvider client={client}>
			<ConfirmProvider>
				<WindowContext.Provider value={{ window: windowApi, visible }}>
					<ConsoleView machine={machine} />
				</WindowContext.Provider>
			</ConfirmProvider>
		</QueryClientProvider>
	);

	beforeEach(() => {
		resetConsoleSlots();
		vi.useFakeTimers({ shouldAdvanceTime: true });
	});

	test("disconnects 10 s after the window is hidden, offers Connect, and reconnects with a fresh ticket when shown", async () => {
		const { rerender } = render(ui(true));
		await connected();
		const first = FakeRfb.last;
		rerender(ui(false));
		// Nothing happens at once: a window glanced away from stays connected.
		act(() => void vi.advanceTimersByTime(9000));
		expect(first.disconnected).toBe(false);
		act(() => void vi.advanceTimersByTime(1500));
		expect(first.disconnected).toBe(true);
		expect(FakeVncSocket.instances[0]?.closedWith).toBe(1000);
		expect(await screen.findByRole("button", { name: "Connect" })).toBeTruthy();
		expect(screen.getByText(/minimized/)).toBeTruthy();
		expect(mocks.ticket).toHaveBeenCalledTimes(1);

		rerender(ui(true));
		await waitFor(() => expect(FakeRfb.instances).toHaveLength(2));
		expect(mocks.ticket).toHaveBeenCalledTimes(2);
		expect(FakeVncSocket.last.url).toContain(`ticket=${"2".padStart(43, "A")}`);
	});

	test("a window that is shown again before the 10 s keeps its connection", async () => {
		const { rerender } = render(ui(true));
		await connected();
		rerender(ui(false));
		act(() => void vi.advanceTimersByTime(5000));
		rerender(ui(true));
		act(() => void vi.advanceTimersByTime(20_000));
		expect(FakeRfb.last.disconnected).toBe(false);
		expect(FakeRfb.instances).toHaveLength(1);
	});

	test("the classic view never pauses", async () => {
		render(
			<QueryClientProvider client={new QueryClient()}>
				<ConfirmProvider>
					<ConsoleView machine="dev-01" />
				</ConfirmProvider>
			</QueryClientProvider>,
		);
		await connected();
		act(() => void vi.advanceTimersByTime(60_000));
		expect(FakeRfb.last.disconnected).toBe(false);
	});

	test("a fifth console opens disconnected; Connect takes the oldest one's slot", async () => {
		const views = ["a", "b", "c", "d", "e"].map((name) =>
			render(ui(true, name)),
		);
		// Four tickets are issued and four screens open; the fifth finds no free slot.
		await waitFor(() => expect(FakeRfb.instances).toHaveLength(4));
		act(() => {
			for (let i = 0; i < 4; i += 1) {
				FakeVncSocket.instances[i]?.open();
				FakeRfb.instances[i]?.connect();
			}
		});
		const fifth = views[4];
		expect(
			await within(fifth?.container as HTMLElement).findByRole("button", {
				name: "Connect",
			}),
		).toBeTruthy();
		expect(FakeRfb.instances).toHaveLength(4);

		await userEvent.click(
			within(fifth?.container as HTMLElement).getByRole("button", {
				name: "Connect",
			}),
		);
		await waitFor(() => expect(FakeRfb.instances).toHaveLength(5));
		// The oldest (first) console gave up its slot and shows Connect.
		expect(FakeRfb.instances[0]?.disconnected).toBe(true);
		expect(
			await within(views[0]?.container as HTMLElement).findByRole("button", {
				name: "Connect",
			}),
		).toBeTruthy();
		expect(
			within(views[0]?.container as HTMLElement).getByText(
				/at most 4 stay connected/,
			),
		).toBeTruthy();
	});
});
