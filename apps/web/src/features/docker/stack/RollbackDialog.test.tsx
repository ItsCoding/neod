import type { FilesRestorePlan } from "@neo/shared";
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
import { trpcError } from "@/test/errors";
import { JELLYFIN_DETAIL, revision } from "../test-fixtures";
import { RollbackDialog } from "./RollbackDialog";

const mocks = vi.hoisted(() => ({
	revisionCompose: vi.fn(),
	composeGet: vi.fn(),
	plan: vi.fn(),
	rollback: vi.fn(),
	get: vi.fn(),
	jobWatch: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		stacks: {
			revisionCompose: { query: mocks.revisionCompose },
			compose: { get: { query: mocks.composeGet } },
			filesRestorePlan: { query: mocks.plan },
			rollback: { mutate: mocks.rollback },
			get: { query: mocks.get },
		},
		jobs: {
			watch: { subscribe: mocks.jobWatch },
			logTail: { subscribe: () => ({ unsubscribe: () => {} }) },
		},
	},
}));

const PLAN: FilesRestorePlan = {
	versioned: true,
	note: null,
	replace: ["app.txt", "app/main.txt"],
	create: ["old.txt"],
	delete: ["new.txt", "tmp/x.log", "tmp/y.log"],
	total: 6,
};

function renderDialog(images: string[] = []) {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const root = createRootRoute({
		component: () => (
			<RollbackDialog
				name="webapp"
				revision={revision({
					rev: 1,
					message: "Initial deploy",
					images: images.map((image, i) => ({
						service: `svc${i}`,
						image,
						digest: null,
					})),
				})}
				onClose={() => {}}
			/>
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
	vi.clearAllMocks();
	mocks.revisionCompose.mockResolvedValue({ text: "services: {}\n" });
	mocks.composeGet.mockResolvedValue({ text: "services: {}\n", sha256: "a" });
	mocks.plan.mockResolvedValue(PLAN);
	mocks.jobWatch.mockImplementation(() => ({ unsubscribe: () => {} }));
});

describe("RollbackDialog approval", () => {
	it("a rollback that waits for the owner claims no success and offers the review", async () => {
		mocks.rollback.mockResolvedValue({ jobId: "job-1", rev: 3 });
		mocks.jobWatch.mockImplementation(
			(input: { id: string }, o: { onData: (v: unknown) => void }) => {
				o.onData({
					id: input.id,
					state: "succeeded",
					steps: [],
					message: "",
					result: { result: "needs-approval" },
				});
				return { unsubscribe: () => {} };
			},
		);
		mocks.get.mockResolvedValue({
			...JELLYFIN_DETAIL,
			name: "webapp",
			approval: {
				commit: null,
				risks: ["privileged"],
				details: ["privileged|web|true"],
				token: "tok-1",
				at: 1,
			},
		});
		const user = userEvent.setup();
		renderDialog();
		await user.click(
			await screen.findByRole("button", { name: "Roll back and deploy" }),
		);
		expect(
			await screen.findByRole("button", { name: "Review and deploy" }),
		).toBeTruthy();
		expect(screen.queryByText(/is running r1/)).toBeNull();
		expect(screen.queryByRole("link", { name: "View logs" })).toBeNull();
	});
});

describe("RollbackDialog files", () => {
	it("lists what will be replaced, created and deleted, and what is never touched", async () => {
		renderDialog();
		const dialog = await screen.findByRole("dialog");
		await within(dialog).findByText("Will be replaced");
		expect(mocks.plan).toHaveBeenCalledWith({ name: "webapp", rev: 1 });
		const group = (title: string) =>
			within(dialog).getByText(title).closest("section") as HTMLElement;
		expect(within(group("Will be replaced")).getByText("app.txt")).toBeTruthy();
		expect(
			within(group("Will be replaced")).getByText("app/main.txt"),
		).toBeTruthy();
		expect(within(group("Will be created")).getByText("old.txt")).toBeTruthy();
		expect(
			within(group("Will be deleted")).getByText("tmp/x.log"),
		).toBeTruthy();
		expect(
			within(dialog).getByText(
				/Bind-mounted data, compose\.yaml and \.env are not touched/,
			),
		).toBeTruthy();
	});

	// M-8: a local image has no digest, so the rollback cannot bring back an older build of it
	it("says that an image built here is not rolled back", async () => {
		renderDialog(["local/hello:latest", "nginx:1"]);
		const note = await screen.findByText(
			"Images built here are not rolled back",
		);
		expect(note.closest(".banner")?.textContent).toMatch(
			/local\/hello:latest.*current build/,
		);
	});

	it("has no note about built images when the revision uses none", async () => {
		renderDialog(["nginx:1"]);
		await screen.findByText("Will be replaced");
		expect(
			screen.queryByText("Images built here are not rolled back"),
		).toBeNull();
	});

	it("leaves out a group with no files", async () => {
		mocks.plan.mockResolvedValue({ ...PLAN, create: [], total: 5 });
		renderDialog();
		await screen.findByText("Will be replaced");
		expect(screen.queryByText("Will be created")).toBeNull();
	});

	it("says how many more files are not listed", async () => {
		mocks.plan.mockResolvedValue({ ...PLAN, total: 1506 });
		renderDialog();
		expect(await screen.findByText(/and 1500 more/)).toBeTruthy();
	});

	it("says nothing changes when the plan has no files to touch", async () => {
		mocks.plan.mockResolvedValue({
			...PLAN,
			replace: [],
			create: [],
			delete: [],
			total: 0,
		});
		renderDialog();
		expect(
			await screen.findByText("The files already match this revision."),
		).toBeTruthy();
	});

	it("shows the plan's note when the revision has no file snapshot", async () => {
		mocks.plan.mockResolvedValue({
			versioned: false,
			note: "Files not versioned: r1 has no file snapshot",
			replace: [],
			create: [],
			delete: [],
			total: 0,
		});
		renderDialog();
		expect(
			await screen.findByText(/Files not versioned: r1 has no file snapshot/),
		).toBeTruthy();
		expect(screen.queryByText("Will be replaced")).toBeNull();
		expect(screen.getByText(/The files are left as they are/)).toBeTruthy();
	});

	it("still allows the rollback when the plan cannot be read, and says so", async () => {
		const user = userEvent.setup();
		mocks.plan.mockRejectedValue(
			trpcError("The snapshot is locked.", "INTERNAL"),
		);
		mocks.rollback.mockResolvedValue({ jobId: "j1" });
		renderDialog();
		expect(await screen.findByText(/The snapshot is locked\./)).toBeTruthy();
		await user.click(
			screen.getByRole("button", { name: "Roll back and deploy" }),
		);
		await waitFor(() => expect(mocks.rollback).toHaveBeenCalled());
	});
});
