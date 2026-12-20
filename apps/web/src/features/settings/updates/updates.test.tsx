import type {
	AptCheckResult,
	AptRun,
	AptStatusView,
	ImageInfo,
} from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { SettingsPage } from "@/features/settings/SettingsPage";
import { mockViewport } from "@/test/media";
import { UPDATE_CARDS } from "./cards";
import { UpdatesPage } from "./UpdatesPage";

const api = vi.hoisted(() => ({
	auth: { confirm: { mutate: vi.fn() } },
	totp: { status: { query: vi.fn() } },
	features: { list: { query: vi.fn() } },
	host: { info: { query: vi.fn() } },
	docker: {
		images: {
			list: { query: vi.fn() },
			checkUpdates: { mutate: vi.fn() },
			update: { mutate: vi.fn() },
		},
	},
	updates: {
		apt: {
			status: { query: vi.fn() },
			check: { mutate: vi.fn() },
			upgrade: { mutate: vi.fn() },
			runs: { query: vi.fn() },
			run: { query: vi.fn() },
			rebootImpact: { query: vi.fn() },
			reboot: { mutate: vi.fn() },
		},
	},
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

const NOW = Date.now();
const pkg = (
	name: string,
	over: Partial<AptCheckResult["packages"][number]> = {},
) => ({
	name,
	from: "1.0",
	to: "1.1",
	origin: "Debian:13/stable",
	security: false,
	sizeBytes: 1024 * 1024,
	restarts: null,
	...over,
});
const CHECK: AptCheckResult = {
	checkedAt: NOW - 3_600_000,
	packages: [
		pkg("libssl3t64", {
			security: true,
			origin: "Debian-Security:13/stable-security",
		}),
		pkg("openssh-server", { restarts: "restarts the SSH service" }),
		pkg("base-files"),
	],
	keptBack: ["linux-image-amd64"],
	downloadBytes: 3 * 1024 * 1024,
};
const status = (over: Partial<AptStatusView> = {}): AptStatusView => ({
	available: true,
	running: null,
	lastCheck: CHECK,
	lastCheckError: null,
	reboot: { required: false, packages: [] },
	securityUpdates: {
		enabled: false,
		byNeo: false,
		installed: false,
		lastRun: null,
	},
	...over,
});
const run = (over: Partial<AptRun> = {}): AptRun => ({
	id: "r1",
	kind: "check",
	state: "succeeded",
	startedAt: NOW - 3_600_000,
	endedAt: NOW - 3_590_000,
	exitStatus: 0,
	actor: "owner",
	summary: "3 updates found (1 security)",
	...over,
});
const image = (over: Partial<ImageInfo> = {}): ImageInfo => ({
	id: "sha256:aaa",
	repo: "nginx",
	tag: "1",
	digest: "sha256:old",
	sizeBytes: 1,
	createdAt: null,
	usedBy: ["web"],
	containers: 1,
	update: {
		checkedAt: NOW - 600_000,
		available: true,
		remoteDigest: "sha256:new",
		error: null,
	},
	...over,
});

function wrap(ui: ReactNode) {
	const root = createRootRoute();
	const router = createRouter({
		routeTree: root.addChildren([
			createRoute({
				getParentRoute: () => root,
				path: "/",
				component: () => ui,
			}),
			createRoute({
				getParentRoute: () => root,
				path: "/settings/updates",
				component: () => ui,
			}),
			createRoute({
				getParentRoute: () => root,
				path: "/settings/security",
				component: () => <p>security</p>,
			}),
		]),
		history: createMemoryHistory({ initialEntries: ["/settings/updates"] }),
	});
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	return render(
		<QueryClientProvider client={client}>
			<ToastProvider>
				<ConfirmProvider>
					<RouterProvider router={router} />
				</ConfirmProvider>
			</ToastProvider>
		</QueryClientProvider>,
	);
}

function reset(group: object) {
	for (const value of Object.values(group)) {
		if (typeof (value as { mockReset?: unknown }).mockReset === "function")
			(value as { mockReset: () => void }).mockReset();
		else if (typeof value === "object" && value) reset(value);
	}
}

beforeEach(() => {
	mockViewport(true);
	reset(api);
	api.features.list.query.mockResolvedValue([
		"home",
		"settings",
		"updates",
		"docker",
	]);
	api.host.info.query.mockResolvedValue({
		hostname: "neo-host",
		os: "Debian",
		timeZone: "UTC",
	});
	api.totp.status.query.mockResolvedValue({ enabled: false });
	api.updates.apt.status.query.mockResolvedValue(status());
	api.updates.apt.runs.query.mockResolvedValue([run()]);
	api.updates.apt.rebootImpact.query.mockResolvedValue({
		machines: ["web-vm"],
		containers: 4,
	});
	api.docker.images.list.query.mockResolvedValue([image()]);
});

describe("the card list", () => {
	it("is a plain list of slots another source can add to; packages, images and automatic updates moved to Maintenance", () => {
		expect(UPDATE_CARDS.map((c) => c.id)).toEqual(["neo"]);
	});

	it("has no card for what moved: one link line in the neod card points to Maintenance > Auto-update", async () => {
		wrap(<UpdatesPage />);
		const section = await screen.findByRole("region", { name: "neod updates" });
		const link = within(section).getByRole("link", {
			name: "Maintenance › Auto-update",
		});
		expect(link.getAttribute("href")).toBe("/maintenance/auto-update");
		expect(screen.queryByText("Automatic updates moved")).toBeNull();
		expect(screen.queryByText("Changelog reports")).toBeNull();
		expect(screen.queryByText("Automatic security updates")).toBeNull();
		expect(screen.queryByText("Update policy")).toBeNull();
		expect(screen.queryByText("Packages")).toBeNull();
		expect(screen.queryByText("Docker images")).toBeNull();
	});
});

describe("the phone's section list", () => {
	it("has an Updates row when the feature is on, and none when it is off", async () => {
		mockViewport(false);
		const first = wrap(<SettingsPage />);
		expect(await screen.findByText("Updates")).toBeTruthy();
		expect(screen.getByText("neod updates and host reboot")).toBeTruthy();
		first.unmount();
		api.features.list.query.mockResolvedValue(["home", "settings"]);
		wrap(<SettingsPage />);
		await screen.findByText("Security & keys");
		await waitFor(() => expect(screen.queryByText("Updates")).toBeNull());
	});
});
