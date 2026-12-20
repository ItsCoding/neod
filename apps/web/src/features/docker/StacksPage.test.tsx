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
import { DockerLayout } from "./DockerLayout";
import { StacksPage } from "./StacksPage";
import { IMMICH, JELLYFIN, SEED_STACKS } from "./test-fixtures";

const mocks = vi.hoisted(() => ({
	list: vi.fn(),
	watch: vi.fn(),
	action: vi.fn(),
	features: vi.fn(),
	hostInfo: vi.fn(),
	containers: vi.fn(),
	images: vi.fn(),
	volumes: vi.fn(),
	networks: vi.fn(),
	tunnel: vi.fn(),
	hostnames: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		features: { list: { query: mocks.features } },
		host: { info: { query: mocks.hostInfo } },
		stacks: {
			list: { query: mocks.list },
			watch: { subscribe: mocks.watch },
			action: { mutate: mocks.action },
		},
		docker: {
			containers: { list: { query: mocks.containers } },
			images: { list: { query: mocks.images } },
			volumes: { list: { query: mocks.volumes } },
			networks: { list: { query: mocks.networks } },
		},
		cloudflare: {
			status: { query: mocks.tunnel },
			hostnames: { query: mocks.hostnames },
		},
	},
}));

type Observer = {
	onData: (event: unknown) => void;
	onError?: (error: unknown) => void;
};
let observer: Observer | undefined;

function renderPage(path = "/docker") {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	const root = createRootRoute({
		component: () => (
			<ToastProvider>
				<main>
					<DockerLayout>
						<StacksPage />
					</DockerLayout>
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

const rowOf = (name: string) =>
	screen
		.getByRole("table")
		.querySelector(`tbody tr[data-href="/docker/${name}"]`) as HTMLElement;

beforeEach(() => {
	observer = undefined;
	mocks.list.mockReset().mockResolvedValue(SEED_STACKS);
	mocks.features
		.mockReset()
		.mockResolvedValue(["docker", "docker.git", "docker.tunnel"]);
	mocks.hostInfo.mockReset().mockResolvedValue({ timeZone: "Europe/Berlin" });
	mocks.containers.mockReset().mockResolvedValue([]);
	mocks.images.mockReset().mockResolvedValue([]);
	mocks.volumes.mockReset().mockResolvedValue([]);
	mocks.networks.mockReset().mockResolvedValue([]);
	mocks.tunnel.mockReset().mockResolvedValue({
		tunnel: { state: "healthy" },
		zones: ["example.org"],
	});
	mocks.hostnames.mockReset().mockResolvedValue([]);
	mocks.action.mockReset().mockResolvedValue({ jobId: null });
	mocks.watch
		.mockReset()
		.mockImplementation((_input: unknown, next: Observer) => {
			observer = next;
			return { unsubscribe: () => {} };
		});
	mockViewport(true);
});

describe("StacksPage", () => {
	it("renders every stack with its state", async () => {
		renderPage();
		const table = await screen.findByRole("table");
		for (const name of [
			"jellyfin",
			"nextcloud",
			"vaultwarden",
			"immich",
			"tracker",
		])
			expect(within(table).getByText(name)).toBeTruthy();
		expect(within(rowOf("immich")).getByText("Stopped")).toBeTruthy();
		expect(within(rowOf("tracker")).getByText(/Restarting|Crash/)).toBeTruthy();
	});

	it("summarises the stacks in the header", async () => {
		renderPage();
		await screen.findByRole("table");
		expect(await screen.findByText(/5 stacks/)).toBeTruthy();
		expect(screen.getByText(/1 restarting/)).toBeTruthy();
	});

	it("shows the crash alert with a restart that calls stacks.action once", async () => {
		const user = userEvent.setup();
		renderPage();
		const alert = await screen.findByRole("region", {
			name: "Stack needs attention",
		});
		expect(within(alert).getByText("tracker is crash looping")).toBeTruthy();
		await user.click(within(alert).getByRole("button", { name: "Restart" }));
		expect(mocks.action).toHaveBeenCalledTimes(1);
		expect(mocks.action).toHaveBeenCalledWith(
			expect.objectContaining({ name: "tracker", action: "restart" }),
		);
	});

	it("a restart marks the stack busy at once, blocks a second click and ends in a toast that names it", async () => {
		const user = userEvent.setup();
		let finish: (value: { jobId: null }) => void = () => {};
		mocks.action.mockImplementation(
			() =>
				new Promise((resolve) => {
					finish = resolve;
				}),
		);
		renderPage();
		const alert = await screen.findByRole("region", {
			name: "Stack needs attention",
		});
		await user.click(within(alert).getByRole("button", { name: "Restart" }));
		expect(
			await within(rowOf("tracker")).findByText("Restarting…"),
		).toBeTruthy();
		const busy = within(alert).getByRole("button", { name: /Restarting/ });
		expect((busy as HTMLButtonElement).disabled).toBe(true);
		expect(mocks.action).toHaveBeenCalledTimes(1);
		await act(async () => finish({ jobId: null }));
		expect(await screen.findByText("tracker restarted")).toBeTruthy();
	});

	it("a refused stop puts the state back and says which stack could not be stopped", async () => {
		const user = userEvent.setup();
		mocks.action.mockRejectedValue(new Error("Docker did not answer"));
		renderPage();
		await screen.findByRole("table");
		await user.click(
			screen.getByRole("button", { name: "Actions for jellyfin" }),
		);
		await user.click(
			await screen.findByRole("menuitem", { name: "Stop stack" }),
		);
		expect(await screen.findByText("Could not stop jellyfin")).toBeTruthy();
		expect(screen.getByText("Docker did not answer")).toBeTruthy();
		expect(within(rowOf("jellyfin")).queryByText("Stopping…")).toBeNull();
		expect(within(rowOf("jellyfin")).getByText("Running")).toBeTruthy();
	});

	it("filters by status", async () => {
		const user = userEvent.setup();
		renderPage();
		await screen.findByRole("table");
		await user.click(screen.getByRole("button", { name: /^Stopped/ }));
		const table = screen.getByRole("table");
		expect(within(table).getByText("immich")).toBeTruthy();
		expect(within(table).queryByText("jellyfin")).toBeNull();
	});

	it("filters by tag and by search", async () => {
		const user = userEvent.setup();
		renderPage();
		await screen.findByRole("table");
		await user.click(screen.getByRole("button", { name: /^photos/ }));
		expect(within(screen.getByRole("table")).getByText("immich")).toBeTruthy();
		expect(within(screen.getByRole("table")).queryByText("tracker")).toBeNull();
		await user.click(
			within(screen.getByRole("group", { name: "Filter by tag" })).getByRole(
				"button",
				{ name: /^All/ },
			),
		);
		await user.type(
			screen.getByRole("searchbox", { name: "Search stacks" }),
			"cloud.example.org",
		);
		const table = screen.getByRole("table");
		expect(within(table).getByText("nextcloud")).toBeTruthy();
		expect(within(table).queryByText("jellyfin")).toBeNull();
	});

	it("an upsert event updates a row without a refetch", async () => {
		renderPage();
		await screen.findByRole("table");
		await act(async () => {
			observer?.onData({
				kind: "upsert",
				stack: { ...IMMICH, state: "running", containers: { up: 4, total: 4 } },
			});
		});
		expect(within(rowOf("immich")).getByText("Running")).toBeTruthy();
		expect(mocks.list).toHaveBeenCalledTimes(1);
	});

	it("a remove event drops the row, a snapshot replaces the list", async () => {
		renderPage();
		await screen.findByRole("table");
		await act(async () => {
			observer?.onData({ kind: "remove", name: "tracker" });
		});
		expect(screen.queryByText("tracker is crash looping")).toBeNull();
		await act(async () => {
			observer?.onData({ kind: "snapshot", stacks: [JELLYFIN] });
		});
		const table = screen.getByRole("table");
		expect(within(table).queryByText("nextcloud")).toBeNull();
		expect(within(table).getByText("jellyfin")).toBeTruthy();
	});

	it("an empty list offers the first stack", async () => {
		mocks.list.mockResolvedValue([]);
		renderPage();
		expect(await screen.findByText("No stacks yet")).toBeTruthy();
		expect(
			screen.getAllByRole("link", { name: "New stack" }).length,
		).toBeGreaterThan(0);
	});

	it("a failed list says so instead of showing no stacks", async () => {
		mocks.list.mockRejectedValue(new Error("The host did not answer."));
		renderPage();
		expect(await screen.findByText("Could not load the stacks")).toBeTruthy();
		expect(screen.queryByText("No stacks yet")).toBeNull();
	});

	it("hides the tunnel chip and Public addresses without docker.tunnel", async () => {
		mocks.features.mockResolvedValue(["docker"]);
		renderPage();
		await screen.findByRole("table");
		expect(
			screen.queryByRole("button", { name: "Public addresses" }),
		).toBeNull();
		expect(screen.queryByText(/Cloudflare Tunnel/)).toBeNull();
		expect(mocks.tunnel).not.toHaveBeenCalled();
	});

	it("shows the tunnel chip with docker.tunnel and opens the public URLs", async () => {
		const user = userEvent.setup();
		renderPage();
		await screen.findByRole("table");
		const [chip] = await screen.findAllByRole("button", {
			name: "Public addresses",
		});
		await user.click(chip as HTMLElement);
		expect(await screen.findByRole("dialog")).toBeTruthy();
	});

	const url = "/api/docker/stack-icon/x/store?v=1";
	const pictured = () =>
		mocks.list.mockResolvedValue([
			{ ...JELLYFIN, icon: { kind: "store", url } },
			{ ...IMMICH, icon: null },
		]);

	it("a row shows the stack's picture, one without shows none", async () => {
		pictured();
		renderPage();
		await screen.findByRole("table");
		expect(rowOf("jellyfin").querySelector("img")?.getAttribute("src")).toBe(
			url,
		);
		expect(rowOf("immich").querySelector("img")).toBeNull();
	});

	it("so does a card", async () => {
		mockViewport(false);
		pictured();
		renderPage();
		await screen.findByText("jellyfin");
		const images = [...document.querySelectorAll("article img")];
		expect(images.map((i) => i.getAttribute("src"))).toEqual([url]);
	});

	it("below 720 px cards render, no table", async () => {
		mockViewport(false);
		renderPage();
		expect(await screen.findByText("jellyfin")).toBeTruthy();
		expect(screen.queryByRole("table")).toBeNull();
	});

	it("announces a lost subscription", async () => {
		renderPage();
		await screen.findByRole("table");
		await act(async () => {
			observer?.onError?.(new Error("closed"));
		});
		expect(await screen.findByRole("status")).toBeTruthy();
	});

	it("shows an image update banner", async () => {
		mocks.images.mockResolvedValue([
			{
				repo: "nextcloud",
				tag: "29",
				usedBy: ["nextcloud"],
				update: { available: true },
			},
		]);
		renderPage();
		expect(await screen.findByText("1 image update available")).toBeTruthy();
	});

	it("has no accessibility violations on desktop", async () => {
		renderPage();
		await screen.findByRole("table");
		const results = await axe(document.body);
		expect(results.violations.map((v) => v.id)).toEqual([]);
	});

	it("has no accessibility violations on a phone", async () => {
		mockViewport(false);
		renderPage();
		await screen.findByText("jellyfin");
		const results = await axe(document.body);
		expect(results.violations.map((v) => v.id)).toEqual([]);
	});
});
