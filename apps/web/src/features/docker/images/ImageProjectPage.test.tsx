import type { ImageBuild, ImageProject } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { createFakeFs } from "@/features/files/test-fixtures";
import { type AppHost, AppHostContext } from "@/features/native/app-host";
import { keptApp } from "@/test/kept-app";
import { ImageProjectPage } from "./ImageProjectPage";

const fake = createFakeFs();
const mocks = vi.hoisted(() => ({
	home: vi.fn(),
	list: vi.fn(),
	stat: vi.fn(),
	read: vi.fn(),
	get: vi.fn(),
	builds: vi.fn(),
	build: vi.fn(),
	useAsLatest: vi.fn(),
	apps: vi.fn(),
	appSettings: vi.fn(),
	offloadNow: vi.fn(),
	loadBack: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		auth: { confirm: { mutate: vi.fn() } },
		totp: { status: { query: vi.fn() } },
		files: {
			home: { query: mocks.home },
			list: { query: mocks.list },
			stat: { query: mocks.stat },
			read: { query: mocks.read },
		},
		apps: {
			list: { query: mocks.apps },
			settings: { get: { query: mocks.appSettings } },
			offloadNow: { mutate: mocks.offloadNow },
			loadBack: { mutate: mocks.loadBack },
		},
		imageProjects: {
			get: { query: mocks.get },
			builds: { query: mocks.builds },
			build: { mutate: mocks.build },
			useAsLatest: { mutate: mocks.useAsLatest },
		},
		// a build's log follows its job
		jobs: {
			watch: { subscribe: () => ({ unsubscribe: () => {} }) },
			logTail: { subscribe: () => ({ unsubscribe: () => {} }) },
		},
	},
}));

const PROJECT: ImageProject = {
	id: "p1",
	name: "hello",
	dockerfile: "Dockerfile",
	buildArgs: {},
	createdAt: 1,
	updatedAt: 1,
	latest: { number: 2, imageId: "sha256:bbbbbbbbbbbbbbbb" },
	baseImage: null,
	staleStacks: [],
};

const build = (number: number, over: Partial<ImageBuild> = {}): ImageBuild => ({
	id: `b${number}`,
	number,
	state: "succeeded",
	startedAt: Date.now() - 120_000,
	finishedAt: Date.now() - 60_000,
	imageId: `sha256:${String(number).repeat(16)}`,
	sizeBytes: 80 * 1e6,
	jobId: `job-${number}`,
	error: null,
	isLatest: false,
	filesNote: null,
	...over,
});
const BUILDS = [build(2, { isLatest: true }), build(1)];

beforeEach(() => {
	vi.clearAllMocks();
	fake.seed();
	for (const dir of ["/srv", "/srv/stacks", "/srv/stacks/.images"])
		fake.nodes.set(dir, { type: "dir" });
	fake.nodes.set("/srv/stacks/.images/hello", { type: "dir" });
	fake.nodes.set("/srv/stacks/.images/hello/Dockerfile", {
		type: "file",
		content: "FROM debian:13-slim\n",
	});
	mocks.home.mockImplementation(async () => {
		const home = fake.home();
		return {
			...home,
			places: home.places.map((p) =>
				p.id === "stacks" ? { ...p, available: true } : p,
			),
		};
	});
	mocks.list.mockImplementation(fake.calls.list);
	mocks.stat.mockImplementation(fake.calls.stat);
	mocks.get.mockResolvedValue(PROJECT);
	mocks.builds.mockResolvedValue(BUILDS);
	mocks.build.mockResolvedValue(build(3, { state: "queued" }));
	mocks.useAsLatest.mockResolvedValue(PROJECT);
	mocks.apps.mockResolvedValue([]);
	mocks.appSettings.mockResolvedValue({
		root: null,
		offload: { share: "nas-apps", days: 7 },
	});
});

function renderPage(
	tab: "files" | "builds" | "settings" = "files",
	host: AppHost | null = null,
	wrapper?: (props: { children: ReactNode }) => ReactNode,
) {
	const root = createRootRoute({
		component: () => (
			<ToastProvider>
				<ConfirmProvider>
					<main>
						<ImageProjectPage name="hello" tab={tab} />
					</main>
				</ConfirmProvider>
			</ToastProvider>
		),
	});
	const router = createRouter({
		routeTree: root,
		history: createMemoryHistory({ initialEntries: ["/"] }),
	});
	return render(
		<QueryClientProvider
			client={
				new QueryClient({
					defaultOptions: { queries: { retry: false } },
				})
			}
		>
			<AppHostContext.Provider value={host}>
				<RouterProvider router={router} />
			</AppHostContext.Provider>
		</QueryClientProvider>,
		{ wrapper },
	);
}

describe("the image project page", () => {
	it("has the Files, Builds and Settings tabs", async () => {
		renderPage();
		const tabs = await screen.findAllByRole("tab");
		expect(tabs.map((t) => t.textContent)).toEqual([
			"Files",
			"Builds",
			"Settings",
		]);
	});

	it("keeps its phone app mounted while the editor holds unsaved text", async () => {
		const user = userEvent.setup();
		const { Kept, held } = keptApp();
		mocks.read.mockResolvedValue({
			kind: "text",
			content: "FROM debian:13-slim\n",
			token: "1:1",
			size: 20,
			mtime: 1,
			mode: 0o644,
		});
		renderPage("files", null, Kept);
		await user.dblClick(await screen.findByRole("row", { name: "Dockerfile" }));
		const editor = await screen.findByRole("textbox", {
			name: "Contents of Dockerfile",
		});
		expect(held()).toBe(false);
		await user.type(editor, "x");
		expect(held()).toBe(true);
	});

	it("the Files tab is the file browser locked to the project's folder", async () => {
		renderPage("files");
		await screen.findByRole("row", { name: "Dockerfile" });
		expect(mocks.list).toHaveBeenCalledWith({
			path: "/srv/stacks/.images/hello",
		});
		const path = within(screen.getByRole("navigation", { name: "Path" }));
		expect(path.getAllByRole("button").map((b) => b.textContent)).toEqual([
			"hello",
		]);
	});

	it("names the tag that follows the latest build in the header", async () => {
		renderPage();
		expect(await screen.findByText("local/hello:latest")).toBeTruthy();
	});

	it("Builds lists the builds with the latest marked, and Use as latest only on an older build", async () => {
		renderPage("builds");
		const newest = await screen.findByRole("row", { name: /#2/ });
		expect(within(newest).getByText("latest")).toBeTruthy();
		expect(
			within(newest).queryByRole("button", { name: /Use as latest/ }),
		).toBeNull();
		const older = screen.getByRole("row", { name: /#1/ });
		expect(within(older).queryByText("latest")).toBeNull();
	});

	it("Use as latest points the tag at that build's number", async () => {
		const user = userEvent.setup();
		renderPage("builds");
		const older = await screen.findByRole("row", { name: /#1/ });
		await user.click(
			within(older).getByRole("button", { name: "Use as latest" }),
		);
		await waitFor(() =>
			expect(mocks.useAsLatest).toHaveBeenCalledWith({
				name: "hello",
				number: 1,
			}),
		);
	});

	it("Build queues a build", async () => {
		const user = userEvent.setup();
		renderPage("builds");
		await user.click(await screen.findByRole("button", { name: "Build" }));
		await waitFor(() =>
			expect(mocks.build).toHaveBeenCalledWith({ name: "hello" }),
		);
	});

	it("tells that the base image has a newer version here", async () => {
		mocks.get.mockResolvedValue({
			...PROJECT,
			baseImage: { ref: "debian:13-slim", updateAvailable: true },
		});
		renderPage();
		expect(
			await screen.findByText("Base image updated, rebuild available"),
		).toBeTruthy();
	});

	it("says how many stacks run an older build and offers to redeploy them", async () => {
		mocks.get.mockResolvedValue({ ...PROJECT, staleStacks: ["shop"] });
		renderPage();
		expect(await screen.findByText("1 stack runs an older build")).toBeTruthy();
		expect(
			screen.getByRole("button", { name: "Redeploy 1 stack" }),
		).toBeTruthy();
	});

	it("uses the plural for several stacks", async () => {
		mocks.get.mockResolvedValue({ ...PROJECT, staleStacks: ["shop", "blog"] });
		renderPage();
		expect(await screen.findByText("2 stacks run an older build")).toBeTruthy();
		expect(
			screen.getByRole("button", { name: "Redeploy 2 stacks" }),
		).toBeTruthy();
	});

	it("shows no banner when everything is current", async () => {
		renderPage();
		await screen.findByText("local/hello:latest");
		expect(screen.queryByText(/older build/)).toBeNull();
		expect(screen.queryByText(/Base image updated/)).toBeNull();
	});
});

describe("the image project as a screen with a hero", () => {
	const WINDOW: AppHost = {
		kind: "window",
		app: "docker",
		wide: true,
		visible: true,
		setImmersive: () => {},
		setBadge: () => {},
		back: () => {},
	};
	const heroOf = async () =>
		(await screen.findByRole("heading", { level: 1 })).closest(
			".hero",
		) as HTMLElement;

	it("names the project with its latest build and the tag that follows it", async () => {
		renderPage("files", WINDOW);
		const hero = await heroOf();
		expect(within(hero).getByRole("heading", { level: 1 }).textContent).toBe(
			"hello",
		);
		expect(hero.querySelector(".hero-lead .tile")).not.toBeNull();
		expect(hero.querySelector(".hero-badges")?.textContent).toBe("Build #2");
		expect(hero.querySelector(".hero-sub")?.textContent).toBe(
			"local/hello:latest",
		);
	});

	it("says a project that was never built", async () => {
		mocks.get.mockResolvedValue({ ...PROJECT, latest: null });
		renderPage("files", WINDOW);
		const hero = await heroOf();
		expect(hero.querySelector(".hero-badges")?.textContent).toBe(
			"Not built yet",
		);
	});

	it("links back up to the images on a window, and leaves it to the navigation bar on a phone", async () => {
		renderPage("files", WINDOW);
		expect(
			within(await heroOf())
				.getByRole("link", { name: "Images" })
				.getAttribute("href"),
		).toBe("/docker/images");
	});

	it("draws no back link on the phone", async () => {
		renderPage("files", { ...WINDOW, kind: "phone", wide: false });
		expect(
			within(await heroOf()).queryByRole("link", { name: "Images" }),
		).toBeNull();
	});

	it("has Build as its primary action on the Files tab, and it queues a build", async () => {
		const user = userEvent.setup();
		renderPage("files", WINDOW);
		const hero = await heroOf();
		await user.click(within(hero).getByRole("button", { name: "Build" }));
		await waitFor(() =>
			expect(mocks.build).toHaveBeenCalledWith({ name: "hello" }),
		);
	});

	it("has Build on the Settings tab too", async () => {
		renderPage("settings", WINDOW);
		const hero = await heroOf();
		expect(within(hero).getByRole("button", { name: "Build" })).toBeTruthy();
	});

	it("leaves Build to the Builds tab, which shows the log of the build: one Build button", async () => {
		renderPage("builds", WINDOW);
		await screen.findByRole("row", { name: /#2/ });
		expect(screen.getAllByRole("button", { name: "Build" })).toHaveLength(1);
		expect(
			within(await heroOf()).queryByRole("button", { name: "Build" }),
		).toBeNull();
	});

	it("keeps the notices of a stale base image and of stacks on an older build", async () => {
		mocks.get.mockResolvedValue({
			...PROJECT,
			baseImage: { ref: "debian:13-slim", updateAvailable: true },
			staleStacks: ["shop"],
		});
		renderPage("files", WINDOW);
		await heroOf();
		expect(
			await screen.findByText("Base image updated, rebuild available"),
		).toBeTruthy();
		expect(screen.getByText("1 stack runs an older build")).toBeTruthy();
	});
});

/** "Offload now" asks first, naming the share and what is removed; this answers yes. */
async function confirmOffload(user: ReturnType<typeof userEvent.setup>) {
	const dialog = await screen.findByRole("dialog");
	expect(
		within(dialog).getByText(/packed into one archive on nas-apps/),
	).toBeTruthy();
	await user.click(within(dialog).getByRole("button", { name: "Offload now" }));
}

describe("the image project page of an app", () => {
	const APP = {
		name: "hello",
		template: "fullstack",
		state: "local" as const,
		share: null,
		lastActivityAt: Date.now() - 3_600_000,
		folder: "/srv/stacks/.images/hello",
		preview: "https://hello-dev.lab.example",
		address: "https://hello.lab.example",
	};
	const OFFLOADED = {
		...APP,
		state: "offloaded" as const,
		share: "nas-apps",
		preview: null,
	};

	it("says the app is local and links its preview and its released address", async () => {
		mocks.apps.mockResolvedValue([APP]);
		renderPage();
		const card = (await screen.findByText("Local")).closest(
			".card",
		) as HTMLElement;
		expect(within(card).getByText("Full-stack · used 1 h ago")).toBeTruthy();
		expect(
			within(card).getByRole("link", { name: "Preview" }).getAttribute("href"),
		).toBe("https://hello-dev.lab.example");
		expect(
			within(card).getByRole("link", { name: "App" }).getAttribute("href"),
		).toBe("https://hello.lab.example");
		expect(
			within(card).queryByRole("button", { name: "Load back" }),
		).toBeNull();
	});

	it("is not an app card for an ordinary image project", async () => {
		renderPage();
		await screen.findByText("local/hello:latest");
		expect(screen.queryByText("Local")).toBeNull();
		expect(screen.queryByRole("button", { name: "Offload now" })).toBeNull();
	});

	it("Offload now moves the files to the share that is set", async () => {
		const user = userEvent.setup();
		mocks.apps.mockResolvedValue([APP]);
		mocks.offloadNow.mockResolvedValue({ share: "nas-apps" });
		renderPage();
		const button = await screen.findByRole("button", { name: "Offload now" });
		await waitFor(() =>
			expect((button as HTMLButtonElement).disabled).toBe(false),
		);
		await user.click(button);
		await confirmOffload(user);
		await waitFor(() =>
			expect(mocks.offloadNow).toHaveBeenCalledWith({ name: "hello" }),
		);
		expect(
			await screen.findByText("hello was moved to nas-apps."),
		).toBeTruthy();
	});

	it("Offload now waits for a share to be chosen in the settings", async () => {
		mocks.apps.mockResolvedValue([APP]);
		mocks.appSettings.mockResolvedValue({
			root: null,
			offload: { share: null, days: 7 },
		});
		renderPage();
		const button = await screen.findByRole("button", { name: "Offload now" });
		expect((button as HTMLButtonElement).disabled).toBe(true);
	});

	it("an offloaded app says where it is, and Load back brings it", async () => {
		const user = userEvent.setup();
		mocks.apps.mockResolvedValue([OFFLOADED]);
		mocks.loadBack.mockResolvedValue({
			note: "The app was loaded back from nas-apps.",
		});
		renderPage();
		expect(await screen.findByText("Offloaded to nas-apps")).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Offload now" })).toBeNull();
		// The Files tab has the same button, and no browser of files that are not there.
		expect(
			await screen.findByText("The files of hello are on nas-apps"),
		).toBeTruthy();
		const [first] = screen.getAllByRole("button", { name: "Load back" });
		await user.click(first as HTMLElement);
		await waitFor(() =>
			expect(mocks.loadBack).toHaveBeenCalledWith({ name: "hello" }),
		);
		expect(
			await screen.findByText("The app was loaded back from nas-apps."),
		).toBeTruthy();
	});

	it("a failure is told, and nothing else changes", async () => {
		const user = userEvent.setup();
		mocks.apps.mockResolvedValue([APP]);
		mocks.offloadNow.mockRejectedValue(new Error("nas-apps is not mounted"));
		renderPage();
		const button = await screen.findByRole("button", { name: "Offload now" });
		await waitFor(() =>
			expect((button as HTMLButtonElement).disabled).toBe(false),
		);
		await user.click(button);
		await confirmOffload(user);
		expect(await screen.findByText("nas-apps is not mounted")).toBeTruthy();
	});
});
