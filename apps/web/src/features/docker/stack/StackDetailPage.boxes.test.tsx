import type { BoxView, Stack, StackDetail } from "@neo/shared";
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
import {
	LOCAL,
	SECOND,
} from "@/features/settings/boxes/hardware/test-fixtures";
import { mockViewport } from "@/test/media";
import {
	COMPOSE_TEXT,
	composeCheck,
	container,
	detail,
	ENV_SUMMARY,
	REVISIONS,
	stack,
} from "../test-fixtures";
import { StackDetailPage } from "./StackDetailPage";
import { STACK_TABS } from "./tabs";

/** The page of a stack on a second box: its badge, what is left out with the reason, offline, and a deploy that waits. */

const mocks = vi.hoisted(() => ({
	get: vi.fn(),
	list: vi.fn(),
	boxesList: vi.fn(),
	publishing: vi.fn(),
	setDirect: vi.fn(),
	deploy: vi.fn(),
	cancel: vi.fn(),
	jobWatch: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		features: { list: { query: async () => ["docker", "settings"] } },
		host: { info: { query: async () => ({ timeZone: "UTC" }) } },
		boxes: {
			list: { query: mocks.boxesList },
			watch: { subscribe: () => ({ unsubscribe: () => {} }) },
			wake: { mutate: vi.fn() },
		},
		totp: { status: { query: async () => ({ enabled: false }) } },
		stacks: {
			get: { query: mocks.get },
			list: { query: mocks.list },
			watch: { subscribe: () => ({ unsubscribe: () => {} }) },
			revisions: { query: async () => REVISIONS },
			env: { list: { query: async () => ENV_SUMMARY } },
			compose: {
				get: {
					query: async () => ({
						text: COMPOSE_TEXT,
						sha256: "b".repeat(64),
						deployedSha256: "b".repeat(64),
						deployedText: COMPOSE_TEXT,
						readOnly: false,
					}),
				},
				validate: { mutate: async () => composeCheck() },
			},
			publishing: {
				get: { query: mocks.publishing },
				setDirect: { mutate: mocks.setDirect },
			},
			deploy: { mutate: mocks.deploy },
		},
		docker: {
			logs: { stream: { subscribe: () => ({ unsubscribe: () => {} }) } },
			containers: { action: { mutate: vi.fn() } },
		},
		jobs: {
			watch: { subscribe: mocks.jobWatch },
			logTail: { subscribe: () => ({ unsubscribe: () => {} }) },
			cancel: { mutate: mocks.cancel },
		},
	},
}));

const SINCE = Date.now() - 3_600_000;
const ROW: Stack = stack({
	name: "status-page",
	box: SECOND.id,
	notBackedUp: true,
	directPort: "3001",
});
const FAR: StackDetail = detail(ROW, {
	containerList: [
		container({
			id: "a".repeat(64),
			name: "status-page-web-1",
			box: SECOND.id,
		}),
	],
});
const AWAY: StackDetail = {
	...FAR,
	offlineSince: SINCE,
	state: "stopped",
	containers: { up: 0, total: 1 },
	containerList: FAR.containerList.map((c) => ({ ...c, offline: true })),
};
const offline = (): BoxView => ({ ...SECOND, link: "offline", since: SINCE });

let client: QueryClient;
function renderPage(tab: Parameters<typeof StackDetailPage>[0]["tab"]) {
	client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	const root = createRootRoute({
		component: () => (
			<ToastProvider>
				<ConfirmProvider>
					<main>
						<StackDetailPage name="status-page" tab={tab} tabs={STACK_TABS} />
					</main>
				</ConfirmProvider>
			</ToastProvider>
		),
	});
	const router = createRouter({
		routeTree: root,
		history: createMemoryHistory({ initialEntries: ["/docker/status-page"] }),
	});
	render(
		<QueryClientProvider client={client}>
			<RouterProvider router={router} />
		</QueryClientProvider>,
	);
}

const hero = () => document.querySelector(".hero") as HTMLElement;
const page = () => document.querySelector("main")?.textContent ?? "";
const chipped = () =>
	waitFor(() => expect(within(hero()).getByText("box-2")).toBeTruthy());
const offAttr = (button: HTMLElement) => button.getAttribute("aria-disabled");

beforeEach(() => {
	mocks.get.mockReset().mockResolvedValue(FAR);
	mocks.list.mockReset().mockResolvedValue([ROW]);
	mocks.boxesList.mockReset().mockResolvedValue([LOCAL, SECOND]);
	mocks.publishing.mockReset().mockResolvedValue({
		gateway: true,
		internal: [],
		hostnames: [],
		lanAccess: false,
		direct: {
			enabled: true,
			service: "web",
			containerPort: 3001,
			hostPort: 3001,
			url: "http://192.168.1.11:3001",
		},
	});
	mocks.setDirect.mockReset();
	mocks.deploy.mockReset().mockResolvedValue({ jobId: "job-1", rev: 4 });
	mocks.cancel.mockReset().mockResolvedValue({ ok: true });
	mocks.jobWatch.mockReset().mockReturnValue({ unsubscribe: () => {} });
	mockViewport(true);
});

describe("the page of a stack on another box", () => {
	it("carries the box and the badge, and leaves out what is not there yet", async () => {
		renderPage("overview");
		await screen.findByRole("heading", { level: 1 });
		await chipped();
		expect(within(hero()).getByText("Not backed up")).toBeTruthy();
		expect(within(hero()).getByText("192.168.1.11:3001")).toBeTruthy();
		const tabs = screen.getByRole("tablist", { name: "Stack sections" });
		expect(
			within(tabs)
				.getAllByRole("tab")
				.map((t) => t.textContent?.replace(/\d+$/, "")),
		).toEqual([
			"Overview",
			"Compose",
			"Environment",
			"Publishing",
			"Logs",
			"Deployments",
			"Settings",
		]);
		expect(page()).toContain(
			"Apps on box-2 are not backed up yet. Their settings are kept on neo-host; the data in their volumes is not.",
		);
		expect(page()).toContain(
			"History charts for CPU and memory are not shown for apps on box-2 yet.",
		);
		expect((await axe(document.body)).violations).toEqual([]);
	});

	it("offers nothing while the box is away, and says since when", async () => {
		mocks.get.mockResolvedValue(AWAY);
		mocks.list.mockResolvedValue([AWAY]);
		mocks.boxesList.mockResolvedValue([LOCAL, offline()]);
		renderPage("overview");
		await screen.findByRole("heading", { level: 1 });
		await chipped();
		expect(within(hero()).getByText("Offline")).toBeTruthy();
		// its containers read as stopped, which says nothing: Stop is shown, not Start
		for (const name of ["Restart", "Stop", "Redeploy"])
			expect(offAttr(within(hero()).getByRole("button", { name }))).toBe(
				"true",
			);
		expect(within(hero()).queryByRole("button", { name: "Start" })).toBeNull();
		expect(hero().textContent).toContain("box-2 is offline.");
		expect(hero().textContent).not.toContain("of 1 up");
		expect(page()).toContain("box-2 has been offline since");
		expect(page()).toContain("You can still edit its compose file");
		expect(screen.getByRole("button", { name: "Wake box-2" })).toBeTruthy();
		const row = screen
			.getByRole("table")
			.querySelector("tbody tr") as HTMLElement;
		expect(within(row).getByText("Offline")).toBeTruthy();
		expect(
			within(row)
				.getByRole("button", { name: /^Restart/ })
				.hasAttribute("disabled"),
		).toBe(true);
	});

	it("has no log while the box is away", async () => {
		mocks.get.mockResolvedValue(AWAY);
		mocks.list.mockResolvedValue([AWAY]);
		mocks.boxesList.mockResolvedValue([LOCAL, offline()]);
		renderPage("logs");
		expect(
			await screen.findByText("Logs come back when box-2 is online."),
		).toBeTruthy();
		expect(screen.queryByRole("searchbox", { name: "Search logs" })).toBeNull();
	});

	it("shows the direct port and why there is no web address", async () => {
		renderPage("publishing");
		expect(
			await screen.findByText(
				"Web addresses for apps on box-2 come in a later version. Reach it on its direct port: 192.168.1.11:3001.",
			),
		).toBeTruthy();
		expect(
			screen.getByRole("switch", { name: "Direct port access" }),
		).toBeTruthy();
		expect(page()).toContain(
			"LAN access for apps on box-2 comes in a later version.",
		);
		expect(page()).not.toContain("Internal address");
	});

	it("says why the direct port cannot be turned on for a file that names none", async () => {
		mocks.publishing.mockResolvedValue({
			gateway: true,
			internal: [],
			hostnames: [],
			lanAccess: false,
			direct: null,
		});
		renderPage("publishing");
		const toggle = await screen.findByRole("switch", {
			name: "Direct port access",
		});
		expect(toggle.hasAttribute("disabled")).toBe(true);
		expect(page()).toContain("Add one (ports or expose) to turn this on.");
		expect(page()).toContain(
			"Web addresses for apps on box-2 come in a later version.",
		);
	});

	it("lists the settings it does not have, each off with the reason", async () => {
		renderPage("settings");
		await screen.findByText("Not on box-2 yet");
		for (const name of [
			"Update automatically",
			"Back up before an update",
			"Sleep when idle",
			"Hooks",
		])
			expect(
				screen.getByRole("switch", { name }).hasAttribute("disabled"),
			).toBe(true);
		expect(page()).toContain(
			"Automatic updates need a backup. Apps on box-2 are backed up from a later version; update it with Update.",
		);
		expect(page()).toContain("Hooks run on neo-host only for now.");
		expect(screen.queryByLabelText("Pre-deploy")).toBeNull();
	});

	it("says that a deploy goes on there when the connection is lost, and sends a cancel", async () => {
		mocks.jobWatch.mockImplementation(
			(_input: unknown, o: { onData: (e: unknown) => void }) => {
				queueMicrotask(() =>
					o.onData({ id: "job-1", state: "running", message: "", steps: [] }),
				);
				return { unsubscribe: () => {} };
			},
		);
		renderPage("overview");
		await screen.findByRole("heading", { level: 1 });
		await chipped();
		const user = userEvent.setup();
		await user.click(within(hero()).getByRole("button", { name: "Redeploy" }));
		const dialog = await screen.findByRole("dialog", {
			name: "Redeploy status-page on box-2",
		});
		const start = within(dialog).getByRole("button", { name: "Redeploy" });
		await waitFor(() => expect(start.hasAttribute("disabled")).toBe(false));
		await user.click(start);
		await waitFor(() => expect(mocks.deploy).toHaveBeenCalled());
		act(() => {
			client.setQueryData(["boxes", "list"], [LOCAL, offline()]);
		});
		expect(
			await within(dialog).findByText("The connection to box-2 was lost"),
		).toBeTruthy();
		// the footer's button and the corner one: the dialog is not a trap while the box cannot be heard
		expect(
			within(dialog).getAllByRole("button", { name: "Close" }).length,
		).toBe(2);
		await user.click(
			within(dialog).getByRole("button", { name: "Cancel the deploy" }),
		);
		expect(mocks.cancel).toHaveBeenCalledWith({ id: "job-1" });
	});
});
