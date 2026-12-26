import type { ProcessesOverviewEvent } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { BoxContext, type ShownBox } from "@/features/activity/box-context";
import { mockViewport } from "@/test/media";
import { proc, sample } from "./fixtures";
import { historyBar, historyTop, historyUser } from "./history-fixtures";
import { ProcessesTab } from "./ProcessesTab";

const BOX = "box-00000b02";
const VIEW: ShownBox = {
	box: BOX,
	name: "second-box",
	color: "violet",
	state: "live",
	since: null,
	lastAt: null,
	hostName: "neo-host",
};

const mocks = vi.hoisted(() => ({
	subscribe: vi.fn(),
	timeline: vi.fn(),
	top: vi.fn(),
	info: vi.fn(),
	system: vi.fn(),
	confirm: vi.fn(),
}));

vi.mock("@/components/shell/nav", () => ({
	NavLink: ({
		href,
		children,
		...props
	}: {
		href: string;
		children?: ReactNode;
	}) => (
		<a href={href} {...props}>
			{children}
		</a>
	),
}));
vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		processes: {
			overview: { subscribe: mocks.subscribe },
			timeline: { query: mocks.timeline },
			top: { query: mocks.top },
		},
		activity: { system: { query: mocks.system } },
		host: { info: { query: mocks.info } },
	},
}));
vi.mock("@/features/auth/ConfirmDialog", () => ({
	useConfirm: () => ({ requestConfirm: mocks.confirm }),
	useRetryAfterConfirm: () => (run: () => Promise<unknown>) => run(),
	ConfirmCancelledError: class extends Error {},
}));

type Handlers = { onData: (event: ProcessesOverviewEvent) => void };
let handlers: Handlers;

const HERE_ONLY = proc({ pid: 1, name: "local-only-daemon" });
const THERE = proc({
	pid: 2,
	name: "box-worker",
	cpuPct: 9,
	readBps: 1_200_000,
});

function tab(view: ShownBox | null, props: { away?: boolean } = {}) {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const tree = (at: ShownBox | null) => (
		<QueryClientProvider client={client}>
			<main>
				<BoxContext.Provider value={at}>
					<ProcessesTab {...props} />
				</BoxContext.Provider>
			</main>
		</QueryClientProvider>
	);
	const rendered = render(tree(view));
	return {
		...rendered,
		show: (at: ShownBox | null) => rendered.rerender(tree(at)),
	};
}

const emit = (event: ProcessesOverviewEvent) =>
	act(() => handlers.onData(event));
const parts = () => screen.getByRole("group", { name: "Part" });

beforeEach(() => {
	for (const m of Object.values(mocks)) m.mockReset();
	mockViewport(true);
	mocks.info.mockResolvedValue({ timeZone: "UTC" });
	mocks.system.mockResolvedValue(undefined);
	mocks.subscribe.mockImplementation((_input: unknown, h: Handlers) => {
		handlers = h;
		return { unsubscribe: () => {} };
	});
	mocks.timeline.mockImplementation(
		async (input: { from: number; to: number; step: number }) => ({
			start: input.from,
			bars: [
				historyBar(input.from, input.step, {
					// a box has no share counters
					shareSeconds: 0,
					diskBytes: 5_000_000,
				}),
			],
		}),
	);
	mocks.top.mockResolvedValue(
		historyTop({
			shareSeconds: 0,
			users: [historyUser("box-worker", { readBytes: 3_000_000_000 })],
		}),
	);
});

describe("the processes of a second box", () => {
	it("asks for them by the box's name and has no NAS part", async () => {
		tab(VIEW);
		await waitFor(() =>
			expect(mocks.subscribe).toHaveBeenLastCalledWith(
				{ view: "processes", box: BOX },
				expect.anything(),
			),
		);
		emit(sample([THERE], { shares: [], answer: { ...sample().answer } }));
		expect(
			within(parts())
				.getAllByRole("button")
				.map((b) => b.textContent),
		).toEqual(["Processes", "History"]);
		expect(screen.queryByText("Using the NAS")).toBeNull();
		const table = screen.getByRole("table", { name: "Processes" });
		expect(
			within(table).queryByRole("columnheader", { name: /NAS/ }),
		).toBeNull();
		expect(within(table).getAllByRole("columnheader")).toHaveLength(7);
		expect(
			screen
				.getByRole("searchbox", { name: "Search processes" })
				.getAttribute("placeholder"),
		).toBe("Search process, command, user or app…");
		expect(
			screen.getByText(
				/NAS shares are mounted on neo-host only, so this computer has no NAS part\./,
			),
		).toBeTruthy();
		expect(screen.queryByText(/open on the NAS/)).toBeNull();
	});

	it("opens a process without a word about open files", async () => {
		const user = userEvent.setup();
		tab(VIEW);
		await waitFor(() => expect(mocks.subscribe).toHaveBeenCalled());
		emit(sample([THERE], { shares: [] }));
		await user.click(screen.getByRole("button", { name: /box-worker/ }));
		const dialog = await screen.findByRole("dialog");
		expect(within(dialog).queryByText("Open on the NAS")).toBeNull();
		expect(dialog.textContent).not.toContain("NAS");
	});

	it("never shows this server's list as the box's", async () => {
		const view = tab(null);
		await waitFor(() => expect(mocks.subscribe).toHaveBeenCalled());
		expect(mocks.subscribe).toHaveBeenLastCalledWith(
			{ view: "processes" },
			expect.anything(),
		);
		emit(sample([HERE_ONLY]));
		expect(screen.getByText("local-only-daemon")).toBeTruthy();
		view.show(VIEW);
		expect(screen.queryByText("local-only-daemon")).toBeNull();
	});

	it("says in the server's words why the box gives no list", async () => {
		tab(VIEW);
		await waitFor(() => expect(mocks.subscribe).toHaveBeenCalled());
		emit({
			kind: "unavailable",
			message: "Update second-box to see its processes",
			answer: sample().answer,
			shares: [],
		});
		expect(
			screen.getByText("Update second-box to see its processes"),
		).toBeTruthy();
		expect(screen.queryByText(/The host did not answer/)).toBeNull();
	});

	it("keeps a history of its own: disk traffic and the biggest users, nothing of the NAS", async () => {
		const user = userEvent.setup();
		const { container } = tab(VIEW);
		await user.click(within(parts()).getByRole("button", { name: "History" }));
		await waitFor(() =>
			expect(mocks.timeline).toHaveBeenLastCalledWith(
				expect.objectContaining({ box: BOX }),
				expect.anything(),
			),
		);
		expect(mocks.top).toHaveBeenLastCalledWith(
			expect.objectContaining({ box: BOX }),
			expect.anything(),
		);
		expect(
			await screen.findByRole("group", {
				name: /^Disk traffic of second-box over time/,
			}),
		).toBeTruthy();
		expect(screen.getByText("Disk traffic of second-box, MB/s")).toBeTruthy();
		// one bar with disk traffic and no share counters is a measured bar, not a hole
		expect(container.querySelector(".prc-disk")).toBeTruthy();
		expect(container.querySelector(".prc-gap")).toBeNull();
		expect(screen.queryByRole("group", { name: "Chart shows" })).toBeNull();
		await screen.findByRole("table", { name: "Biggest users" });
		expect(screen.getByRole("status").textContent).toMatch(
			/these were the biggest users of second-box\./,
		);
		expect(
			screen.getByRole("table", { name: "Biggest users" }).textContent,
		).toContain("box-worker");
		expect(container.textContent).not.toContain("NAS");
		expect((await axe(container)).violations).toEqual([]);
	});

	it("away: only the saved history, no live list", async () => {
		tab({ ...VIEW, state: "away", since: 0 }, { away: true });
		expect(
			await screen.findByRole("group", { name: /^Disk traffic of second-box/ }),
		).toBeTruthy();
		expect(mocks.subscribe).not.toHaveBeenCalled();
		expect(screen.queryByRole("group", { name: "Part" })).toBeNull();
	});
});
