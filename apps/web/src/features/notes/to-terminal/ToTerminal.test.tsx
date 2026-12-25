import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	act,
	fireEvent,
	render,
	screen,
	waitFor,
} from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { takeFromNote } from "../../terminal/from-note";
import { NotesApiContext, trpcNotesApi } from "../queries";
import type { NotesTerminalApi } from "./api";
import { ToTerminal } from "./ToTerminal";

const go = vi.fn();
const toast = vi.fn();
vi.mock("@/components/ui/toast", () => ({ useToast: () => toast }));
vi.mock("@/components/shell/nav", () => ({ useGo: () => go }));
beforeEach(() => go.mockClear());

const session = (id: string, paneCommand: string | null, state = "running") =>
	({ id, name: `s ${id}`, target: "host", paneCommand, state }) as never;

function show(code: string, more: Partial<NotesTerminalApi> = {}) {
	const terminal: NotesTerminalApi = {
		available: async () => true,
		sessions: async () => [
			session("one", "bash"),
			session("two", "vim"),
			session("old", "zsh", "ended"),
		],
		targets: async () => [
			{ id: "host", label: "neo-host", kind: "host" },
			{ id: "off", label: "old-vm", kind: "vm", state: "stopped" },
		],
		create: vi.fn(async () => ({ id: "fresh" })),
		...more,
	};
	render(
		<QueryClientProvider client={new QueryClient()}>
			<NotesApiContext.Provider value={{ ...trpcNotesApi, terminal }}>
				<ToTerminal code={() => code} noteId="abcdefghijkl" page="Commands" />
			</NotesApiContext.Provider>
		</QueryClientProvider>,
	);
	return terminal;
}

const open = async () =>
	fireEvent.click(await screen.findByRole("button", { name: "To terminal" }));

it("asks which terminal and hands it the line", async () => {
	show("# restart\nuptime\n");
	await open();
	expect(await screen.findByText("uptime")).toBeTruthy();
	const busy = await screen.findByRole("button", { name: /s two/ });
	expect((busy as HTMLButtonElement).disabled).toBe(true);
	expect(screen.queryByRole("button", { name: /s old/ })).toBeNull();
	expect(screen.queryByRole("button", { name: /old-vm/ })).toBeNull();
	fireEvent.click(screen.getByRole("button", { name: /s one/ }));
	expect(go).toHaveBeenCalledWith("/terminal/one");
	expect(takeFromNote("one")).toEqual(
		expect.objectContaining({ line: "uptime", page: "Commands" }),
	);
});

it("asks which line of several, and opens a new terminal", async () => {
	const terminal = show("cd /srv\r\nls -l");
	await open();
	expect(await screen.findByText("Which line?")).toBeTruthy();
	fireEvent.click(screen.getByRole("radio", { name: "ls -l" }));
	fireEvent.click(await screen.findByRole("button", { name: /neo-host/ }));
	await waitFor(() => expect(go).toHaveBeenCalledWith("/terminal/fresh"));
	expect(terminal.create).toHaveBeenCalledWith("host");
	expect(takeFromNote("fresh")?.line).toBe("ls -l");
});

it("refuses what could run by itself, and asks no terminal", async () => {
	show("ls\u001b[201~\nrm x");
	await open();
	expect(await screen.findByText(/It holds a control character/)).toBeTruthy();
	expect(screen.queryByRole("button", { name: /s one/ })).toBeNull();
});

it("says so when the terminals cannot be listed", async () => {
	show("ls", {
		sessions: async () => Promise.reject(new Error("no")),
		targets: async () => Promise.reject(new Error("no")),
	});
	await open();
	expect(await screen.findByRole("alert")).toBeTruthy();
});

it("is not there without the Terminal", async () => {
	const available = vi.fn(async () => false);
	show("ls", { available });
	await waitFor(() => expect(available).toHaveBeenCalled());
	expect(screen.queryByRole("button")).toBeNull();
});

it("says where it cannot see what runs, and remembers that the owner chose it", async () => {
	show("ls", {
		sessions: async () => [session("srv", null)],
		targets: async () => [{ id: "c1", label: "web", kind: "container" }],
	});
	await open();
	const unknown = await screen.findByRole("button", { name: /s srv/ });
	expect(unknown.textContent).toContain("neod cannot see what runs there");
	expect(
		(await screen.findByRole("button", { name: /web/ })).textContent,
	).toContain("neod cannot see what runs there");
	fireEvent.click(unknown);
	expect(takeFromNote("srv")?.unseen).toBe(true);
});

it("says that nothing was put there when no terminal here takes it", async () => {
	show("ls");
	await open();
	const choice = await screen.findByRole("button", { name: /s one/ });
	vi.useFakeTimers();
	fireEvent.click(choice);
	await act(() => vi.advanceTimersByTimeAsync(9000));
	vi.useRealTimers();
	expect(toast).toHaveBeenCalledWith(
		"Nothing was put into the terminal",
		expect.objectContaining({ sub: "ls" }),
	);
	expect(takeFromNote("one")).toBeNull();
});
