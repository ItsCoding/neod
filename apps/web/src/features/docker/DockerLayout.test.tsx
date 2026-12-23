import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ReactNode, useContext, useEffect } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { type AppHost, AppHostContext } from "@/features/native/app-host";
import {
	ScreenChromeProvider,
	type ScreenState,
	useScreenState,
} from "@/features/native/ScreenChrome";
import { mockViewport } from "@/test/media";
import { NoBuildContext } from "./boxes";
import { DockerLayout } from "./DockerLayout";
import { SEED_STACKS } from "./test-fixtures";

const mocks = vi.hoisted(() => ({
	list: vi.fn(),
	watch: vi.fn(),
	features: vi.fn(),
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
		stacks: {
			list: { query: mocks.list },
			watch: { subscribe: mocks.watch },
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

let screenState: ScreenState | null = null;
function Probe() {
	screenState = useScreenState();
	return null;
}

const host = (over: Partial<AppHost> = {}): AppHost => ({
	kind: "window",
	app: "docker",
	wide: true,
	visible: true,
	setImmersive: () => {},
	setBadge: () => {},
	back: () => {},
	...over,
});

/** A page that says it shows a box on which nothing can be built. */
function ShowsBox2() {
	const say = useContext(NoBuildContext);
	useEffect(() => say("box-2"), [say]);
	return null;
}

function renderLayout(
	path: string,
	appHost: AppHost | null,
	page: ReactNode = <p>the page</p>,
) {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const root = createRootRoute({
		component: () => (
			<ToastProvider>
				<AppHostContext.Provider value={appHost}>
					<ScreenChromeProvider>
						<Probe />
						<main>
							<DockerLayout>{page}</DockerLayout>
						</main>
					</ScreenChromeProvider>
				</AppHostContext.Provider>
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
}

beforeEach(() => {
	screenState = null;
	mocks.list.mockReset().mockResolvedValue(SEED_STACKS);
	mocks.watch.mockReset().mockImplementation(() => ({ unsubscribe: () => {} }));
	mocks.features
		.mockReset()
		.mockResolvedValue(["docker", "docker.git", "docker.tunnel"]);
	mocks.containers.mockReset().mockResolvedValue([{}, {}, {}]);
	mocks.images.mockReset().mockResolvedValue([]);
	mocks.volumes.mockReset().mockResolvedValue([]);
	mocks.networks.mockReset().mockResolvedValue([]);
	mocks.tunnel
		.mockReset()
		.mockResolvedValue({ tunnel: { name: "neo", state: "healthy" } });
	mocks.hostnames.mockReset().mockResolvedValue([]);
	mockViewport(true);
});

describe("DockerLayout outside the native shell (the classic layout)", () => {
	it("keeps the page header and the section pills", async () => {
		renderLayout("/docker", null);
		expect(
			await screen.findByRole("heading", { level: 1, name: "Docker" }),
		).toBeTruthy();
		expect(
			screen.getByRole("tablist", { name: "Docker sections" }),
		).toBeTruthy();
		expect(screen.getByText("the page")).toBeTruthy();
		expect(screen.getByRole("link", { name: "New stack" })).toBeTruthy();
	});

	it("declares no screen", async () => {
		renderLayout("/docker", null);
		await screen.findByText("the page");
		expect(screenState).toBeNull();
	});
});

describe("DockerLayout in a wide window", () => {
	it("draws no header and no section pills: the title bar and the sidebar have them", async () => {
		renderLayout("/docker", host());
		await screen.findByText("the page");
		expect(screen.queryByRole("heading", { level: 1 })).toBeNull();
		expect(
			screen.queryByRole("tablist", { name: "Docker sections" }),
		).toBeNull();
	});

	it("declares the title, the subtitle and New stack, Public addresses, Pull image on the Stacks root", async () => {
		renderLayout("/docker", host());
		await waitFor(() =>
			expect(screenState?.options.subtitle).toBe(
				"5 stacks · 3 containers · 1 restarting",
			),
		);
		expect(screenState?.options.title).toBe("Docker");
		expect(
			screenState?.options.actions?.map((a) => [
				a.id,
				a.label,
				a.href,
				a.primary,
			]),
		).toEqual([
			["new", "New stack", "/docker/new", true],
			["urls", "Public addresses", undefined, undefined],
			["pull", "Pull image", "/docker/images?pull=1", undefined],
		]);
	});

	it("adds From Dockerfile on the Images root", async () => {
		renderLayout("/docker/images", host());
		await waitFor(() => expect(screenState?.options.actions).toBeTruthy());
		expect(screenState?.options.actions?.map((a) => a.id)).toEqual([
			"new",
			"urls",
			"pull",
			"dockerfile",
		]);
		expect(
			screenState?.options.actions?.find((a) => a.id === "dockerfile")?.href,
		).toBe("/docker/images?dockerfile=1");
	});

	it("turns From Dockerfile off, with the box, while the page shows another box", async () => {
		renderLayout("/docker/images", host(), <ShowsBox2 />);
		await waitFor(() =>
			expect(
				screenState?.options.actions?.find((a) => a.id === "dockerfile"),
			).toMatchObject({
				label: "From Dockerfile (not on box-2 yet)",
				disabled: true,
			}),
		);
	});

	it("opens Public addresses from its title-bar action", async () => {
		const user = userEvent.setup();
		renderLayout("/docker", host());
		await waitFor(() => expect(screenState?.options.actions).toBeTruthy());
		expect(screen.queryByRole("dialog")).toBeNull();
		screenState?.select("urls");
		expect(await screen.findByRole("dialog")).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Done" }));
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
	});

	it("leaves out Public addresses without docker.tunnel", async () => {
		mocks.features.mockResolvedValue(["docker"]);
		renderLayout("/docker", host());
		await waitFor(() =>
			expect(screenState?.options.subtitle).toContain("5 stacks"),
		);
		await waitFor(() =>
			expect(screenState?.options.actions?.map((a) => a.id)).toEqual([
				"new",
				"pull",
			]),
		);
	});

	it("shows no tunnel chip: the sidebar has the tunnel", async () => {
		renderLayout("/docker", host());
		await screen.findByText("the page");
		await waitFor(() => expect(screenState?.options.actions).toBeTruthy());
		expect(
			screen.queryByRole("button", { name: "Public addresses" }),
		).toBeNull();
	});
});

describe("DockerLayout in a window under 640 px", () => {
	it("keeps the section pills, as there is no sidebar, and the tunnel chip on the Stacks root", async () => {
		renderLayout("/docker", host({ wide: false }));
		expect(
			await screen.findByRole("tablist", { name: "Docker sections" }),
		).toBeTruthy();
		expect(screen.queryByRole("heading", { level: 1 })).toBeNull();
		expect(
			await screen.findByRole("button", { name: "Public addresses" }),
		).toBeTruthy();
	});

	it("has no tunnel chip on the other roots", async () => {
		renderLayout("/docker/volumes", host({ wide: false }));
		await screen.findByRole("tablist", { name: "Docker sections" });
		expect(
			screen.queryByRole("button", { name: "Public addresses" }),
		).toBeNull();
	});
});

describe("DockerLayout on the phone", () => {
	it("leaves the section pills to the phone shell and keeps the tunnel chip on the Stacks root", async () => {
		mockViewport(false);
		renderLayout("/docker", host({ kind: "phone", wide: false }));
		expect(
			await screen.findByRole("button", { name: "Public addresses" }),
		).toBeTruthy();
		expect(
			screen.queryByRole("tablist", { name: "Docker sections" }),
		).toBeNull();
		expect(screen.queryByRole("heading", { level: 1 })).toBeNull();
	});
});
