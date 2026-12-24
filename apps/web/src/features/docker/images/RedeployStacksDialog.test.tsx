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
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { JELLYFIN_DETAIL } from "../test-fixtures";
import { RedeployStacksDialog } from "./RedeployStacksDialog";

const mocks = vi.hoisted(() => ({
	deploy: vi.fn(),
	jobGet: vi.fn(),
	get: vi.fn(),
	approve: vi.fn(),
}));
vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		stacks: {
			deploy: { mutate: mocks.deploy },
			get: { query: mocks.get },
			approve: { mutate: mocks.approve },
		},
		jobs: { get: { query: mocks.jobGet } },
	},
}));

function renderDialog(stacks: string[], queryClient = new QueryClient()) {
	const root = createRootRoute({
		component: () => (
			<ToastProvider>
				<ConfirmProvider>
					<RedeployStacksDialog stacks={stacks} onClose={() => {}} />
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

	it("is never held back by a list that was read before, and goes by name", async () => {
		// as in the app: a list on screen a moment ago is not read again, and this one is behind
		const queryClient = new QueryClient({
			defaultOptions: { queries: { staleTime: 30_000 } },
		});
		queryClient.setQueryData(
			["stacks", "list"],
			[{ name: "shop", id: "shop00000001" }],
		);
		mocks.deploy.mockResolvedValue({ jobId: "job-shop", rev: 4 });
		renderDialog(["shop"], queryClient);
		const button = await screen.findByRole("button", { name: "Redeploy" });
		expect((button as HTMLButtonElement).disabled).toBe(false);
		await userEvent.setup().click(button);
		await waitFor(() => expect(mocks.deploy).toHaveBeenCalled());
		expect(mocks.deploy.mock.calls[0]?.[0]).toMatchObject({ name: "shop" });
		expect(mocks.deploy.mock.calls[0]?.[0]).not.toHaveProperty("id");
		expect(await screen.findByText("Redeployed")).toBeTruthy();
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
	it("a stack that waits for approval is not called redeployed; it is approved right there", async () => {
		mocks.deploy.mockImplementation(async ({ name }: { name: string }) => ({
			jobId: `job-${name}`,
			rev: 2,
		}));
		mocks.jobGet.mockImplementation(async ({ id }: { id: string }) => ({
			id,
			state: "succeeded",
			message: "",
			result: {
				result: id === "job-shop" ? "needs-approval" : "succeeded",
			},
		}));
		mocks.get.mockResolvedValue({
			...JELLYFIN_DETAIL,
			name: "shop",
			approval: {
				commit: "e81b7c4",
				risks: ["privileged"],
				details: ["privileged|app|true"],
				token: "tok-1",
				at: 1,
			},
		});
		mocks.approve.mockResolvedValue({ jobId: "job-approved", rev: 3 });
		const user = userEvent.setup();
		renderDialog(["shop", "blog"]);
		await user.click(await screen.findByRole("button", { name: "Redeploy" }));
		expect(await screen.findByText("Needs your approval")).toBeTruthy();
		expect(screen.getByText("Waiting for approval")).toBeTruthy();
		expect(screen.queryByText("Redeployed")).toBeNull();
		expect(screen.queryByText("All stacks run the latest build")).toBeNull();
		expect(screen.getByText("Not started")).toBeTruthy();
		expect(mocks.deploy).toHaveBeenCalledTimes(1);

		await user.click(screen.getByRole("button", { name: "Review and deploy" }));
		await user.click(await screen.findByRole("checkbox"));
		await user.click(
			screen.getByRole("button", { name: "Approve and deploy" }),
		);
		expect(await screen.findByText("Redeployed")).toBeTruthy();
		expect(mocks.approve).toHaveBeenCalledWith(
			expect.objectContaining({ name: "shop", token: "tok-1" }),
		);
		expect(screen.queryByText("Needs your approval")).toBeNull();
	});

	it("a look at the approved deploy that fails ends the run: the dialog can be closed", async () => {
		mocks.deploy.mockResolvedValue({ jobId: "job-shop", rev: 2 });
		mocks.jobGet.mockImplementation(async ({ id }: { id: string }) => {
			if (id === "job-approved") throw new Error("The server does not answer");
			return {
				id,
				state: "succeeded",
				message: "",
				result: { result: "needs-approval" },
			};
		});
		mocks.get.mockResolvedValue({
			...JELLYFIN_DETAIL,
			name: "shop",
			approval: {
				commit: null,
				risks: ["privileged"],
				details: ["privileged|app|true"],
				token: "tok-1",
				at: 1,
			},
		});
		mocks.approve.mockResolvedValue({ jobId: "job-approved", rev: 3 });
		const user = userEvent.setup();
		renderDialog(["shop"]);
		await user.click(await screen.findByRole("button", { name: "Redeploy" }));
		await user.click(
			await screen.findByRole("button", { name: "Review and deploy" }),
		);
		await user.click(await screen.findByRole("checkbox"));
		await user.click(
			screen.getByRole("button", { name: "Approve and deploy" }),
		);
		expect(await screen.findByText("The server does not answer")).toBeTruthy();
		const close = screen
			.getAllByRole("button", { name: "Close" })
			.at(-1) as HTMLButtonElement;
		expect(close.disabled).toBe(false);
		expect(screen.queryByText("Redeploying…")).toBeNull();
	});
});
