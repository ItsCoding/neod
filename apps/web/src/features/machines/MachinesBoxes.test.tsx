import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { ToastProvider } from "@/components/ui/toast";
import {
	LOCAL,
	SECOND,
} from "@/features/settings/boxes/hardware/test-fixtures";
import { mockViewport } from "@/test/media";
import { MachinesPage } from "./MachinesPage";
import { CAPACITY, DEBIAN, HAOS, machine, WIN11 } from "./test-fixtures";

/** The machines list while a second box exists: the box chip, the filter, and the rows of a box that is away. */

const mocks = vi.hoisted(() => ({
	list: vi.fn(),
	capacity: vi.fn(),
	isoList: vi.fn(),
	features: vi.fn(),
	webList: vi.fn(),
	boxesList: vi.fn(),
	wake: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		machines: {
			list: { query: mocks.list },
			watch: { subscribe: () => ({ unsubscribe: () => {} }) },
			capacity: { query: mocks.capacity },
			power: { mutate: vi.fn() },
			statsLive: { subscribe: () => ({ unsubscribe: () => {} }) },
			webAddress: { list: { query: mocks.webList } },
		},
		boxes: {
			list: { query: mocks.boxesList },
			watch: { subscribe: () => ({ unsubscribe: () => {} }) },
			wake: { mutate: mocks.wake },
		},
		features: { list: { query: mocks.features } },
		iso: { list: { query: mocks.isoList } },
	},
}));

const ON_SECOND = [
	machine({ ...DEBIAN, box: "local" }),
	machine({ ...WIN11, box: SECOND.id }),
	machine({ ...HAOS, box: SECOND.id }),
];

function renderPage() {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	const root = createRootRoute({
		component: () => (
			<ToastProvider>
				<main>
					<MachinesPage />
				</main>
			</ToastProvider>
		),
	});
	const router = createRouter({
		routeTree: root,
		history: createMemoryHistory({ initialEntries: ["/machines"] }),
	});
	render(
		<QueryClientProvider client={queryClient}>
			<RouterProvider router={router} />
		</QueryClientProvider>,
	);
}

const rowOf = (name: string) =>
	screen
		.getByRole("table")
		.querySelector(`tbody tr[data-href="/machines/${name}"]`) as HTMLElement;

beforeEach(() => {
	mocks.list.mockReset().mockResolvedValue(ON_SECOND);
	mocks.capacity.mockReset().mockResolvedValue(CAPACITY);
	mocks.isoList.mockReset().mockResolvedValue([]);
	mocks.features.mockReset().mockResolvedValue(["machines", "settings"]);
	mocks.webList.mockReset().mockResolvedValue([]);
	mocks.boxesList.mockReset().mockResolvedValue([LOCAL, SECOND]);
	mocks.wake.mockReset().mockResolvedValue({ ok: true });
	mockViewport(true);
});

describe("the machines list with two boxes", () => {
	it("names the box of every machine with a chip", async () => {
		renderPage();
		await screen.findByText(WIN11.name);
		await waitFor(() =>
			expect(within(rowOf(WIN11.name)).getByText(SECOND.name)).toBeTruthy(),
		);
		expect(within(rowOf(DEBIAN.name)).getByText(LOCAL.name)).toBeTruthy();
	});

	it("filters by box, with the count of each", async () => {
		const user = userEvent.setup();
		renderPage();
		const group = await screen.findByRole("group", { name: "Filter by box" });
		const all = within(group).getByRole("button", { name: /All boxes/ });
		expect(all.getAttribute("aria-pressed")).toBe("true");
		await user.click(within(group).getByRole("button", { name: /box-2/ }));
		expect(screen.queryByText(DEBIAN.name)).toBeNull();
		expect(screen.getByText(WIN11.name)).toBeTruthy();
		expect(screen.getByText(HAOS.name)).toBeTruthy();
		await user.click(all);
		expect(screen.getByText(DEBIAN.name)).toBeTruthy();
	});

	it("greys the rows of a box that is offline, says why, and offers to wake it", async () => {
		const away = {
			...SECOND,
			link: "offline" as const,
			since: Date.now() - 36e5,
		};
		mocks.boxesList.mockResolvedValue([LOCAL, away]);
		mocks.list.mockResolvedValue([
			machine({ ...DEBIAN, box: "local" }),
			machine({ ...WIN11, box: SECOND.id, offline: true }),
		]);
		const user = userEvent.setup();
		renderPage();
		const banner = await screen.findByText(/box-2 has been offline since/);
		expect(banner.closest("[role=status],[role=alert],div")).toBeTruthy();
		const row = rowOf(WIN11.name);
		expect(row.hasAttribute("data-off")).toBe(true);
		expect(within(row).getAllByText(/offline/i).length).toBeGreaterThan(0);
		const more = within(row).getByRole("button", { name: /Actions for/ });
		expect(more.getAttribute("aria-disabled")).toBe("true");
		const reasonId = more.getAttribute("aria-describedby") ?? "";
		expect(document.getElementById(reasonId)?.textContent).toBe(
			"box-2 is offline.",
		);
		await user.click(screen.getByRole("button", { name: "Wake box-2" }));
		await waitFor(() =>
			expect(mocks.wake).toHaveBeenCalledWith({ id: SECOND.id }),
		);
	});

	it("shows nothing about boxes while there is only this one", async () => {
		mocks.boxesList.mockResolvedValue([LOCAL]);
		mocks.list.mockResolvedValue([DEBIAN, WIN11]);
		renderPage();
		await screen.findByText(WIN11.name);
		await waitFor(() => expect(mocks.boxesList).toHaveBeenCalled());
		expect(screen.queryByRole("group", { name: "Filter by box" })).toBeNull();
		expect(within(rowOf(DEBIAN.name)).queryByText(LOCAL.name)).toBeNull();
	});

	it("does not read the boxes where Settings is off", async () => {
		mocks.features.mockResolvedValue(["machines"]);
		renderPage();
		await screen.findByText(WIN11.name);
		expect(mocks.boxesList).not.toHaveBeenCalled();
		expect(screen.queryByRole("group", { name: "Filter by box" })).toBeNull();
	});

	it("has no accessibility violations", async () => {
		renderPage();
		await screen.findByRole("group", { name: "Filter by box" });
		const results = await axe(document.body);
		expect(results.violations.map((v) => v.id)).toEqual([]);
	});
});

describe("the machine cards on a phone with two boxes", () => {
	it("show the chip and a greyed card for an offline box", async () => {
		mockViewport(false);
		const away = {
			...SECOND,
			link: "offline" as const,
			since: Date.now() - 36e5,
		};
		mocks.boxesList.mockResolvedValue([LOCAL, away]);
		mocks.list.mockResolvedValue([
			machine({ ...DEBIAN, box: "local" }),
			machine({ ...WIN11, box: SECOND.id, offline: true }),
		]);
		renderPage();
		await screen.findByText(WIN11.name);
		await waitFor(() => expect(document.querySelector(".is-off")).toBeTruthy());
		expect(screen.getAllByText(SECOND.name).length).toBeGreaterThan(0);
	});
});
