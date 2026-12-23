import { riskDetail } from "@neo/shared";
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
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { mockViewport } from "@/test/media";
import { composeCheck, JELLYFIN_DETAIL } from "../test-fixtures";
import { DeployDialog } from "./DeployDialog";

const mocks = vi.hoisted(() => ({
	compose: vi.fn(),
	validate: vi.fn(),
	deploy: vi.fn(),
	get: vi.fn(),
	approve: vi.fn(),
	jobWatch: vi.fn(),
	logTail: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		stacks: {
			compose: {
				get: { query: mocks.compose },
				validate: { mutate: mocks.validate },
			},
			deploy: { mutate: mocks.deploy },
			get: { query: mocks.get },
			approve: { mutate: mocks.approve },
		},
		jobs: {
			watch: { subscribe: mocks.jobWatch },
			logTail: { subscribe: mocks.logTail },
		},
	},
}));

const onDeployed = vi.fn();

function renderDialog() {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	const root = createRootRoute({
		component: () => (
			<DeployDialog
				name="recorder"
				open
				onOpenChange={() => {}}
				onDeployed={onDeployed}
			/>
		),
	});
	render(
		<QueryClientProvider client={queryClient}>
			<ConfirmProvider>
				<RouterProvider
					router={createRouter({
						routeTree: root,
						history: createMemoryHistory({ initialEntries: ["/"] }),
					})}
				/>
			</ConfirmProvider>
		</QueryClientProvider>,
	);
}

/** `job-<n>`: the first deploy stops for the owner, the approved one runs. */
const jobs = (input: { id: string }, o: { onData: (v: unknown) => void }) => {
	o.onData({
		id: input.id,
		state: "succeeded",
		steps: [],
		message: "",
		result: {
			result: input.id === "job-1" ? "needs-approval" : "succeeded",
		},
	});
	return { unsubscribe: () => {} };
};

beforeEach(() => {
	onDeployed.mockReset();
	mocks.compose
		.mockReset()
		.mockResolvedValue({ text: "services: {}", sha256: "a".repeat(64) });
	mocks.validate.mockReset().mockResolvedValue(composeCheck({ risks: [] }));
	mocks.deploy.mockReset().mockResolvedValue({ jobId: "job-1", rev: 2 });
	mocks.get.mockReset().mockResolvedValue({
		...JELLYFIN_DETAIL,
		name: "recorder",
		approval: {
			commit: null,
			risks: ["network_mode_host"],
			details: ["network_mode_host|recorder|"],
			token: "tok-1",
			at: 1,
		},
	});
	mocks.approve.mockReset().mockResolvedValue({ jobId: "job-2", rev: 3 });
	mocks.jobWatch.mockReset().mockImplementation(jobs);
	mocks.logTail.mockReset().mockReturnValue({ unsubscribe: () => {} });
	mockViewport(true);
});

describe("DeployDialog", () => {
	it("a deploy that waits for approval claims no success and is approved right there", async () => {
		const user = userEvent.setup();
		renderDialog();
		const cta = await screen.findByRole("button", { name: "Redeploy" });
		await waitFor(() =>
			expect((cta as HTMLButtonElement).disabled).toBe(false),
		);
		await user.click(cta);

		expect(await screen.findByText("Needs your approval")).toBeTruthy();
		expect(screen.getByText("Waiting for approval")).toBeTruthy();
		expect(screen.queryByText("Succeeded")).toBeNull();
		expect(screen.queryByText(/Deployed as/)).toBeNull();
		expect(screen.queryByRole("link", { name: "View logs" })).toBeNull();
		expect(onDeployed).not.toHaveBeenCalled();

		await user.click(screen.getByRole("button", { name: "Review and deploy" }));
		const review = (
			await screen.findByRole("heading", {
				name: "Approve and deploy recorder",
			})
		).closest("[role=dialog]") as HTMLElement;
		const approve = within(review).getByRole("button", {
			name: "Approve and deploy",
		});
		expect((approve as HTMLButtonElement).disabled).toBe(true);
		await user.click(within(review).getByRole("checkbox"));
		await user.click(approve);

		await waitFor(() =>
			expect(mocks.approve).toHaveBeenCalledWith(
				expect.objectContaining({ acknowledge: ["network_mode_host"] }),
			),
		);
		expect(await screen.findByText("Deployed as r3")).toBeTruthy();
		expect(screen.queryByText("Needs your approval")).toBeNull();
		expect(onDeployed).toHaveBeenCalledTimes(1);
		expect(onDeployed).toHaveBeenCalledWith(3);
	});

	it("shows what is allowed already without a tick, and sends the new ticks only", async () => {
		mocks.validate.mockResolvedValue(
			composeCheck({
				risks: ["privileged", "pid_host"],
				riskKeys: ["privileged|web|true", "pid_host|web|"],
				allowed: ["privileged|web|true"],
			}),
		);
		const user = userEvent.setup();
		renderDialog();
		const list = await screen.findByRole("list", {
			name: "Already allowed for this stack",
		});
		expect(
			within(list)
				.getAllByRole("listitem")
				.map((li) => li.textContent),
		).toEqual(["web: Runs privileged"]);
		const boxes = screen.getAllByRole("checkbox");
		expect(boxes).toHaveLength(1);
		const cta = screen.getByRole("button", { name: "Redeploy" });
		expect((cta as HTMLButtonElement).disabled).toBe(true);
		await user.click(boxes[0] as HTMLElement);
		await user.click(cta);
		await waitFor(() =>
			expect(mocks.deploy).toHaveBeenCalledWith(
				expect.objectContaining({
					acknowledge: ["pid_host"],
					// the ticks count for what was shown as new with them
					shown: ["pid_host|web|"],
				}),
			),
		);
	});

	it("asks for no tick when everything is allowed already, and says how a new folder is used", async () => {
		mocks.validate.mockResolvedValue(
			composeCheck({
				risks: ["privileged"],
				riskKeys: ["privileged|web|true"],
				allowed: ["privileged|web|true"],
			}),
		);
		renderDialog();
		expect(
			await screen.findByRole("list", {
				name: "Already allowed for this stack",
			}),
		).toBeTruthy();
		expect(screen.queryByRole("checkbox")).toBeNull();
		expect(screen.queryByText(/powers beyond a normal container/)).toBeNull();
		const cta = screen.getByRole("button", { name: "Redeploy" });
		expect((cta as HTMLButtonElement).disabled).toBe(false);
	});

	it("names a path with how it is used, without the marks of the key", async () => {
		mocks.validate.mockResolvedValue(
			composeCheck({
				risks: ["bind_outside_roots"],
				riskKeys: [
					riskDetail("bind_outside_roots|web|/opt/tapes", { level: "write" }),
				],
			}),
		);
		renderDialog();
		expect(await screen.findByText("web: /opt/tapes (can write)")).toBeTruthy();
	});

	// A git stack that never ran has an empty checkout (the deploy that stopped put it back): there is no file to check
	// here, and deploying again must still lead to the approval.
	it("can deploy a git stack again while nothing of it is checked out", async () => {
		mocks.compose.mockResolvedValue({
			text: "",
			sha256: "a".repeat(64),
			readOnly: true,
		});
		mocks.validate.mockRejectedValue(new Error("no such file"));
		mocks.get.mockResolvedValue({
			...JELLYFIN_DETAIL,
			name: "recorder",
			source: "git",
			approval: {
				commit: "e81b7c4",
				risks: ["network_mode_host"],
				details: ["network_mode_host|recorder|"],
				token: "tok-1",
				at: 1,
			},
		});
		const user = userEvent.setup();
		renderDialog();
		expect(
			await screen.findByText(/neod fetches it and checks the compose file/),
		).toBeTruthy();
		const cta = screen.getByRole("button", { name: "Redeploy" });
		expect((cta as HTMLButtonElement).disabled).toBe(false);
		await user.click(cta);
		expect(await screen.findByText("Needs your approval")).toBeTruthy();
		expect(mocks.validate).not.toHaveBeenCalled();
	});
});
