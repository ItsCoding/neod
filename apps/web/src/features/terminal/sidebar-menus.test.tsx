import type { TerminalSession } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import {
	act,
	fireEvent,
	render,
	screen,
	waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { TRPCClientError } from "@trpc/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { AppSidebar } from "@/features/native/AppSidebar";
import { useSessionList } from "./queries";
import { server } from "./servers/fixtures.test.support";
import { terminalSidebar } from "./sidebar";
import { sidebarMenus } from "./sidebar-menus";
import { DEVICE, session } from "./test-socket";

const mocks = vi.hoisted(() => ({
	list: vi.fn(),
	watch: vi.fn(),
	targets: vi.fn(),
	rename: vi.fn(),
	kill: vi.fn(),
	remove: vi.fn(),
	servers: vi.fn(),
	test: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		features: { list: { query: async () => ["terminal"] } },
		sshServers: {
			list: { query: mocks.servers },
			test: { mutate: mocks.test },
		},
		terminal: {
			sessions: {
				list: { query: mocks.list },
				watch: { subscribe: mocks.watch },
				rename: { mutate: mocks.rename },
				kill: { mutate: mocks.kill },
				remove: { mutate: mocks.remove },
			},
			targets: { list: { query: mocks.targets } },
		},
	},
}));

const HOST = { id: "host", label: "This host", kind: "host" as const };
const SRV = server();
const BUILD = session({ id: "abcde12345", name: "build" });
const REMOTE = session({
	id: "fghij67890",
	name: "deploy",
	target: SRV.id,
});

const TARGETS = [
	HOST,
	{ id: SRV.id, label: SRV.name, kind: "server" as const },
];

function Sidebar() {
	const sessions = useSessionList();
	return (
		<AppSidebar
			app="terminal"
			pathname="/terminal/sessions"
			onNavigate={() => {}}
			sections={terminalSidebar({
				sessions: sessions.data ?? [],
				targets: TARGETS,
				servers: [SRV],
				device: DEVICE,
				currentId: undefined,
				onHistory: () => {},
				menus: sidebarMenus,
			})}
		/>
	);
}

function renderSidebar() {
	const root = createRootRoute({
		component: () => (
			<ToastProvider>
				<Sidebar />
			</ToastProvider>
		),
	});
	const router = createRouter({
		routeTree: root,
		history: createMemoryHistory({ initialEntries: ["/terminal/sessions"] }),
	});
	render(
		<QueryClientProvider
			client={
				new QueryClient({ defaultOptions: { queries: { retry: false } } })
			}
		>
			<ConfirmProvider>
				<RouterProvider router={router} />
			</ConfirmProvider>
		</QueryClientProvider>,
	);
	return router;
}

/** The list as the server would push it. */
const push = (list: TerminalSession[]) => {
	const observer = mocks.watch.mock.calls[0]?.[1] as {
		onData: (value: TerminalSession[]) => void;
	};
	act(() => observer.onData(list));
};

const link = (name: string) =>
	screen.findByRole("link", { name: new RegExp(name) });
const items = () =>
	screen.getAllByRole("menuitem").map((item) => item.textContent);

beforeEach(() => {
	vi.clearAllMocks();
	mocks.list.mockResolvedValue([BUILD, REMOTE]);
	mocks.watch.mockReturnValue({ unsubscribe: () => {} });
	mocks.targets.mockResolvedValue(TARGETS);
	mocks.servers.mockResolvedValue([SRV]);
	mocks.rename.mockResolvedValue({});
	mocks.kill.mockResolvedValue({});
	mocks.remove.mockResolvedValue({});
	mocks.test.mockResolvedValue({ ok: true, tmux: true, sftp: true });
});

describe("the sidebar's menus", () => {
	it("opens a session's entries on right click, and the question before Kill", async () => {
		renderSidebar();
		fireEvent.contextMenu(await link("build"));
		expect(items()).toEqual(["Open", "Rename…", "Detach", "Kill session…"]);
		await userEvent.click(
			screen.getByRole("menuitem", { name: "Kill session…" }),
		);
		expect(await screen.findByText("Kill “build”?")).toBeTruthy();
		await userEvent.click(screen.getByRole("button", { name: "Kill session" }));
		expect(mocks.kill).toHaveBeenCalledWith({ id: BUILD.id });
	});

	const askToKill = async (name: string) => {
		fireEvent.contextMenu(await link(name));
		await userEvent.click(
			screen.getByRole("menuitem", { name: "Kill session…" }),
		);
		return screen.findByRole("dialog");
	};
	const buttons = (dialog: HTMLElement) =>
		[...dialog.querySelectorAll(".dlg-f button")].map((b) => b.textContent);
	const unreachable = () =>
		new TRPCClientError("web-02 did not answer", {
			result: {
				error: {
					message: "web-02 did not answer",
					code: -32603,
					data: { neoCode: "UNAVAILABLE" },
				},
			},
		});

	it.each(["Cancel", "Escape"])(
		"%s closes the kill question while the kill hangs; its result is a toast",
		async (how) => {
			let finish: (value: unknown) => void = () => {};
			mocks.kill.mockReturnValue(
				new Promise((resolve) => {
					finish = resolve;
				}),
			);
			renderSidebar();
			await askToKill("build");
			await userEvent.click(
				screen.getByRole("button", { name: "Kill session" }),
			);
			const busy = screen.getByRole("button", { name: "Killing…" });
			expect((busy as HTMLButtonElement).disabled).toBe(true);
			if (how === "Cancel")
				await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
			else await userEvent.keyboard("{Escape}");
			expect(screen.queryByRole("dialog")).toBeNull();
			await act(async () => finish({ ok: true }));
			expect(await screen.findByText("Killed “build”")).toBeTruthy();
		},
	);

	it("offers Close session for a computer that does not answer: no kill, and no green dot on its row", async () => {
		mocks.list.mockResolvedValue([
			BUILD,
			{ ...REMOTE, answering: { state: "silent", retrySeconds: 30 } },
		]);
		renderSidebar();
		await waitFor(async () =>
			expect(
				(await link("deploy")).querySelector(".trm-silent"),
			).not.toBeNull(),
		);
		expect((await link("deploy")).querySelector(".dot")).toBeNull();
		expect((await link("build")).querySelector(".trm-silent")).toBeNull();
		const dialog = await askToKill("deploy");
		expect(dialog.textContent).toContain(
			"web-02 does not answer. Closing takes the session off neod's list; it may still run there.",
		);
		expect(dialog.textContent).not.toContain("tmux");
		expect(buttons(dialog)).toEqual([
			"Cancel",
			"Leave running in the background",
			"Close session",
		]);
		await userEvent.click(
			screen.getByRole("button", { name: "Close session" }),
		);
		expect(mocks.remove).toHaveBeenCalledWith({ id: REMOTE.id, forget: true });
		expect(mocks.kill).not.toHaveBeenCalled();
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("changes to those buttons, the reason above, when the kill did not reach the computer", async () => {
		mocks.kill.mockRejectedValue(unreachable());
		renderSidebar();
		await askToKill("deploy");
		await userEvent.click(screen.getByRole("button", { name: "Kill session" }));
		const reason = await screen.findByRole("alert");
		expect(reason.textContent).toBe("web-02 did not answer");
		const changed = screen.getByRole("dialog").textContent ?? "";
		expect(changed.indexOf("web-02 did not answer")).toBeLessThan(
			changed.indexOf("web-02 does not answer."),
		);
		expect(buttons(screen.getByRole("dialog"))).toEqual([
			"Cancel",
			"Leave running in the background",
			"Close session",
		]);
		await userEvent.click(
			screen.getByRole("button", { name: "Close session" }),
		);
		expect(mocks.remove).toHaveBeenCalledWith({ id: REMOTE.id, forget: true });
	});

	it("renames in place with the keyboard, and the field stays through a refresh of the list", async () => {
		renderSidebar();
		(await link("build")).focus();
		await userEvent.keyboard("{Shift>}{F10}{/Shift}");
		await userEvent.click(screen.getByRole("menuitem", { name: "Rename…" }));
		const field = await screen.findByRole("textbox", { name: "Session name" });
		expect(document.activeElement).toBe(field);
		await userEvent.clear(field);
		await userEvent.type(field, "release");
		push([
			{ ...REMOTE, lastActivityAt: 1_800_000_000_000 },
			{ ...BUILD, paneCommand: "vim" },
		]);
		expect(
			screen.getByRole("textbox", { name: "Session name" }),
		).toHaveProperty("value", "release");
		await userEvent.keyboard("{Enter}");
		expect(mocks.rename).toHaveBeenCalledWith({
			id: BUILD.id,
			name: "release",
		});
		expect(document.activeElement).toBe(await link("build"));
	});

	it("keeps an open menu through a refresh of the list", async () => {
		renderSidebar();
		fireEvent.contextMenu(await link("build"));
		push([{ ...BUILD, paneCommand: "vim" }, REMOTE]);
		expect(screen.getByRole("menuitem", { name: "Rename…" })).toBeTruthy();
	});

	it("offers New session and Files on a machine's heading", async () => {
		const router = renderSidebar();
		await link("build");
		fireEvent.contextMenu(screen.getByText("This host"));
		expect(items()).toEqual(["New session here", "Files"]);
		await userEvent.click(
			screen.getByRole("menuitem", { name: "New session here" }),
		);
		expect(router.state.location.href).toBe("/terminal/new?target=host");
	});

	it("reaches a machine's heading with the arrows and opens its menu from the keyboard", async () => {
		renderSidebar();
		(await link("build")).focus();
		await userEvent.keyboard("{ArrowUp}");
		expect(document.activeElement?.textContent).toBe("This host");
		await userEvent.keyboard("{Shift>}{F10}{/Shift}");
		expect(items()).toEqual(["New session here", "Files"]);
		await userEvent.keyboard("{Escape}");
		expect(document.activeElement?.textContent).toBe("This host");
		await userEvent.keyboard("{ArrowDown}");
		expect(document.activeElement).toBe(await link("build"));
	});

	it("offers no new session on a machine that is gone", async () => {
		mocks.targets.mockResolvedValue(TARGETS.slice(1));
		renderSidebar();
		await link("build");
		fireEvent.contextMenu(screen.getByText("This host"));
		await vi.waitFor(() =>
			expect(
				screen
					.getByRole("menuitem", { name: "New session here" })
					.getAttribute("aria-disabled"),
			).toBe("true"),
		);
	});

	it("offers a saved server its own entries too, its files among them", async () => {
		const router = renderSidebar();
		fireEvent.contextMenu(await link(`^${SRV.name}`));
		await screen.findByRole("menuitem", { name: "Test" });
		expect(items()).toEqual([
			"New session here",
			"Files",
			"Test",
			"Edit",
			"Sign-in",
			"Host key",
			"Remove",
		]);
		await userEvent.click(screen.getByRole("menuitem", { name: "Test" }));
		expect(mocks.test).toHaveBeenCalledWith({ id: SRV.id });
		fireEvent.contextMenu(await link(`^${SRV.name}`));
		await userEvent.click(
			await screen.findByRole("menuitem", { name: "Files" }),
		);
		await waitFor(() =>
			expect(router.state.location.href).toBe(`/files?server=${SRV.id}`),
		);
	});
});
