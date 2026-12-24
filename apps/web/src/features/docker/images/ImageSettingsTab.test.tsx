import type { ImageProject } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DONE } from "@/components/shell/nav";
import { ToastProvider } from "@/components/ui/toast";
import { type AppHost, AppHostContext } from "@/features/native/app-host";
import { keptApp } from "@/test/kept-app";
import { ImageSettingsTab } from "./ImageSettingsTab";

const mocks = vi.hoisted(() => ({ update: vi.fn(), del: vi.fn() }));
vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		imageProjects: {
			update: { mutate: mocks.update },
			delete: { mutate: mocks.del },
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
	latest: null,
	baseImage: null,
	staleStacks: [],
};

const DOCKER_WINDOW: AppHost = {
	kind: "window",
	app: "docker",
	wide: true,
	visible: true,
	setImmersive: () => {},
	setBadge: () => {},
	back: () => {},
};

function renderTab(
	project: ImageProject = PROJECT,
	wrapper?: (props: { children: ReactNode }) => ReactNode,
) {
	const root = createRootRoute({
		component: () => (
			<ToastProvider>
				<ImageSettingsTab project={project} />
			</ToastProvider>
		),
	});
	const router = createRouter({
		routeTree: root,
		history: createMemoryHistory({ initialEntries: ["/"] }),
	});
	render(
		<QueryClientProvider client={new QueryClient()}>
			<AppHostContext.Provider value={DOCKER_WINDOW}>
				<RouterProvider router={router} />
			</AppHostContext.Provider>
		</QueryClientProvider>,
		{ wrapper },
	);
	return router;
}

beforeEach(() => {
	mocks.update.mockReset().mockResolvedValue(PROJECT);
	mocks.del.mockReset().mockResolvedValue({ ok: true });
});

describe("the Settings tab", () => {
	it("says build args are visible in the image history", async () => {
		renderTab();
		expect(
			await screen.findByText(
				"Build args are visible in the image history. Do not put secrets here.",
			),
		).toBeTruthy();
	});

	it("warns about a build arg that looks like a secret, by its name", async () => {
		const user = userEvent.setup();
		renderTab();
		await user.click(await screen.findByRole("button", { name: "Add arg" }));
		await user.type(screen.getByLabelText("Build arg name 1"), "API_TOKEN");
		expect(screen.getByText(/looks like a secret/)).toBeTruthy();
	});

	it("warns about a long random-looking value", async () => {
		const user = userEvent.setup();
		renderTab();
		await user.click(await screen.findByRole("button", { name: "Add arg" }));
		await user.type(screen.getByLabelText("Build arg name 1"), "VERSION");
		await user.type(
			screen.getByLabelText("Build arg value 1"),
			"a1b2c3d4e5f6a7b8c9d0e1f2",
		);
		expect(screen.getByText(/looks like a secret/)).toBeTruthy();
	});

	it("does not warn about an ordinary arg", async () => {
		const user = userEvent.setup();
		renderTab();
		await user.click(await screen.findByRole("button", { name: "Add arg" }));
		await user.type(screen.getByLabelText("Build arg name 1"), "NODE_VERSION");
		await user.type(screen.getByLabelText("Build arg value 1"), "22");
		expect(screen.queryByText(/looks like a secret/)).toBeNull();
	});

	it("keeps its phone app mounted while a change is unsaved", async () => {
		const user = userEvent.setup();
		const { Kept, held } = keptApp();
		renderTab(PROJECT, Kept);
		await user.click(await screen.findByRole("button", { name: "Add arg" }));
		expect(held()).toBe(false);
		await user.type(screen.getByLabelText("Build arg name 1"), "NODE_VERSION");
		expect(held()).toBe(true);
	});

	it("saves the Dockerfile path and the args", async () => {
		const user = userEvent.setup();
		renderTab();
		await user.click(await screen.findByRole("button", { name: "Add arg" }));
		await user.type(screen.getByLabelText("Build arg name 1"), "NODE_VERSION");
		await user.type(screen.getByLabelText("Build arg value 1"), "22");
		await user.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() =>
			expect(mocks.update).toHaveBeenCalledWith({
				name: "hello",
				dockerfile: "Dockerfile",
				buildArgs: { NODE_VERSION: "22" },
			}),
		);
	});

	it("a deleted project gives its screen to the images: nothing steps back to it", async () => {
		const user = userEvent.setup();
		const router = renderTab();
		const replace = vi.spyOn(router.history, "replace");
		await user.click(
			await screen.findByRole("button", { name: "Delete project…" }),
		);
		await user.type(screen.getByLabelText(/Type/), "hello");
		await user.click(screen.getByRole("button", { name: "Delete project" }));
		await waitFor(() =>
			expect(replace).toHaveBeenCalledWith("/docker/images", DONE),
		);
	});

	it("shows the server's refusal to delete, with the stacks", async () => {
		mocks.del.mockRejectedValue(
			new Error("hello is used by the stack shop; remove it there first"),
		);
		const user = userEvent.setup();
		renderTab();
		await user.click(
			await screen.findByRole("button", { name: "Delete project…" }),
		);
		expect(screen.getByText(/\.images\/hello/)).toBeTruthy();
		expect(screen.getByText(/local\/hello/)).toBeTruthy();
		await user.type(screen.getByLabelText(/Type/), "hello");
		await user.click(screen.getByRole("button", { name: "Delete project" }));
		expect(await screen.findByText(/used by the stack shop/)).toBeTruthy();
	});
});
