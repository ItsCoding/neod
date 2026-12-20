import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { RedeployStacksDialog } from "./RedeployStacksDialog";

const mocks = vi.hoisted(() => ({ deploy: vi.fn(), jobGet: vi.fn() }));
vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		stacks: { deploy: { mutate: mocks.deploy } },
		jobs: { get: { query: mocks.jobGet } },
	},
}));

function renderDialog(stacks: string[]) {
	const root = createRootRoute({
		component: () => (
			<ToastProvider>
				<RedeployStacksDialog stacks={stacks} onClose={() => {}} />
			</ToastProvider>
		),
	});
	const router = createRouter({
		routeTree: root,
		history: createMemoryHistory({ initialEntries: ["/"] }),
	});
	return render(
		<QueryClientProvider client={new QueryClient()}>
			<RouterProvider router={router} />
		</QueryClientProvider>,
	);
}

beforeEach(() => {
	mocks.deploy.mockReset();
	mocks.jobGet.mockReset();
	mocks.jobGet.mockImplementation(async ({ id }: { id: string }) => ({
		id,
		state: "succeeded",
		message: null,
	}));
});

describe("Redeploy stacks", () => {
	it("deploys the stacks one after the other, in the order given, without acknowledging anything", async () => {
		const order: string[] = [];
		mocks.deploy.mockImplementation(async ({ name }: { name: string }) => {
			order.push(name);
			return { jobId: `job-${name}`, rev: 4 };
		});
		const user = userEvent.setup();
		renderDialog(["shop", "blog"]);
		await user.click(await screen.findByRole("button", { name: "Redeploy" }));
		await waitFor(() => expect(order).toEqual(["shop", "blog"]));
		expect(mocks.deploy.mock.calls.map((c) => c[0].acknowledge)).toEqual([
			[],
			[],
		]);
		expect(await screen.findAllByText("Redeployed")).toHaveLength(2);
	});

	it("stops at a stack that needs approval and links it", async () => {
		mocks.deploy.mockImplementation(async ({ name }: { name: string }) => {
			if (name === "blog")
				throw new Error("blog needs an acknowledgement: privileged");
			return { jobId: `job-${name}`, rev: 2 };
		});
		const user = userEvent.setup();
		renderDialog(["shop", "blog", "wiki"]);
		await user.click(await screen.findByRole("button", { name: "Redeploy" }));
		expect(await screen.findByText(/needs an acknowledgement/)).toBeTruthy();
		expect(
			screen.getByRole("link", { name: "Open blog" }).getAttribute("href"),
		).toBe("/docker/blog");
		expect(mocks.deploy.mock.calls.map((c) => c[0].name)).toEqual([
			"shop",
			"blog",
		]);
		expect(screen.getByText("Not started")).toBeTruthy();
	});

	it("stops when a deploy job fails", async () => {
		mocks.deploy.mockImplementation(async ({ name }: { name: string }) => ({
			jobId: `job-${name}`,
			rev: 1,
		}));
		mocks.jobGet.mockResolvedValue({
			id: "job-shop",
			state: "failed",
			message: "compose up failed",
		});
		const user = userEvent.setup();
		renderDialog(["shop", "blog"]);
		await user.click(await screen.findByRole("button", { name: "Redeploy" }));
		expect(await screen.findByText(/compose up failed/)).toBeTruthy();
		expect(mocks.deploy).toHaveBeenCalledTimes(1);
	});
});
