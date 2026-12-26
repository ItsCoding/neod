import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { type AppHost, AppHostContext } from "@/features/native/app-host";
import {
	ScreenChromeProvider,
	useScreenState,
} from "@/features/native/ScreenChrome";
import type { FeatureId } from "@/lib/trpc";
import { mockViewport } from "@/test/media";
import { type checklistApi, serveChecklist } from "./checklist/fixtures";
import { SettingsPage } from "./SettingsPage";
import { SETTINGS_GROUPS } from "./sections";

const api = await vi.hoisted(async () =>
	(await import("./checklist/fixtures")).checklistApi(),
);
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

// (the setup list is hidden, unless a test says otherwise)
beforeEach(() => {
	serveChecklist(api as ReturnType<typeof checklistApi>, { hidden: true });
});

const ALL: FeatureId[] = [
	"settings",
	"settings.network",
	"settings.storage",
	"settings.backups",
	"docker",
	"docker.tunnel",
	"updates",
	"activity",
	"desktop",
];

const host = (over: Partial<AppHost> = {}): AppHost => ({
	kind: "window",
	app: "settings",
	wide: true,
	visible: true,
	setImmersive: vi.fn(),
	setBadge: vi.fn(),
	back: vi.fn(),
	...over,
});

function Declared() {
	const options = useScreenState()?.options;
	return <p data-testid="declared">{options?.title ?? "nothing"}</p>;
}

function renderRoot(options: {
	host: AppHost | null;
	viewportWide?: boolean;
	features?: FeatureId[];
}) {
	mockViewport(options.viewportWide ?? true);
	const root = createRootRoute();
	const page = (path: string, component: () => React.ReactNode) =>
		createRoute({ getParentRoute: () => root, path, component });
	const routeTree = root.addChildren([
		page("/settings", SettingsPage),
		page("/settings/datetime", () => <p>Date page</p>),
		page("/settings/appearance", () => <p>Appearance page</p>),
		page("/settings/setup", () => <p>Setup page</p>),
	]);
	const router = createRouter({
		routeTree,
		history: createMemoryHistory({ initialEntries: ["/settings"] }),
	});
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	client.setQueryData(["features"], options.features ?? ALL);
	const tree = (
		<ScreenChromeProvider>
			<RouterProvider router={router} />
			<Declared />
		</ScreenChromeProvider>
	);
	render(
		<QueryClientProvider client={client}>
			{options.host ? (
				<AppHostContext.Provider value={options.host}>
					{tree}
				</AppHostContext.Provider>
			) : (
				tree
			)}
		</QueryClientProvider>,
	);
	return router;
}

describe("SettingsPage with a setup list", () => {
	const at = (router: ReturnType<typeof renderRoot>) =>
		waitFor(() => router.state.location.pathname);

	it("opens a wide window on the list while a recommended step waits", async () => {
		serveChecklist(api as ReturnType<typeof checklistApi>);
		const router = renderRoot({ host: host() });
		await waitFor(() =>
			expect(router.state.location.pathname).toBe("/settings/setup"),
		);
	});

	it("opens on the first page as before once every step is done", async () => {
		serveChecklist(api as ReturnType<typeof checklistApi>, { done: true });
		const router = renderRoot({ host: host() });
		await waitFor(() =>
			expect(router.state.location.pathname).toBe("/settings/datetime"),
		);
		expect(await at(router)).toBe("/settings/datetime");
	});

	it("does not keep a wide window waiting for an answer that does not come", async () => {
		serveChecklist(api as ReturnType<typeof checklistApi>, { done: true });
		api.network.tailscale.status.query.mockReturnValue(new Promise(() => {}));
		const router = renderRoot({ host: host() });
		await waitFor(
			() => expect(router.state.location.pathname).toBe("/settings/datetime"),
			{ timeout: 4000 },
		);
	});

	it("puts the short card on top of the phone's list, and none once all is done", async () => {
		serveChecklist(api as ReturnType<typeof checklistApi>);
		renderRoot({ host: host({ kind: "phone", wide: false }) });
		const card = await screen.findByRole("link", {
			name: /Finish setting up/,
		});
		expect(card.getAttribute("href")).toBe("/settings/setup");
		// above the first group of the list
		const first = screen.getByRole("group", { name: "General" });
		expect(
			card.compareDocumentPosition(first) & Node.DOCUMENT_POSITION_FOLLOWING,
		).toBeTruthy();
	});
});

describe("SettingsPage in a native app", () => {
	it("goes straight to Appearance & Dock in a wide window, where the sidebar lists the pages", async () => {
		const router = renderRoot({ host: host() });
		await waitFor(() =>
			expect(router.state.location.pathname).toBe("/settings/datetime"),
		);
	});

	it("waits for the frame to be measured before it redirects, however long that takes (G2 A2 M-1)", async () => {
		const router = renderRoot({ host: host({ measured: false }) });
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 150));
		});
		expect(router.state.location.pathname).toBe("/settings");
		expect(screen.queryByText("Account & security")).toBeNull();
	});

	it("goes to Appearance & Dock as soon as the measured frame is wide (G2 A2 M-1)", async () => {
		const router = renderRoot({ host: host({ measured: true }) });
		await waitFor(() =>
			expect(router.state.location.pathname).toBe("/settings/datetime"),
		);
	});

	it("is the grouped list in a compact window, under the title Settings", async () => {
		const router = renderRoot({ host: host({ wide: false }) });
		expect(await screen.findByText("Account & security")).toBeTruthy();
		expect(router.state.location.pathname).toBe("/settings");
		await waitFor(() =>
			expect(screen.getByTestId("declared").textContent).toBe("Settings"),
		);
		// the native shell draws the title; the page does not
		expect(screen.queryByRole("heading", { level: 1 })).toBeNull();
	});

	it("is the grouped list on the phone, even when its frame is wide (landscape)", async () => {
		renderRoot({ host: host({ kind: "phone", wide: true }) });
		expect(await screen.findByText("Account & security")).toBeTruthy();
	});

	it("lists every section under its group, in the order of the desktop sidebar, and Backups opening the Backups app", async () => {
		renderRoot({ host: host({ kind: "phone", wide: false }) });
		await screen.findByText("Account & security");
		const rows = [...document.querySelectorAll<HTMLElement>("[data-href]")];
		const names = rows.map((l) => l.textContent ?? "");
		const order = [
			"Date, time & name",
			"Appearance & Dock",
			"This device",
			"Account",
			"Sign-in security",
			"Keys & tokens",
			"Names & DNS",
			"Tailscale",
			"Cloudflare",
			"Access by network",
			"Firewall & ports",
			"Docker",
			"Backups",
			"Disks",
			"File sharing",
			"Boxes",
			"Updates",
			"Notifications",
			"Power & services",
			"Logs & audit",
			"Advanced",
			"About",
		];
		let from = 0;
		for (const label of order) {
			const at = names.findIndex((n, i) => i >= from && n.includes(label));
			expect(at, label).toBeGreaterThanOrEqual(from);
			from = at + 1;
		}
		expect(rows.length).toBe(order.length);
		const backups = rows.find((l) => l.textContent?.includes("Backups"));
		expect(backups?.dataset.href).toBe("/backups");
		const disks = rows.find((l) => l.textContent?.includes("Disks"));
		expect(disks?.dataset.href).toBe("/disk");
		// they open another app: an arrow says so, the other rows have none
		expect(backups?.querySelector(".lrow-trail svg")).toBeTruthy();
		expect(disks?.querySelector(".lrow-trail svg")).toBeTruthy();
		expect(document.querySelectorAll(".lrow-trail")).toHaveLength(2);
		const device = rows.find((l) => l.textContent?.includes("This device"));
		expect(device?.dataset.href).toBe("/settings/device");
		// one titled block per group, the same five titles as the desktop sidebar
		expect(
			[...document.querySelectorAll(".set-lg-h")].map((h) => h.textContent),
		).toEqual([
			"General",
			"Account & security",
			"Network & remote access",
			"Apps & data",
			"System",
		]);
	});

	it("draws the rows of pages that are not built yet quietly", async () => {
		renderRoot({ host: host({ kind: "phone", wide: false }) });
		await screen.findByText("Account & security");
		const quiet = [
			...document.querySelectorAll<HTMLElement>(".lrow.is-quiet"),
		].map((row) => row.dataset.href);
		expect(quiet).toEqual([
			"/settings/account",
			"/settings/firewall",
			"/settings/sharing",
			"/settings/power",
			"/settings/logs",
		]);
	});

	it("names each group of the list for a screen reader", async () => {
		renderRoot({ host: host({ kind: "phone" }) });
		const groups = await screen.findAllByRole("group");
		expect(groups).toHaveLength(SETTINGS_GROUPS.length);
		for (const { title } of SETTINGS_GROUPS) {
			expect(screen.getByRole("group", { name: title })).toBeTruthy();
		}
	});

	it("says in text that Backups and Disks open another app, and its arrow replaces the chevron (G2 A2 M-4)", async () => {
		renderRoot({ host: host({ kind: "phone", wide: false }) });
		await screen.findByText("Account & security");
		const rows = [...document.querySelectorAll<HTMLElement>("[data-href]")];
		const backups = rows.find((l) => l.dataset.href === "/backups");
		expect(backups?.textContent).toContain("Opens the Backups app");
		expect(backups?.querySelector(".lrow-chev")).toBeNull();
		const disks = rows.find((l) => l.dataset.href === "/disk");
		expect(disks?.textContent).toContain("Opens the Disk app");
		expect(disks?.querySelector(".lrow-chev")).toBeNull();
		const names = rows.find((l) => l.dataset.href === "/settings/names");
		expect(names?.querySelector(".lrow-chev")).toBeTruthy();
		expect(names?.textContent).not.toContain("Opens the");
	});

	it("leaves out sections whose feature is off, but keeps Appearance & Dock", async () => {
		renderRoot({
			host: host({ kind: "phone", wide: false }),
			features: ["settings"],
		});
		await screen.findByText("Account & security");
		expect(screen.queryByText("Cloudflare")).toBeNull();
		expect(screen.queryByText("Docker")).toBeNull();
		expect(screen.getByText("Access by network")).toBeTruthy();
		expect(screen.getByText("Appearance & Dock")).toBeTruthy();
		expect(screen.getByText("This device")).toBeTruthy();
	});

	it("opens a page from the list", async () => {
		const router = renderRoot({ host: host({ kind: "phone", wide: false }) });
		await userEvent.click(await screen.findByText("Appearance & Dock"));
		await waitFor(() =>
			expect(router.state.location.pathname).toBe("/settings/appearance"),
		);
	});
});

describe("SettingsPage outside the native shell", () => {
	it("keeps its own page header on a narrow screen, as before", async () => {
		renderRoot({ host: null, viewportWide: false });
		expect(
			await screen.findByRole("heading", { level: 1, name: "Settings" }),
		).toBeTruthy();
		expect(screen.getByText("Account & security")).toBeTruthy();
	});

	it("goes to Appearance & Dock on a wide screen, as before", async () => {
		const router = renderRoot({ host: null, viewportWide: true });
		await waitFor(() =>
			expect(router.state.location.pathname).toBe("/settings/datetime"),
		);
	});
});
