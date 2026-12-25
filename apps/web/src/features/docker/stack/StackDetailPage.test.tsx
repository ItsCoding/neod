import { riskDetail } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { trpcError } from "@/test/errors";
import { mockViewport } from "@/test/media";
import {
	COMPOSE_TEXT,
	composeCheck,
	detail,
	ENV_SUMMARY,
	JELLYFIN_DETAIL,
	REVISIONS,
	stack,
	TRACKER_DETAIL,
} from "../test-fixtures";
import { StackDetailPage } from "./StackDetailPage";
import { STACK_TABS } from "./tabs";

const mocks = vi.hoisted(() => ({
	get: vi.fn(),
	watch: vi.fn(),
	revisions: vi.fn(),
	revisionCompose: vi.fn(),
	composeGet: vi.fn(),
	validate: vi.fn(),
	rollback: vi.fn(),
	approve: vi.fn(),
	del: vi.fn(),
	action: vi.fn(),
	envList: vi.fn(),
	jobWatch: vi.fn(),
	logTail: vi.fn(),
	logStream: vi.fn(),
	containerAction: vi.fn(),
	hostInfo: vi.fn(),
	mediaSupported: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		host: { info: { query: mocks.hostInfo } },
		media: { supported: { query: mocks.mediaSupported } },
		totp: { status: { query: vi.fn().mockResolvedValue({ enabled: false }) } },
		stacks: {
			get: { query: mocks.get },
			watch: { subscribe: mocks.watch },
			revisions: { query: mocks.revisions },
			revisionCompose: { query: mocks.revisionCompose },
			compose: {
				get: { query: mocks.composeGet },
				validate: { mutate: mocks.validate },
			},
			rollback: { mutate: mocks.rollback },
			approve: { mutate: mocks.approve },
			delete: { mutate: mocks.del },
			action: { mutate: mocks.action },
			env: { list: { query: mocks.envList } },
		},
		docker: {
			logs: { stream: { subscribe: mocks.logStream } },
			containers: { action: { mutate: mocks.containerAction } },
		},
		jobs: {
			watch: { subscribe: mocks.jobWatch },
			logTail: { subscribe: mocks.logTail },
		},
	},
}));

type Observer = {
	onData: (e: unknown) => void;
	onError?: (e: unknown) => void;
};
let watcher: Observer | undefined;

function renderPage(
	name: string,
	tab: Parameters<typeof StackDetailPage>[0]["tab"] = "overview",
) {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	const root = createRootRoute({
		component: () => (
			<ToastProvider>
				<ConfirmProvider>
					<main>
						<StackDetailPage name={name} tab={tab} tabs={STACK_TABS} />
					</main>
				</ConfirmProvider>
			</ToastProvider>
		),
	});
	const router = createRouter({
		routeTree: root,
		history: createMemoryHistory({ initialEntries: [`/docker/${name}`] }),
	});
	render(
		<QueryClientProvider client={queryClient}>
			<RouterProvider router={router} />
		</QueryClientProvider>,
	);
	return router;
}

beforeEach(() => {
	watcher = undefined;
	mocks.get.mockReset().mockResolvedValue(TRACKER_DETAIL);
	mocks.watch.mockReset().mockImplementation((_i: unknown, o: Observer) => {
		watcher = o;
		return { unsubscribe: () => {} };
	});
	mocks.revisions.mockReset().mockResolvedValue(REVISIONS);
	mocks.revisionCompose
		.mockReset()
		.mockResolvedValue({ text: `${COMPOSE_TEXT}# old\n` });
	mocks.composeGet.mockReset().mockResolvedValue({
		text: COMPOSE_TEXT,
		sha256: "b".repeat(64),
		deployedSha256: "b".repeat(64),
		deployedText: COMPOSE_TEXT,
		readOnly: false,
	});
	mocks.validate.mockReset().mockResolvedValue(composeCheck());
	mocks.rollback.mockReset().mockResolvedValue({ jobId: "job-rb", rev: 4 });
	mocks.approve.mockReset().mockResolvedValue({ jobId: "job-ap", rev: 4 });
	mocks.del.mockReset().mockResolvedValue({ jobId: "job-del" });
	mocks.action.mockReset().mockResolvedValue({ jobId: "job-act" });
	mocks.envList.mockReset().mockResolvedValue(ENV_SUMMARY);
	mocks.jobWatch.mockReset().mockReturnValue({ unsubscribe: () => {} });
	mocks.logTail.mockReset().mockReturnValue({ unsubscribe: () => {} });
	mocks.logStream.mockReset().mockReturnValue({ unsubscribe: () => {} });
	mocks.containerAction.mockReset().mockResolvedValue({ ok: true });
	mocks.hostInfo.mockReset().mockResolvedValue({ timeZone: "Europe/Berlin" });
	mocks.mediaSupported.mockReset().mockResolvedValue({ supported: false });
	mockViewport(true);
});

describe("StackDetailPage", () => {
	it("header shows Crash loop, the source and the crash callout for tracker", async () => {
		renderPage("tracker");
		expect(await screen.findByRole("heading", { level: 1 })).toBeTruthy();
		expect(screen.getByText("Crash loop")).toBeTruthy();
		expect(screen.getByText("Git · main")).toBeTruthy();
		const callout = await screen.findByRole("region", { name: "Crash loop" });
		expect(
			within(callout).getByText("tracker-app-1 is crash looping"),
		).toBeTruthy();
		expect(within(callout).getByText(/6× in 10 min/)).toBeTruthy();
		// A dependency exited: the likely cause names it.
		expect(within(callout).getByText("Likely cause")).toBeTruthy();
		expect(within(callout).getAllByText("tracker-db-1").length).toBeGreaterThan(
			0,
		);
	});

	// M-7: a stack that already has the name of a Docker page keeps working, with a warning (no forced rename)
	it("warns about a stack named like a page of the Docker section, and not about another", async () => {
		mocks.get.mockResolvedValue({ ...TRACKER_DETAIL, name: "images" });
		renderPage("images");
		const title = await screen.findByText("This name is also a Docker page");
		const warning = title.closest(".banner") as HTMLElement;
		expect(warning.textContent).toMatch(/\/docker\/images/);
		expect(warning.textContent).toMatch(/tabs/);
	});

	it("shows no name warning for a stack with an ordinary name", async () => {
		renderPage("tracker");
		await screen.findByRole("heading", { level: 1 });
		expect(screen.queryByText("This name is also a Docker page")).toBeNull();
	});

	it("says why no services are listed when a folder of the stack does not answer", async () => {
		mocks.get.mockResolvedValue({
			...TRACKER_DETAIL,
			services: [],
			unanswered: "/mnt/neo/nas/media",
		});
		renderPage("tracker");
		const title = await screen.findByText(
			"A folder of this stack does not answer",
		);
		expect(title.closest(".banner")?.textContent).toContain(
			"/mnt/neo/nas/media does not answer",
		);
	});

	describe("the TV versions tab", () => {
		const tabNames = async () => {
			const tabs = await screen.findByRole("tablist", {
				name: "Stack sections",
			});
			return within(tabs)
				.getAllByRole("tab")
				.map((t) => t.textContent ?? "");
		};

		it("is not offered for a stack without Jellyfin, and the server is not asked", async () => {
			renderPage("tracker");
			expect((await tabNames()).join("|")).not.toContain("TV versions");
			expect(mocks.mediaSupported).not.toHaveBeenCalled();
		});

		it("is offered for a Jellyfin stack the server supports, between Storage and Publishing", async () => {
			mocks.get.mockResolvedValue(JELLYFIN_DETAIL);
			mocks.mediaSupported.mockResolvedValue({ supported: true });
			renderPage("jellyfin");
			await waitFor(async () =>
				expect(await tabNames()).toContain("TV versions"),
			);
			const names = await tabNames();
			expect(names.indexOf("TV versions")).toBe(names.indexOf("Storage") + 1);
			expect(names[names.indexOf("TV versions") + 1]).toMatch(/^Publishing/);
			expect(mocks.mediaSupported).toHaveBeenCalledWith({ stack: "jellyfin" });
		});

		it("is hidden for a Jellyfin stack the server cannot work with", async () => {
			mocks.get.mockResolvedValue(JELLYFIN_DETAIL);
			mocks.mediaSupported.mockResolvedValue({
				supported: false,
				reason: "The Jellyfin service passes no GPU device (/dev/dri) in",
			});
			renderPage("jellyfin");
			await waitFor(() => expect(mocks.mediaSupported).toHaveBeenCalled());
			expect((await tabNames()).join("|")).not.toContain("TV versions");
		});
	});

	it("names the dot tabs and counts the variables", async () => {
		mocks.get.mockResolvedValue({
			...TRACKER_DETAIL,
			composeDirty: true,
			envDirty: true,
		});
		renderPage("tracker");
		const tabs = await screen.findByRole("tablist", { name: "Stack sections" });
		await waitFor(() =>
			expect(
				within(tabs).getByRole("tab", { name: /Environment/ }).textContent,
			).toContain("3"),
		);
		expect(tabs.querySelectorAll(".tab-dot").length).toBe(3);
	});

	it("rollback asks first and calls rollback with the revision", async () => {
		const user = userEvent.setup();
		mocks.get.mockResolvedValue(JELLYFIN_DETAIL);
		renderPage("jellyfin");
		await user.click(
			(
				await screen.findAllByRole("button", { name: "Rollback to this" })
			)[0] as HTMLElement,
		);
		expect(
			await screen.findByRole("heading", { name: "Roll back to r2" }),
		).toBeTruthy();
		expect(mocks.rollback).not.toHaveBeenCalled();
		await user.click(
			screen.getByRole("button", { name: "Roll back and deploy" }),
		);
		await waitFor(() => expect(mocks.rollback).toHaveBeenCalledTimes(1));
		expect(mocks.rollback).toHaveBeenCalledWith(
			expect.objectContaining({ name: "jellyfin", rev: 2 }),
		);
	});

	it("shows the needs-approval banner with the risks and approve sends them", async () => {
		mocks.get.mockResolvedValue({
			...JELLYFIN_DETAIL,
			approval: {
				commit: "e81b7c4",
				risks: ["privileged"],
				details: ["privileged|app|true"],
				token: "tok-1",
				note: "The files could not be put back.",
				at: Date.now(),
			},
		});
		const user = userEvent.setup();
		renderPage("jellyfin");
		expect(await screen.findByText("Needs your approval")).toBeTruthy();
		expect(screen.getByText(/The files could not be put back\./)).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Review and deploy" }));
		const approve = await screen.findByRole("button", {
			name: "Approve and deploy",
		});
		expect((approve as HTMLButtonElement).disabled).toBe(true);
		await user.click(screen.getByRole("checkbox"));
		await user.click(approve);
		await waitFor(() => expect(mocks.approve).toHaveBeenCalledTimes(1));
		expect(mocks.approve).toHaveBeenCalledWith(
			expect.objectContaining({
				name: "jellyfin",
				acknowledge: ["privileged"],
				token: "tok-1",
			}),
		);
	});

	it("speaks to the owner of a first deploy: what is asked for, in words, without codes", async () => {
		mocks.get.mockResolvedValue({
			...JELLYFIN_DETAIL,
			approval: {
				commit: null,
				risks: ["network_mode_host", "privileged"],
				details: ["network_mode_host|recorder|", "privileged|app|true"],
				token: "tok-1",
				at: Date.now(),
			},
		});
		const user = userEvent.setup();
		renderPage("jellyfin");
		const banner = await screen.findByText(/neod did not deploy it\./);
		expect(banner.textContent).toBe(
			"This stack asks for: Uses the host network, Runs privileged. neod did not deploy it.",
		);
		await user.click(screen.getByRole("button", { name: "Review and deploy" }));
		const dialog = await screen.findByRole("dialog");
		expect(
			within(dialog).getByText(
				"This stack asks for the following. Tick each one to allow it.",
			),
		).toBeTruthy();
		expect(
			within(dialog)
				.getAllByRole("listitem")
				.map((li) => li.textContent),
		).toEqual(["recorder: Uses the host network", "app: Runs privileged"]);
		expect(dialog.textContent).not.toMatch(
			/since the last approved|in this change|network_mode_host/,
		);
	});

	it("names the commit that asks", async () => {
		mocks.get.mockResolvedValue({
			...JELLYFIN_DETAIL,
			approval: {
				commit: "e81b7c4",
				risks: ["network_mode_host"],
				details: ["network_mode_host|recorder|"],
				token: "tok-1",
				at: Date.now(),
			},
		});
		renderPage("jellyfin");
		expect(
			(await screen.findByText(/neod did not deploy it\./)).textContent,
		).toBe(
			"Commit e81b7c4 asks for: Uses the host network. neod did not deploy it.",
		);
	});

	it("lists what is allowed already beside the ticks, without one", async () => {
		mocks.get.mockResolvedValue({
			...JELLYFIN_DETAIL,
			approval: {
				commit: null,
				risks: ["bind_outside_roots"],
				details: [
					riskDetail("bind_outside_roots|app|/opt/tapes", { level: "write" }),
				],
				allowed: ["privileged|app|true"],
				token: "tok-1",
				at: Date.now(),
			},
		});
		const user = userEvent.setup();
		renderPage("jellyfin");
		await user.click(
			await screen.findByRole("button", { name: "Review and deploy" }),
		);
		const dialog = await screen.findByRole("dialog");
		expect(
			within(dialog).getByText("app: /opt/tapes (can write)"),
		).toBeTruthy();
		const list = within(dialog).getByRole("list", {
			name: "Already allowed for this stack",
		});
		expect(within(list).getByText("app: Runs privileged")).toBeTruthy();
		expect(within(dialog).getAllByRole("checkbox")).toHaveLength(1);
	});

	it("a flag of the whole compose file is not listed as a service called (project)", async () => {
		mocks.get.mockResolvedValue({
			...JELLYFIN_DETAIL,
			approval: {
				commit: null,
				risks: ["volume_mount"],
				details: ["volume_mount|(project)|data:driver=rclone"],
				token: "tok-1",
				at: Date.now(),
			},
		});
		const user = userEvent.setup();
		renderPage("jellyfin");
		await user.click(
			await screen.findByRole("button", { name: "Review and deploy" }),
		);
		const dialog = await screen.findByRole("dialog");
		expect(within(dialog).getByText("stack: data:driver=rclone")).toBeTruthy();
		expect(dialog.textContent).not.toContain("(project)");
	});

	it("the way to approve is there on every tab, not on Overview alone", async () => {
		mocks.get.mockResolvedValue({
			...JELLYFIN_DETAIL,
			approval: {
				commit: null,
				risks: ["privileged"],
				details: ["privileged|app|true"],
				token: "tok-1",
				at: Date.now(),
			},
		});
		renderPage("jellyfin", "deployments");
		expect(await screen.findByText("Needs your approval")).toBeTruthy();
		expect(
			screen.getByRole("button", { name: "Review and deploy" }),
		).toBeTruthy();
	});

	it("delete keeps volumes unless ticked and needs the typed name", async () => {
		mocks.get.mockResolvedValue(JELLYFIN_DETAIL);
		const user = userEvent.setup();
		renderPage("jellyfin");
		await user.click(
			await screen.findByRole("button", { name: "More actions for jellyfin" }),
		);
		await user.click(
			await screen.findByRole("menuitem", { name: /Delete stack/ }),
		);
		const confirm = screen.getByRole("button", { name: "Delete stack" });
		expect((confirm as HTMLButtonElement).disabled).toBe(true);
		await user.type(screen.getByLabelText(/Type/), "jellyfin");
		await user.click(confirm);
		await waitFor(() => expect(mocks.del).toHaveBeenCalledTimes(1));
		expect(mocks.del).toHaveBeenCalledWith(
			expect.objectContaining({
				name: "jellyfin",
				confirm: "jellyfin",
				removeVolumes: false,
				removeProjectDir: false,
			}),
		);
	});

	it("the charts update from a stats event of the subscription", async () => {
		mocks.get.mockResolvedValue({ ...JELLYFIN_DETAIL, cpuPercent: 1.5 });
		renderPage("jellyfin");
		const cpu = await screen.findByTestId("cpu-now");
		expect(cpu.textContent).toBe("1.5%");
		await act(async () => {
			watcher?.onData({
				kind: "upsert",
				stack: stack({ ...JELLYFIN_DETAIL, name: "jellyfin", cpuPercent: 42 }),
			});
		});
		await waitFor(() =>
			expect(screen.getByTestId("cpu-now").textContent).toBe("42%"),
		);
	});

	it("restart in the crash callout calls stacks.action", async () => {
		const user = userEvent.setup();
		renderPage("tracker");
		const callout = await screen.findByRole("region", { name: "Crash loop" });
		await user.click(
			within(callout).getByRole("button", { name: "Restart stack" }),
		);
		expect(mocks.action).toHaveBeenCalledWith(
			expect.objectContaining({ name: "tracker", action: "restart" }),
		);
	});

	it("says so for a stack that does not exist", async () => {
		mocks.get.mockRejectedValue(trpcError("No such stack", "NOT_FOUND"));
		renderPage("ghost");
		expect(await screen.findByText("No stack called “ghost”")).toBeTruthy();
	});

	it("has no accessibility violations on desktop and phone", async () => {
		renderPage("tracker");
		await screen.findByRole("region", { name: "Crash loop" });
		expect((await axe(document.body)).violations.map((v) => v.id)).toEqual([]);
	});

	it("renders containers as a list on a phone", async () => {
		mockViewport(false);
		renderPage("tracker");
		await screen.findByRole("region", { name: "Crash loop" });
		expect(screen.queryByRole("table")).toBeNull();
		expect(screen.getByText("tracker-cache-1")).toBeTruthy();
		expect((await axe(document.body)).violations.map((v) => v.id)).toEqual([]);
	});
});
