import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { ToastProvider } from "@/components/ui/toast";
import { mockViewport } from "@/test/media";
import { MachinesPage } from "./MachinesPage";
import {
	CAPACITY,
	DEBIAN,
	ISO_IMAGES,
	machine,
	SEED_MACHINES,
	WIN11,
} from "./test-fixtures";

const mocks = vi.hoisted(() => ({
	list: vi.fn(),
	watch: vi.fn(),
	capacity: vi.fn(),
	isoList: vi.fn(),
	power: vi.fn(),
	statsLive: vi.fn(),
	features: vi.fn(),
	webList: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		machines: {
			list: { query: mocks.list },
			watch: { subscribe: mocks.watch },
			capacity: { query: mocks.capacity },
			power: { mutate: mocks.power },
			statsLive: { subscribe: mocks.statsLive },
			webAddress: { list: { query: mocks.webList } },
		},
		features: { list: { query: mocks.features } },
		iso: { list: { query: mocks.isoList } },
	},
}));

type Observer = {
	onData: (event: unknown) => void;
	onError?: (error: unknown) => void;
};
let observer: Observer | undefined;

function renderPage(path = "/machines") {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	const root = createRootRoute({
		// The app shell supplies the <main> landmark around every page.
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
		history: createMemoryHistory({ initialEntries: [path] }),
	});
	render(
		<QueryClientProvider client={queryClient}>
			<RouterProvider router={router} />
		</QueryClientProvider>,
	);
	return queryClient;
}

/** The row of a machine in the desktop table. */
const rowOf = (name: string) =>
	screen
		.getByRole("table")
		.querySelector(`tbody tr[data-href="/machines/${name}"]`) as HTMLElement;

beforeEach(() => {
	observer = undefined;
	mocks.list.mockReset().mockResolvedValue(SEED_MACHINES);
	mocks.capacity.mockReset().mockResolvedValue(CAPACITY);
	mocks.isoList.mockReset().mockResolvedValue(ISO_IMAGES);
	mocks.power.mockReset().mockResolvedValue({ ok: true });
	mocks.features.mockReset().mockResolvedValue(["machines"]);
	mocks.webList.mockReset().mockResolvedValue([]);
	mocks.statsLive.mockReset().mockImplementation(() => ({
		unsubscribe: () => {},
	}));
	mocks.watch
		.mockReset()
		.mockImplementation((_input: unknown, next: Observer) => {
			observer = next;
			return { unsubscribe: () => {} };
		});
	mockViewport(true);
});

describe("MachinesPage", () => {
	it("marks a machine that has a web address with a link to it, only with the features on", async () => {
		mocks.features.mockResolvedValue([
			"machines",
			"gateway",
			"machines.web-address",
		]);
		mocks.webList.mockResolvedValue([
			{
				name: "dev-debian-01",
				label: "dev",
				port: 3000,
				scheme: "http",
				tlsInsecure: false,
				ip: "10.0.0.41",
				url: "https://dev.lab.example.org",
				ipMismatch: null,
			},
		]);
		renderPage();
		// two queries in a row (features, then the list): allow for a loaded machine
		const link = await screen.findByRole(
			"link",
			{ name: "Open https://dev.lab.example.org" },
			{ timeout: 5000 },
		);
		expect(link.getAttribute("href")).toBe("https://dev.lab.example.org");
		expect(
			within(rowOf("dev-debian-01")).getByRole("link", { name: /Open https/ }),
		).toBeTruthy();
		expect(
			within(rowOf("win11-desktop")).queryByRole("link", {
				name: /Open https/,
			}),
		).toBeNull();
	});

	it("shows no web address links and asks nothing without the features", async () => {
		renderPage();
		await screen.findByRole("table");
		expect(mocks.webList).not.toHaveBeenCalled();
	});

	it("renders the three seed machines with their states", async () => {
		renderPage();
		const table = await screen.findByRole("table");
		expect(within(table).getByText("dev-debian-01")).toBeTruthy();
		expect(within(table).getByText("win11-desktop")).toBeTruthy();
		expect(within(table).getByText("haos")).toBeTruthy();
		expect(within(table).getAllByText("Running")).toHaveLength(2);
		expect(within(table).getByText("Stopped")).toBeTruthy();
	});

	it("lists running machines first, each group by name", async () => {
		mocks.list.mockResolvedValue([
			machine({ id: "a", name: "aaa-stopped", state: "stopped" }),
			...SEED_MACHINES,
		]);
		renderPage();
		const table = await screen.findByRole("table");
		const order = [...table.querySelectorAll("tbody tr[data-href]")].map((r) =>
			r.getAttribute("data-href"),
		);
		expect(order).toEqual([
			"/machines/dev-debian-01",
			"/machines/win11-desktop",
			"/machines/aaa-stopped",
			"/machines/haos",
		]);
	});

	it("filter Running shows two", async () => {
		const user = userEvent.setup();
		renderPage();
		await screen.findByRole("table");
		await user.click(screen.getByRole("button", { name: /^Running/ }));
		const table = screen.getByRole("table");
		expect(within(table).queryByText("haos")).toBeNull();
		expect(within(table).getByText("dev-debian-01")).toBeTruthy();
		expect(within(table).getByText("win11-desktop")).toBeTruthy();
	});

	it("search by IP finds win11-desktop", async () => {
		const user = userEvent.setup();
		renderPage();
		await screen.findByRole("table");
		await user.type(
			screen.getByRole("searchbox", { name: "Search machines" }),
			"10.0.0.42",
		);
		const table = screen.getByRole("table");
		expect(within(table).getByText("win11-desktop")).toBeTruthy();
		expect(within(table).queryByText("dev-debian-01")).toBeNull();
	});

	it("force off asks for confirmation and calls power once with forceOff", async () => {
		const user = userEvent.setup();
		renderPage();
		await screen.findByRole("table");
		await user.click(
			screen.getByRole("button", { name: "Actions for win11-desktop" }),
		);
		await user.click(
			await screen.findByRole("menuitem", { name: /Force off/ }),
		);
		expect(
			await screen.findByRole("heading", { name: "Force off win11-desktop?" }),
		).toBeTruthy();
		expect(mocks.power).not.toHaveBeenCalled();
		await user.click(screen.getByRole("button", { name: "Force off machine" }));
		expect(mocks.power).toHaveBeenCalledTimes(1);
		expect(mocks.power).toHaveBeenCalledWith(
			expect.objectContaining({ name: "win11-desktop", action: "forceOff" }),
		);
	});

	it("a busy machine shows its op and no power buttons", async () => {
		mocks.list.mockResolvedValue([
			DEBIAN,
			{ ...WIN11, busy: { op: "reboot", since: Date.now() } },
		]);
		renderPage();
		const row = await screen.findByText("win11-desktop");
		expect(
			within(row.closest("tr") as HTMLElement).getByText(/Restarting/),
		).toBeTruthy();
		expect(
			screen.queryByRole("button", { name: "Shut down win11-desktop" }),
		).toBeNull();
		expect(
			screen.queryByRole("button", { name: "Actions for win11-desktop" }),
		).toBeNull();
	});

	it("an upsert event updates a row without refetch", async () => {
		renderPage();
		await screen.findByRole("table");
		await act(async () => {
			observer?.onData({
				kind: "upsert",
				machine: { ...WIN11, state: "paused", pausedReason: "user" },
			});
		});
		expect(within(rowOf("win11-desktop")).getByText("Paused")).toBeTruthy();
		expect(mocks.list).toHaveBeenCalledTimes(1);
	});

	it("a reconnect snapshot replaces removed machines", async () => {
		renderPage();
		await screen.findByRole("table");
		await act(async () => {
			observer?.onData({ kind: "snapshot", machines: [DEBIAN] });
		});
		const table = screen.getByRole("table");
		expect(within(table).queryByText("haos")).toBeNull();
		expect(within(table).queryByText("win11-desktop")).toBeNull();
		expect(within(table).getByText("dev-debian-01")).toBeTruthy();
	});

	it("capacity card says Room for ... from HostCapacity", async () => {
		renderPage();
		expect(
			await screen.findByText("Room for one more medium machine"),
		).toBeTruthy();
	});

	it("below 720 px cards render, no table", async () => {
		mockViewport(false);
		renderPage();
		expect(await screen.findByText("dev-debian-01")).toBeTruthy();
		expect(screen.queryByRole("table")).toBeNull();
	});

	it("a failed list says so instead of showing no machines", async () => {
		mocks.list.mockRejectedValue(new Error("The host did not answer."));
		renderPage();
		expect(await screen.findByText("Could not load the machines")).toBeTruthy();
		expect(screen.queryByText("No machines yet")).toBeNull();
	});

	it("has no accessibility violations", async () => {
		renderPage();
		await screen.findByRole("table");
		const results = await axe(document.body);
		expect(results.violations.map((v) => v.id)).toEqual([]);
	});

	it("shows a machine that arrives through the watch subscription", async () => {
		mocks.list.mockResolvedValue([]);
		renderPage();
		expect(await screen.findByText("No machines yet")).toBeTruthy();
		await act(async () => {
			observer?.onData({
				kind: "upsert",
				machine: machine({ name: "new-one" }),
			});
		});
		expect(await screen.findByText("new-one")).toBeTruthy();
	});
});

describe("MachinesPage polish (2c.4)", () => {
	const DAY = 86_400_000;

	it("ran 2 d ago for a stopped machine", async () => {
		mocks.list.mockResolvedValue([
			DEBIAN,
			machine({ name: "haos", stoppedAt: Date.now() - 2 * DAY }),
			machine({ name: "never-known", stoppedAt: null }),
		]);
		renderPage();
		await screen.findByRole("table");
		expect(within(rowOf("haos")).getByText("Ran 2 d ago")).toBeTruthy();
		// no value: a dash in the table (the uptime column), never an invented time
		expect(within(rowOf("never-known")).queryByText(/Ran /)).toBeNull();
	});

	it("the phone card says when a stopped machine ran, or Stopped when unknown", async () => {
		mockViewport(false);
		mocks.list.mockResolvedValue([
			DEBIAN,
			machine({ name: "haos", stoppedAt: Date.now() - 2 * DAY }),
			machine({ name: "never-known", stoppedAt: null }),
		]);
		renderPage();
		await screen.findByText("haos");
		expect(screen.getByText("Ran 2 d ago")).toBeTruthy();
		const unknown = (await screen.findByText("never-known")).closest(
			"article",
		) as HTMLElement;
		expect(unknown.querySelector(".mch-mc-sp")?.textContent).toBe("Stopped");
	});

	it("the phone card of a running machine labels the CPU number", async () => {
		mockViewport(false);
		mocks.list.mockResolvedValue([
			{ ...DEBIAN, state: "running", cpuPercent: 8.4 },
		]);
		renderPage();
		const card = (await screen.findByText("dev-debian-01")).closest(
			"article",
		) as HTMLElement;
		expect(within(card).getByText("8% CPU")).toBeTruthy();
	});

	it("the desktop CPU cell stays a bare percentage", async () => {
		mocks.list.mockResolvedValue([
			{ ...DEBIAN, state: "running", cpuPercent: 8.4 },
		]);
		renderPage();
		await screen.findByRole("table");
		expect(within(rowOf("dev-debian-01")).getByText("8%")).toBeTruthy();
	});
});
