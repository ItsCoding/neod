import type { ProcessesEvent, ProcessRow, ProcTopResult } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { confirmRequiredError, trpcError } from "@/test/errors";
import { mockViewport } from "@/test/media";
import { ProcessesTab } from "./index";

type Observer = {
	onData: (event: ProcessesEvent) => void;
	onError?: (error: unknown) => void;
	onConnectionStateChange?: (s: { state: string }) => void;
};
const mocks = vi.hoisted(() => ({ subscribe: vi.fn(), confirm: vi.fn() }));
const reauth = mocks.confirm;
vi.mock("@/lib/trpc", () => ({
	trpcClient: { processes: { live: { subscribe: mocks.subscribe } } },
}));
vi.mock("@/features/auth/ConfirmDialog", () => ({
	useConfirm: () => ({ requestConfirm: mocks.confirm }),
}));

const subs: Array<{
	input: { sort: string; limit: number };
	observer: Observer;
	unsubscribe: ReturnType<typeof vi.fn>;
}> = [];
const last = () => subs[subs.length - 1] as (typeof subs)[number];

const proc = (over: Partial<ProcessRow> & { pid: number }): ProcessRow => ({
	user: "root",
	name: `proc${over.pid}`,
	command: `/usr/bin/proc${over.pid} --flag`,
	cpuPct: 0,
	rssBytes: 1024 * 1024,
	scope: { kind: "host", name: "host" },
	...over,
});

const ROWS: ProcessRow[] = [
	proc({
		pid: 10,
		name: "qemu-system-x86",
		command: "/usr/bin/qemu-system-x86_64 -name guest=dev-debian-01",
		cpuPct: 61.5,
		rssBytes: 4 * 1e9,
		scope: { kind: "vm", name: "dev-debian-01" },
	}),
	proc({
		pid: 20,
		name: "postgres",
		user: "70",
		command: "postgres -c max_connections=100",
		cpuPct: 12.25,
		rssBytes: 300 * 1e6,
		scope: { kind: "container", name: "whoami/db" },
	}),
	proc({
		pid: 30,
		name: "node",
		user: "neo",
		command: "node main.js --password=[redacted]",
		cpuPct: 3,
		rssBytes: 200 * 1e6,
		scope: { kind: "unit", name: "neo.service" },
	}),
];

const top = (sort: "cpu" | "mem" = "cpu", rows = ROWS): ProcTopResult => ({
	sort,
	sampledAt: 1,
	windowMs: 400,
	cpuCount: 8,
	memTotalBytes: 32 * 1e9,
	totalProcesses: 211,
	truncated: false,
	processes: rows,
});

const send = (event: ProcessesEvent) =>
	act(() => {
		last().observer.onData(event);
	});

function renderTab() {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	return render(
		<QueryClientProvider client={queryClient}>
			<ProcessesTab />
		</QueryClientProvider>,
	);
}

const bodyRows = () =>
	within(screen.getByRole("table").querySelector("tbody") as HTMLElement)
		.getAllByRole("row")
		.map((r) => within(r).getAllByRole("cell")[0]?.textContent ?? "");

let visibility: "visible" | "hidden" = "visible";
beforeEach(() => {
	subs.length = 0;
	visibility = "visible";
	Object.defineProperty(document, "visibilityState", {
		configurable: true,
		get: () => visibility,
	});
	mocks.subscribe
		.mockReset()
		.mockImplementation(
			(input: { sort: string; limit: number }, observer: Observer) => {
				const unsubscribe = vi.fn();
				subs.push({ input, observer, unsubscribe });
				return { unsubscribe };
			},
		);
	mockViewport(true);
});

describe("ProcessesTab", () => {
	it("subscribes to the CPU ranking with the most rows and shows what it is waiting for", () => {
		renderTab();
		expect(subs).toHaveLength(1);
		expect(last().input).toEqual({ sort: "cpu", limit: 100 });
		expect(screen.getByText(/Reading the process list/)).toBeTruthy();
	});

	it("lists the processes with user, where they live, CPU, memory and number", () => {
		renderTab();
		send({ kind: "top", stale: false, top: top() });
		const table = screen.getByRole("table");
		for (const text of [
			"qemu-system-x86",
			"Machine",
			"dev-debian-01",
			"whoami/db",
			"Container",
			"neo.service",
			"Service",
			"61.5%",
			"12.3%",
			"4 GB",
			"300 MB",
			"node main.js --password=[redacted]",
		])
			expect(within(table).getByText(text), text).toBeTruthy();
		expect(screen.getByText(/3 busiest of 211 processes/)).toBeTruthy();
		expect(screen.getByText(/has 8\)/)).toBeTruthy();
	});

	it("is ranked by CPU first, and a click on a header sorts the listed rows", async () => {
		const user = userEvent.setup();
		renderTab();
		send({ kind: "top", stale: false, top: top() });
		expect(bodyRows()).toEqual(
			expect.arrayContaining([expect.stringContaining("qemu")]),
		);
		expect(bodyRows()[0]).toContain("qemu-system-x86");
		const cpu = screen.getByRole("columnheader", { name: /CPU/ });
		expect(cpu.getAttribute("aria-sort")).toBe("descending");
		await user.click(screen.getByRole("button", { name: /Process/ }));
		expect(bodyRows()[0]).toContain("node");
		expect(
			screen
				.getByRole("columnheader", { name: /Process/ })
				.getAttribute("aria-sort"),
		).toBe("ascending");
		await user.click(screen.getByRole("button", { name: /Process/ }));
		expect(bodyRows()[0]).toContain("qemu-system-x86");
		await user.click(screen.getByRole("button", { name: /Memory/ }));
		// the first click on a column sorts ascending: the smallest first
		expect(bodyRows()[0]).toContain("node");
		await user.click(screen.getByRole("button", { name: /Memory/ }));
		expect(bodyRows()[0]).toContain("qemu-system-x86");
		await user.click(screen.getByRole("button", { name: /User/ }));
		expect(bodyRows()[0]).toContain("postgres");
		await user.click(screen.getByRole("button", { name: /PID/ }));
		expect(bodyRows()[0]).toContain("qemu-system-x86");
	});

	it("choosing the memory ranking asks the server again and sorts by memory", async () => {
		const user = userEvent.setup();
		renderTab();
		send({ kind: "top", stale: false, top: top() });
		await user.click(screen.getByRole("button", { name: "Top by memory" }));
		expect(subs[0]?.unsubscribe).toHaveBeenCalled();
		expect(last().input).toEqual({ sort: "mem", limit: 100 });
		// the list of the old ranking is gone until the new one arrives
		expect(screen.queryByRole("table")).toBeNull();
		send({
			kind: "top",
			stale: false,
			top: top("mem", [ROWS[0] as ProcessRow, ROWS[1] as ProcessRow]),
		});
		expect(
			screen
				.getByRole("columnheader", { name: /Memory/ })
				.getAttribute("aria-sort"),
		).toBe("descending");
	});

	it("searches name, command, user and where, and clears", async () => {
		const user = userEvent.setup();
		renderTab();
		send({ kind: "top", stale: false, top: top() });
		const search = screen.getByRole("searchbox", { name: "Search processes" });
		await user.type(search, "whoami");
		expect(bodyRows()).toHaveLength(1);
		expect(bodyRows()[0]).toContain("postgres");
		await user.clear(search);
		await user.type(search, "neo");
		expect(bodyRows()[0]).toContain("node");
		await user.clear(search);
		await user.type(search, "30");
		expect(bodyRows()).toHaveLength(1);
		await user.clear(search);
		await user.type(search, "no such thing");
		expect(screen.getByText("No process matches")).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Clear search" }));
		expect(bodyRows()).toHaveLength(3);
	});

	it("says what to do when the helper cannot answer", () => {
		renderTab();
		send({
			kind: "unavailable",
			message:
				"neo-helper is not running (sudo systemctl status neo-helper.socket)",
		});
		expect(screen.getByText("The process list is not available")).toBeTruthy();
		expect(screen.getByText(/systemctl status neo-helper.socket/)).toBeTruthy();
		expect(screen.queryByRole("table")).toBeNull();
	});

	it("marks a list that is a few seconds old", () => {
		renderTab();
		send({ kind: "top", stale: true, top: top() });
		expect(screen.getByText("Showing the last list")).toBeTruthy();
		expect(screen.getByRole("table")).toBeTruthy();
		send({ kind: "top", stale: false, top: top() });
		expect(screen.queryByText("Showing the last list")).toBeNull();
	});

	it("asks again at once when the lease ends, and keeps showing the list", () => {
		renderTab();
		send({ kind: "top", stale: false, top: top() });
		send({ kind: "lease-ended" });
		expect(subs).toHaveLength(2);
		expect(subs[0]?.unsubscribe).toHaveBeenCalled();
		expect(last().input).toEqual({ sort: "cpu", limit: 100 });
		expect(screen.getByRole("table")).toBeTruthy();
	});

	it("opens no subscription while the page is hidden, and one when it is shown", () => {
		visibility = "hidden";
		renderTab();
		expect(subs).toHaveLength(0);
		visibility = "visible";
		act(() => {
			document.dispatchEvent(new Event("visibilitychange"));
		});
		expect(subs).toHaveLength(1);
		visibility = "hidden";
		act(() => {
			document.dispatchEvent(new Event("visibilitychange"));
		});
		expect(subs[0]?.unsubscribe).toHaveBeenCalled();
	});

	it("closes the subscription when the tab goes away", () => {
		const view = renderTab();
		view.unmount();
		expect(subs[0]?.unsubscribe).toHaveBeenCalled();
	});

	it("tells the owner when the connection dropped, and a server error retries later", () => {
		vi.useFakeTimers();
		try {
			renderTab();
			send({ kind: "top", stale: false, top: top() });
			act(() => {
				last().observer.onConnectionStateChange?.({ state: "connecting" });
			});
			expect(screen.getByText("Reconnecting")).toBeTruthy();
			send({ kind: "top", stale: false, top: top() });
			expect(screen.queryByText("Reconnecting")).toBeNull();
			act(() => {
				last().observer.onError?.(new Error("closed"));
			});
			expect(screen.getByText("Reconnecting")).toBeTruthy();
			act(() => {
				vi.advanceTimersByTime(5100);
			});
			expect(subs).toHaveLength(2);
		} finally {
			vi.useRealTimers();
		}
	});

	it("asks for the 12 h sign-in when the server wants it, then subscribes again", async () => {
		reauth.mockResolvedValue(undefined);
		renderTab();
		await act(async () => {
			last().observer.onError?.(confirmRequiredError());
		});
		expect(reauth).toHaveBeenCalledTimes(1);
		expect(subs).toHaveLength(2);
		send({ kind: "top", stale: false, top: top() });
		expect(screen.getByRole("table")).toBeTruthy();
	});

	it("says so when the sign-in is not confirmed, and Try again asks once more", async () => {
		const user = userEvent.setup();
		reauth.mockRejectedValueOnce(new Error("cancelled"));
		renderTab();
		await act(async () => {
			last().observer.onError?.(confirmRequiredError());
		});
		expect(screen.getByText("The process list was not opened")).toBeTruthy();
		expect(screen.getByText(/Confirm your sign-in/)).toBeTruthy();
		expect(subs).toHaveLength(1);
		reauth.mockResolvedValue(undefined);
		await user.click(screen.getByRole("button", { name: "Try again" }));
		expect(subs).toHaveLength(2);
		expect(subs[0]?.unsubscribe).toHaveBeenCalled();
	});

	it("shows the server's refusal in its own words and does not retry on a timer", () => {
		vi.useFakeTimers();
		try {
			renderTab();
			act(() => {
				last().observer.onError?.(
					trpcError(
						"Too many process lists are open. Close one and try again.",
						"UNAVAILABLE",
					),
				);
			});
			expect(screen.getByText(/Too many process lists are open/)).toBeTruthy();
			expect(screen.queryByText("Reconnecting")).toBeNull();
			act(() => {
				vi.advanceTimersByTime(60_000);
			});
			expect(subs).toHaveLength(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it("shows rows as a list on a phone, with the command under the name", () => {
		mockViewport(false);
		renderTab();
		send({ kind: "top", stale: false, top: top() });
		expect(screen.queryByRole("table")).toBeNull();
		expect(screen.getByText("qemu-system-x86")).toBeTruthy();
		expect(screen.getByText(/qemu-system-x86_64 -name guest/)).toBeTruthy();
		expect(screen.getByText("61.5%")).toBeTruthy();
	});

	it("has no accessibility violations, as a table or as a list", async () => {
		const view = renderTab();
		send({ kind: "top", stale: false, top: top() });
		const desktop = await axe(view.container);
		expect(desktop.violations.map((v) => v.id)).toEqual([]);
		view.unmount();
		mockViewport(false);
		const phone = renderTab();
		send({ kind: "top", stale: false, top: top() });
		const small = await axe(phone.container);
		expect(small.violations.map((v) => v.id)).toEqual([]);
	});
});
