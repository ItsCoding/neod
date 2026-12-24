import type { FilesStatus } from "@neo/shared";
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
import { trpcError } from "@/test/errors";
import { keptApp } from "@/test/kept-app";
import {
	detail,
	mount,
	composeService as service,
	stack,
	TRACKER_DETAIL,
	WEB_DETAIL,
} from "../test-fixtures";
import { FilesTab } from "./FilesTab";
import { STACK_TABS } from "./tabs";

const fake = createFakeFs();
const mocks = vi.hoisted(() => ({
	home: vi.fn(),
	list: vi.fn(),
	stat: vi.fn(),
	read: vi.fn(),
	create: vi.fn(),
	filesStatus: vi.fn(),
	composeGet: vi.fn(),
	validate: vi.fn(),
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
			create: { mutate: mocks.create },
		},
		stacks: {
			filesStatus: { query: mocks.filesStatus },
			compose: {
				get: { query: mocks.composeGet },
				validate: { mutate: mocks.validate },
			},
		},
	},
}));

const NONE: FilesStatus = {
	state: "clean",
	deployedRev: 3,
	changed: 0,
	paths: [],
	note: null,
};
const CHANGED: FilesStatus = {
	state: "changed",
	deployedRev: 3,
	changed: 2,
	paths: ["a.txt", "b.txt"],
	note: null,
};

beforeEach(() => {
	vi.clearAllMocks();
	fake.seed();
	for (const dir of [
		"/srv",
		"/srv/stacks",
		"/srv/stacks/webapp",
		"/srv/stacks/webapp/html",
		"/srv/stacks/webapp/app",
		"/srv/stacks/tracker",
		"/srv/other",
	])
		fake.nodes.set(dir, { type: "dir" });
	const file = (path: string, content: string) =>
		fake.nodes.set(path, { type: "file", content });
	file("/srv/stacks/webapp/compose.yaml", "services: {}\n");
	file("/srv/stacks/webapp/Dockerfile", "FROM nginx\n");
	file("/srv/stacks/webapp/html/x.txt", "x");
	file("/srv/stacks/webapp/app/main.txt", "main");
	file("/srv/stacks/tracker/compose.yaml", "services: {}\n");
	file("/srv/stacks/tracker/README.md", "hi");
	file("/srv/other/y.txt", "y");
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
	mocks.create.mockImplementation(fake.calls.create);
	mocks.read.mockImplementation(async ({ path }: { path: string }) => {
		const node = fake.nodes.get(path);
		if (node?.type !== "file") throw trpcError("Not found", "NOT_FOUND");
		return {
			kind: "text",
			content: node.content,
			token: "1:1",
			size: node.content.length,
			mtime: 1,
			mode: 0o644,
		};
	});
	mocks.filesStatus.mockResolvedValue(NONE);
	mocks.composeGet.mockResolvedValue({ text: "services: {}\n", sha256: "a" });
	mocks.validate.mockResolvedValue({ ok: true, issues: [], services: [] });
});

function renderTab(
	stackDetail = WEB_DETAIL,
	wrapper?: (props: { children: ReactNode }) => ReactNode,
) {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	const root = createRootRoute({
		component: () => (
			<ToastProvider>
				<ConfirmProvider>
					<main>
						<FilesTab stack={stackDetail} />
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
		<QueryClientProvider client={queryClient}>
			<RouterProvider router={router} />
		</QueryClientProvider>,
		{ wrapper },
	);
}

const row = (name: string) => screen.findByRole("row", { name });
const crumbs = () =>
	within(screen.getByRole("navigation", { name: "Path" }))
		.getAllByRole("button")
		.map((b) => b.textContent);

const DIRECTORY = detail(stack({ name: "dirstack", source: "directory" }), {
	sourceSpec: {
		kind: "directory",
		path: "/srv/other",
		composeFile: "compose.yaml",
	},
	projectDir: "/srv/other",
	composeFile: "/srv/other/compose.yaml",
});

describe("the Files tab", () => {
	it("is listed between Compose and Environment", () => {
		const ids = STACK_TABS.map((t) => t.id);
		expect(ids.indexOf("files")).toBe(ids.indexOf("compose") + 1);
		expect(ids[ids.indexOf("files") + 1]).toBe("env");
	});

	it("an inline stack's browser is locked to the stack's folder in the Stacks place", async () => {
		renderTab();
		await row("Dockerfile");
		expect(mocks.list).toHaveBeenCalledWith({ path: "/srv/stacks/webapp" });
		expect(crumbs()).toEqual(["webapp"]);
		expect(screen.getByRole("button", { name: "Upload" })).toBeTruthy();
		expect(screen.queryByRole("combobox", { name: "Place" })).toBeNull();
	});

	it("a git stack is read-only with the repository note and no upload button", async () => {
		renderTab(TRACKER_DETAIL);
		await row("README.md");
		expect(
			screen.getByText(
				"Files come from the repository and are replaced on each deploy.",
			),
		).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Upload" })).toBeNull();
		expect(screen.queryByRole("button", { name: "New" })).toBeNull();
		expect(mocks.filesStatus).not.toHaveBeenCalled();
	});

	it("compose.yaml opens read-only with a link to the Compose tab", async () => {
		const user = userEvent.setup();
		renderTab();
		await user.dblClick(await row("compose.yaml"));
		const link = await screen.findByRole("link", {
			name: /Compose tab/,
		});
		expect(link.getAttribute("href")).toBe("/docker/webapp/compose");
		expect(screen.getByText(/Edit it in the/)).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
	});

	it("keeps its phone app mounted while the editor holds unsaved text", async () => {
		const user = userEvent.setup();
		const { Kept, held } = keptApp();
		renderTab(WEB_DETAIL, Kept);
		await user.dblClick(await row("Dockerfile"));
		const editor = await screen.findByRole("textbox", {
			name: "Contents of Dockerfile",
		});
		expect(held()).toBe(false);
		await user.type(editor, "x");
		expect(held()).toBe(true);
	});

	it("another file opens with Save", async () => {
		const user = userEvent.setup();
		renderTab();
		await user.dblClick(await row("Dockerfile"));
		await screen.findByRole("button", { name: "Save" });
	});

	it("a bind-mounted folder carries the badge, and so does what is below it", async () => {
		const user = userEvent.setup();
		renderTab(WEB_DETAIL);
		const html = await row("html");
		expect(within(html).getByText("live data, not versioned")).toBeTruthy();
		expect(
			within(await row("app")).queryByText("live data, not versioned"),
		).toBeNull();
		await user.dblClick(html);
		const inner = await row("x.txt");
		expect(within(inner).getByText("live data, not versioned")).toBeTruthy();
	});

	it("a bind mount of the whole project folder marks every row", async () => {
		renderTab(
			detail(stack({ name: "webapp" }), {
				services: [
					service({
						name: "web",
						mounts: [
							mount({
								kind: "bind",
								source: "/srv/stacks/webapp",
								target: "/w",
							}),
						],
					}),
				],
			}),
		);
		expect(
			within(await row("app")).getByText("live data, not versioned"),
		).toBeTruthy();
		expect(
			within(await row("Dockerfile")).getByText("live data, not versioned"),
		).toBeTruthy();
	});

	it("a volume or a bind outside the folder gets no badge", async () => {
		renderTab(
			detail(stack({ name: "webapp" }), {
				services: [
					service({
						name: "web",
						mounts: [
							mount({ kind: "volume", source: "v", target: "/v" }),
							mount({ kind: "bind", source: "/srv/other", target: "/o" }),
							mount({
								kind: "bind",
								source: "/srv/stacks/webapp2",
								target: "/p",
							}),
						],
					}),
				],
			}),
		);
		await row("app");
		expect(screen.queryByText("live data, not versioned")).toBeNull();
	});

	it("shows how many files changed since the deployed revision, with Redeploy", async () => {
		const user = userEvent.setup();
		mocks.filesStatus.mockResolvedValue(CHANGED);
		renderTab();
		expect(
			await screen.findByText("2 files changed since r3 was deployed"),
		).toBeTruthy();
		expect(mocks.filesStatus).toHaveBeenCalledWith({ name: "webapp" });
		await user.click(screen.getByRole("button", { name: "Redeploy" }));
		expect(
			await screen.findByRole("heading", { name: "Redeploy webapp" }),
		).toBeTruthy();
	});

	it("says '1 file' for one", async () => {
		mocks.filesStatus.mockResolvedValue({ ...CHANGED, changed: 1 });
		renderTab();
		expect(
			await screen.findByText("1 file changed since r3 was deployed"),
		).toBeTruthy();
	});

	it("shows no banner when the folder is clean or has no snapshot", async () => {
		renderTab();
		await row("Dockerfile");
		await waitFor(() => expect(mocks.filesStatus).toHaveBeenCalled());
		expect(screen.queryByText(/changed since/)).toBeNull();
	});

	it("says why the folder could not be compared", async () => {
		mocks.filesStatus.mockResolvedValue({
			state: "unavailable",
			deployedRev: 3,
			changed: 0,
			paths: [],
			note: "The snapshot repository is locked.",
		});
		renderTab();
		expect(
			await screen.findByText(/The snapshot repository is locked\./),
		).toBeTruthy();
	});

	it("a directory stack shows its project folder with no badges and no banner, and asks for no status", async () => {
		mocks.filesStatus.mockResolvedValue(CHANGED);
		renderTab(DIRECTORY);
		await row("y.txt");
		expect(mocks.list).toHaveBeenCalledWith({ path: "/srv/other" });
		expect(crumbs()).toEqual(["dirstack"]);
		expect(screen.queryByText(/changed since/)).toBeNull();
		expect(mocks.filesStatus).not.toHaveBeenCalled();
		expect(screen.getByRole("button", { name: "Upload" })).toBeTruthy();
	});

	it("reads the status again after a change in the tab", async () => {
		const user = userEvent.setup();
		renderTab();
		await row("Dockerfile");
		await waitFor(() => expect(mocks.filesStatus).toHaveBeenCalledTimes(1));
		await user.click(screen.getByRole("button", { name: "New" }));
		await user.click(
			await screen.findByRole("menuitem", { name: /New folder/ }),
		);
		await user.type(await screen.findByLabelText("Name"), "more");
		await user.click(screen.getByRole("button", { name: "Create" }));
		await waitFor(() =>
			expect(mocks.filesStatus.mock.calls.length).toBeGreaterThan(1),
		);
	});

	it("shows the server's message when the files are not available", async () => {
		mocks.home.mockRejectedValue(
			trpcError("The Files app needs the terminal feature.", "FORBIDDEN"),
		);
		renderTab();
		expect(
			await screen.findByText(/The Files app needs the terminal feature\./),
		).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Upload" })).toBeNull();
	});

	it("says so when the Stacks folder is not available", async () => {
		mocks.home.mockImplementation(async () => fake.home());
		renderTab();
		expect(await screen.findByText(/stacks folder/i)).toBeTruthy();
	});
});
