import { TERMINAL_CLOSE, type TerminalSession } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { ThemeProvider } from "@/lib/theme";
import { mockViewport } from "@/test/media";
import { passwordSignIn, server } from "./servers/fixtures.test.support";
import { DEVICE, FakeWebSocket, hello, session } from "./test-socket";
import { Workspace } from "./Workspace";

// Sessions on saved servers: what the screen says around the terminal, and when a tab does not try to connect.

const mocks = vi.hoisted(() => ({
	list: vi.fn(),
	create: vi.fn(),
	remove: vi.fn(),
	targets: vi.fn(),
	servers: vi.fn(),
	features: vi.fn(),
	probe: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		auth: { me: { query: vi.fn().mockResolvedValue({ csrfToken: "csrf" }) } },
		features: { list: { query: mocks.features } },
		sshServers: { list: { query: mocks.servers } },
		terminal: {
			sessions: {
				list: { query: mocks.list },
				watch: { subscribe: () => ({ unsubscribe: () => {} }) },
				create: { mutate: mocks.create },
				remove: { mutate: mocks.remove },
			},
			settings: {
				get: { query: vi.fn().mockResolvedValue(undefined) },
				set: { mutate: vi.fn() },
			},
			clipboard: { list: { query: vi.fn() }, clear: { mutate: vi.fn() } },
			targets: { list: { query: mocks.targets } },
			claude: {
				probe: { query: mocks.probe },
				watch: { subscribe: () => ({ unsubscribe: () => {} }) },
				commands: { query: vi.fn().mockResolvedValue({ commands: [] }) },
				approvals: {
					watch: { subscribe: () => ({ unsubscribe: () => {} }) },
				},
			},
		},
	},
}));
vi.mock("@xterm/xterm", () => ({ Terminal: class {} }));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class {} }));
vi.mock("./xterm", async (importOriginal) => ({
	...(await importOriginal<typeof import("./xterm")>()),
	createXterm: () => ({
		write: () => {},
		paste: () => {},
		reset: () => {},
		size: () => ({ cols: 100, rows: 30 }),
		focus: () => {},
		setFont: () => {},
		setScheme: () => {},
		setRenderer: () => {},
		setReadOnly: () => {},
		dispose: () => {},
	}),
}));

const ID = "abcde12345";
const SRV = "srv-00000001";

const onServer = (over: Partial<TerminalSession> = {}) =>
	session({ id: ID, name: "web-02", target: SRV, ...over });

function renderWorkspace() {
	const root = createRootRoute({
		component: () => <Workspace sessionId={ID} />,
	});
	const router = createRouter({
		routeTree: root,
		history: createMemoryHistory({ initialEntries: ["/"] }),
	});
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	render(
		<QueryClientProvider client={queryClient}>
			<ThemeProvider>
				<ToastProvider>
					<ConfirmProvider>
						<RouterProvider router={router} />
					</ConfirmProvider>
				</ToastProvider>
			</ThemeProvider>
		</QueryClientProvider>,
	);
	return router;
}

async function live(over: Partial<TerminalSession> = {}) {
	await waitFor(() =>
		expect(FakeWebSocket.instances.length).toBeGreaterThan(0),
	);
	const socket = FakeWebSocket.last;
	act(() => {
		socket.open();
		socket.serverSend(hello("controller", { session: onServer(over) }));
	});
	return socket;
}

const close = (socket: FakeWebSocket, code: number, reason = "") =>
	act(() => {
		socket.readyState = 3;
		socket.onclose?.({ code, reason } as { code: number });
	});

beforeEach(() => {
	FakeWebSocket.reset();
	vi.stubGlobal("WebSocket", FakeWebSocket);
	mockViewport(true);
	localStorage.setItem("neo-device-id", DEVICE.id);
	for (const mock of Object.values(mocks)) mock.mockReset();
	mocks.probe.mockResolvedValue({ present: false, state: "none" });
	mocks.features.mockResolvedValue(["terminal", "terminal.servers"]);
	mocks.list.mockResolvedValue([onServer()]);
	mocks.servers.mockResolvedValue([server()]);
	mocks.targets.mockResolvedValue([
		{
			id: SRV,
			label: "web-02",
			kind: "server",
			state: "available",
			colour: "blue",
		},
	]);
});

afterEach(() => {
	cleanup();
	vi.useRealTimers();
	vi.unstubAllGlobals();
	localStorage.clear();
});

describe("a session on a saved server", () => {
	it("names the server, not its id, and opens the server's files", async () => {
		const router = renderWorkspace();
		await live();
		expect(await screen.findByText("user@web-02")).toBeTruthy();
		expect(screen.getByText(/tmux session/)).toBeTruthy();
		expect(screen.queryByRole("note")).toBeNull();
		const files = screen.getByRole("button", { name: /Files/ });
		expect(files.getAttribute("aria-disabled")).not.toBe("true");
		await userEvent.click(files);
		await waitFor(() =>
			expect(router.state.location.href).toContain(
				`/files?server=${SRV}&path=`,
			),
		);
		expect(router.state.location.href).toContain(`&session=${ID}`);
	});

	it("says what Claude does there where no switch to a chat stands", async () => {
		mocks.probe.mockResolvedValue({ present: false, state: "waiting" });
		renderWorkspace();
		await live();
		expect(await screen.findByText("Claude needs you")).toBeTruthy();
		expect(screen.queryByRole("group", { name: "View" })).toBeNull();
		expect(screen.queryByRole("button", { name: "Chat" })).toBeNull();
	});

	it("offers Chat or Terminal as for a machine, and an open chat stays when the server is away", async () => {
		// jsdom has no ResizeObserver, which the chat thread's stick-to-bottom needs
		vi.stubGlobal(
			"ResizeObserver",
			class {
				observe() {}
				unobserve() {}
				disconnect() {}
			},
		);
		mocks.probe.mockResolvedValue({ present: true, state: "waiting" });
		renderWorkspace();
		await live();
		await userEvent.click(await screen.findByRole("button", { name: "Chat" }));
		expect(screen.queryByText("Claude needs you")).toBeNull();
		expect(screen.getByRole("textbox")).toBeTruthy();
		// the line to the server breaks: a banner says so, and no card covers the chat
		mocks.probe.mockResolvedValue({ present: false, state: "unreachable" });
		vi.useFakeTimers({ shouldAdvanceTime: true });
		act(() => FakeWebSocket.last.serverSend({ t: "lost" }));
		await act(() => vi.advanceTimersByTimeAsync(20_000));
		expect(screen.getByText("Waiting for web-02…")).toBeTruthy();
		expect(screen.queryByText("web-02 does not answer")).toBeNull();
		expect(screen.getByRole("textbox")).toBeTruthy();
	});

	it("does not open a socket while the saved password is refused, and connects once the mark is gone", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		const marked = server({
			signIn: passwordSignIn(),
			refused: { at: 1, reason: "password", by: "dest" },
		});
		mocks.servers.mockResolvedValue([marked]);
		renderWorkspace();
		expect(
			await screen.findByText("Saved password refused: not signed in"),
		).toBeTruthy();
		// nobody forbade anything: the status bar says only that there is no connection
		expect(screen.getByText("Not connected")).toBeTruthy();
		expect(screen.queryByText("Not allowed")).toBeNull();
		await act(() => vi.advanceTimersByTimeAsync(60_000));
		expect(FakeWebSocket.instances).toHaveLength(0);
		expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
		expect(
			screen
				.getByRole("link", { name: "Open server settings" })
				.getAttribute("href"),
		).toBe(`/terminal/servers?server=${SRV}`);

		mocks.servers.mockResolvedValue([server({ signIn: passwordSignIn() })]);
		await act(() => vi.advanceTimersByTimeAsync(15_000));
		await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
	});

	it("stops retrying when a drop finds the password refused", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		mocks.servers.mockResolvedValue([server({ signIn: passwordSignIn() })]);
		renderWorkspace();
		const socket = await live();
		mocks.servers.mockResolvedValue([
			server({
				signIn: passwordSignIn(),
				refused: { at: 1, reason: "password", by: "dest" },
			}),
		]);
		close(socket, 1011);
		await act(() => vi.advanceTimersByTimeAsync(60_000));
		expect(FakeWebSocket.instances).toHaveLength(1);
		expect(
			screen.getByText("Saved password refused: not signed in"),
		).toBeTruthy();
	});

	it("says why a session that was in a tmux that is gone cannot be opened", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		mocks.servers.mockResolvedValue([
			server({
				tmux: false,
				last: {
					at: Date.now(),
					ok: false,
					text: "tmux is not installed on the server; its sessions are kept in neod instead",
				},
			}),
		]);
		renderWorkspace();
		const socket = await live();
		close(socket, 1011);
		expect(
			await screen.findByText("tmux was not found on web-02"),
		).toBeTruthy();
		expect(
			screen.getByText(
				"This session was in tmux there. It is kept, but cannot be opened until tmux is there again and the server has been tested.",
			),
		).toBeTruthy();
		expect(
			screen.getByRole("link", { name: "Open server settings" }),
		).toBeTruthy();
	});

	it("shows why the server is not reached, with a way to try again", async () => {
		const text =
			"web-02 (192.168.1.50:22) cannot be reached: connection refused.";
		mocks.servers.mockResolvedValue([
			server({ last: { at: Date.now() - 1000, ok: false, text } }),
		]);
		renderWorkspace();
		await waitFor(() =>
			expect(FakeWebSocket.instances.length).toBeGreaterThan(0),
		);
		close(FakeWebSocket.last, 1011);
		expect(await screen.findByText(text)).toBeTruthy();
		expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
		expect(
			screen.getByRole("link", { name: "Open server settings" }),
		).toBeTruthy();
	});

	it("lets the session be closed from the card of a server that neod does not sign in to", async () => {
		mocks.servers.mockResolvedValue([
			server({
				signIn: passwordSignIn(),
				refused: { at: 1, reason: "password", by: "dest" },
			}),
		]);
		mocks.remove.mockResolvedValue({ ok: true });
		renderWorkspace();
		await screen.findByText("Saved password refused: not signed in");
		await userEvent.click(
			await screen.findByRole("button", { name: "Close session" }),
		);
		expect(mocks.remove).toHaveBeenCalledWith({ id: ID, forget: true });
	});

	it("marks a session neod keeps itself, and starts it again once it ended", async () => {
		mocks.list.mockResolvedValue([onServer({ kept: true })]);
		mocks.servers.mockResolvedValue([server({ tmux: false })]);
		mocks.create.mockResolvedValue({ id: "newsess123" });
		const router = renderWorkspace();
		const socket = await live({ kept: true });
		expect((await screen.findByRole("note")).textContent).toBe(
			"This session lives in neod: it ends if the connection to web-02 drops or neod restarts. Install tmux on web-02 to keep sessions there.",
		);
		expect(screen.getByText(/^in neod/)).toBeTruthy();
		expect(screen.getByRole("img", { name: "Kept in neod" })).toBeTruthy();
		// 255 is ssh's own: the connection, not the shell
		act(() => socket.serverSend({ t: "exit", code: 255 }));
		close(socket, TERMINAL_CLOSE.ENDED);
		expect(
			await screen.findByText(
				"The connection to web-02 dropped. This session was not kept in tmux on the server, so it has ended.",
			),
		).toBeTruthy();
		await userEvent.click(screen.getByRole("button", { name: "Start again" }));
		expect(mocks.create).toHaveBeenCalledWith({
			target: SRV,
			name: "web-02",
		});
		await waitFor(() =>
			expect(router.state.location.pathname).toBe("/terminal/newsess123"),
		);
	});

	// the title shown may carry a number or the machine; the new session is named like the old one, not like that
	it.each([
		["neod", "web-02", false],
		["the owner", "build", true],
	])(
		"starts a session named by %s again under its name, and says who named it",
		async (_, name, named) => {
			mocks.list.mockResolvedValue([
				onServer({ kept: true, name, named, number: 2 }),
				onServer({ id: "other00000", name, named, number: 1, createdAt: 1 }),
			]);
			mocks.servers.mockResolvedValue([server({ tmux: false })]);
			mocks.create.mockResolvedValue({ id: "newsess123" });
			renderWorkspace();
			const socket = await live({ kept: true });
			await screen.findByRole("note");
			close(socket, TERMINAL_CLOSE.ENDED);
			await userEvent.click(
				await screen.findByRole("button", { name: "Start again" }),
			);
			expect(mocks.create).toHaveBeenCalledWith({ target: SRV, name, named });
		},
	);

	it.each([
		[0, "Process exited (code 0)", "“web-02” on web-02 has ended."],
		[130, "Process exited (code 130)", "“web-02” on web-02 has ended."],
		[null, "Session ended", "neod no longer has “web-02”."],
		[undefined, "Session ended", "neod no longer has “web-02”."],
	])(
		"says no dropped connection when a kept shell ended with exit code %s",
		async (code, title, text) => {
			mocks.list.mockResolvedValue([onServer({ kept: true })]);
			mocks.servers.mockResolvedValue([server({ tmux: false })]);
			renderWorkspace();
			const socket = await live({ kept: true });
			await screen.findByRole("note");
			if (code !== undefined) act(() => socket.serverSend({ t: "exit", code }));
			close(socket, TERMINAL_CLOSE.ENDED);
			expect(await screen.findByText(title)).toBeTruthy();
			expect(screen.getByText(text)).toBeTruthy();
			expect(screen.queryByText(/dropped/)).toBeNull();
			expect(screen.getByRole("button", { name: "Start again" })).toBeTruthy();
		},
	);

	// a tmux session on a server that neod stops finding may well run on: neod says only what it knows
	it("says that neod waits for another sign-in to the server", async () => {
		renderWorkspace();
		await waitFor(() =>
			expect(FakeWebSocket.instances.length).toBeGreaterThan(0),
		);
		await screen.findByText("user@web-02");
		act(() => {
			FakeWebSocket.last.open();
			FakeWebSocket.last.serverSend({ t: "waiting", on: true });
		});
		expect(
			await screen.findByText("neod is waiting for another sign-in to web-02."),
		).toBeTruthy();
	});

	// what neod knows comes first: the tag of how a server answers gives way to it
	const silent = { state: "silent", retrySeconds: 30 } as const;
	const TAG = "Not responding · retrying";

	it.each([
		["desktop", true],
		["phone", false],
	])(
		"tags a server that does not answer, in place of Connected (%s)",
		async (_on, desktop) => {
			mockViewport(desktop);
			mocks.list.mockResolvedValue([onServer({ answering: silent })]);
			renderWorkspace();
			await live({ answering: silent });
			expect(await screen.findByText(TAG)).toBeTruthy();
			expect(screen.queryByText(/^Connected/)).toBeNull();
		},
	);

	it.each([
		["desktop", true],
		["phone", false],
	])(
		"leaves the tag out beside what neod knows of the sign-in (%s)",
		async (_on, desktop) => {
			mockViewport(desktop);
			mocks.list.mockResolvedValue([onServer({ answering: silent })]);
			mocks.servers.mockResolvedValue([
				server({
					refused: { at: 1, reason: "password", by: "dest" },
					signIn: passwordSignIn(),
				}),
			]);
			renderWorkspace();
			expect(
				await screen.findByText("Saved password refused: not signed in"),
			).toBeTruthy();
			expect(screen.queryByText(TAG)).toBeNull();
		},
	);

	it("leaves the tag out while the tab waits for another sign-in", async () => {
		mocks.list.mockResolvedValue([onServer({ answering: silent })]);
		renderWorkspace();
		await waitFor(() =>
			expect(FakeWebSocket.instances.length).toBeGreaterThan(0),
		);
		await screen.findByText(TAG);
		act(() => {
			FakeWebSocket.last.open();
			FakeWebSocket.last.serverSend({ t: "waiting", on: true });
		});
		expect(
			await screen.findByText("neod is waiting for another sign-in to web-02."),
		).toBeTruthy();
		expect(screen.queryByText(TAG)).toBeNull();
	});

	// the server's setting says how new sessions are kept, not how this one is
	it.each([
		["sessions are kept in neod from now on", [server({ keep: "neod" })]],
		["the server is removed", []],
	])(
		"says of a tmux session that it may run on when %s",
		async (_what, after) => {
			renderWorkspace();
			const socket = await live();
			await screen.findByText("user@web-02");
			mocks.servers.mockResolvedValue(after);
			mocks.list.mockResolvedValue([]);
			close(socket, TERMINAL_CLOSE.ENDED);
			expect(
				await screen.findByText(
					"neod no longer lists “web-02”. It may still run in tmux on web-02.",
				),
			).toBeTruthy();
			expect(screen.getByText("Session ended")).toBeTruthy();
			expect(screen.getByText("Not connected")).toBeTruthy();
			expect(screen.queryByText("Process exited")).toBeNull();
			expect(screen.queryByRole("button", { name: "Start again" })).toBeNull();
			expect(screen.queryByText(/neod no longer has/)).toBeNull();
		},
	);

	it("says on a phone too that such a session has not exited", async () => {
		mockViewport(false);
		renderWorkspace();
		const socket = await live();
		await screen.findByRole("button", { name: /^Switch session/ });
		mocks.servers.mockResolvedValue([]);
		close(socket, TERMINAL_CLOSE.ENDED);
		await screen.findByText(
			"neod no longer lists “web-02”. It may still run in tmux on web-02.",
		);
		expect(screen.queryByText("Process exited")).toBeNull();
		expect(screen.getAllByText("Not connected").length).toBeGreaterThan(0);
	});

	// neod's own limit ends the shell's ssh: the reason is the server's, and it is said
	it("says why a kept shell ended when neod starts nothing on the server any more", async () => {
		mocks.list.mockResolvedValue([onServer({ kept: true })]);
		mocks.servers.mockResolvedValue([
			server({ tmux: false, signIn: passwordSignIn() }),
		]);
		renderWorkspace();
		const socket = await live({ kept: true });
		await screen.findByRole("note");
		mocks.servers.mockResolvedValue([
			server({
				tmux: false,
				signIn: passwordSignIn(),
				refused: { at: 1, reason: "silent", by: "dest" },
			}),
		]);
		close(socket, TERMINAL_CLOSE.ENDED);
		expect(
			await screen.findByText(
				/^neod no longer has “web-02”\. .*did not answer after the password/,
			),
		).toBeTruthy();
	});

	it("does not say that the server's tmux session is gone for good", async () => {
		renderWorkspace();
		const socket = await live();
		await screen.findByText("user@web-02");
		close(socket, TERMINAL_CLOSE.ENDED);
		expect(
			await screen.findByText(
				"“web-02” ended: neod no longer finds its tmux session on web-02.",
			),
		).toBeTruthy();
		expect(screen.queryByText(/Nothing runs here/)).toBeNull();
	});

	// the list this tab has may be 15 seconds old when the removal ends its session
	it("reads the saved servers again when a session on one ended", async () => {
		renderWorkspace();
		const socket = await live();
		await screen.findByText("user@web-02");
		mocks.servers.mockResolvedValue([]);
		close(socket, TERMINAL_CLOSE.ENDED);
		expect(
			await screen.findByText(
				"neod no longer lists “web-02”. It may still run in tmux on web-02.",
			),
		).toBeTruthy();
	});

	it("says that a removed server's session is no longer in neod", async () => {
		mocks.servers.mockResolvedValue([]);
		mocks.list.mockResolvedValue([onServer({ kept: true })]);
		renderWorkspace();
		const socket = await live({ kept: true });
		close(socket, TERMINAL_CLOSE.ENDED);
		expect(
			await screen.findByText(
				"“web-02” ended: its server is no longer saved in neod.",
			),
		).toBeTruthy();
		expect(screen.queryByText(/tmux session is gone/)).toBeNull();
		// there is no "here" any more
		expect(
			screen.queryByRole("link", { name: "Start a new session here" }),
		).toBeNull();
	});

	it("says that neod restarted when the socket was closed for it", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		mocks.servers.mockResolvedValue([server({ keep: "neod" })]);
		renderWorkspace();
		const socket = await live({ kept: true });
		expect((await screen.findByRole("note")).textContent).not.toContain(
			"Install tmux",
		);
		close(socket, 1001, "server stopping");
		await act(() => vi.advanceTimersByTimeAsync(2_000));
		close(FakeWebSocket.last, TERMINAL_CLOSE.ENDED);
		expect(
			await screen.findByText(
				"neod restarted. Sessions that were not kept in tmux on web-02 have ended.",
			),
		).toBeTruthy();
	});
});
