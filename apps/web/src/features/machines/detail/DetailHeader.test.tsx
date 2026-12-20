import type { MachineDetail } from "@neo/shared";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import {
	DEBIAN,
	detailOf,
	HAOS,
	machine,
	WIN11,
} from "@/features/machines/test-fixtures";
import { type AppHost, AppHostContext } from "@/features/native/app-host";
import { SHUTDOWN_NOTICE_MS } from "../ShutdownWait";
import { DetailHeader } from "./DetailHeader";
import { DETAIL_TABS } from "./tabs";

const mocks = vi.hoisted(() => ({ power: vi.fn() }));

vi.mock("@/lib/trpc", () => ({
	trpcClient: { machines: { power: { mutate: mocks.power } } },
}));

const WINDOW: AppHost = {
	kind: "window",
	app: "machines",
	wide: true,
	visible: true,
	setImmersive: () => {},
	setBadge: () => {},
	back: () => {},
};

const FEATURES = ["machines.export", "terminal.vms"];

function renderHeader(
	m: MachineDetail,
	{ host = WINDOW, activeTab = "overview" } = {},
) {
	const root = createRootRoute({
		component: () => (
			<ToastProvider>
				<main>
					<DetailHeader
						m={m}
						tabs={DETAIL_TABS}
						activeTab={activeTab}
						features={FEATURES}
					/>
				</main>
			</ToastProvider>
		),
	});
	const router = createRouter({
		routeTree: root,
		history: createMemoryHistory({ initialEntries: ["/machines/x"] }),
	});
	render(
		<AppHostContext.Provider value={host}>
			<RouterProvider router={router} />
		</AppHostContext.Provider>,
	);
}

const heroOf = async () =>
	(await screen.findByRole("heading", { level: 1 })).closest(
		".hero",
	) as HTMLElement;

beforeEach(() => {
	mocks.power.mockReset().mockResolvedValue({ ok: true });
});

afterEach(() => {
	vi.useRealTimers();
});

describe("DetailHeader as a hero card", () => {
	it("names the machine with its OS tile, state badge and a line of what it is", async () => {
		renderHeader(detailOf(DEBIAN));
		const hero = await heroOf();
		expect(within(hero).getByRole("heading", { level: 1 }).textContent).toBe(
			"dev-debian-01",
		);
		expect(hero.querySelector(".hero-badges")?.textContent).toContain(
			"Running",
		);
		expect(hero.querySelector(".hero-lead .tile")).not.toBeNull();
		expect(hero.querySelector(".hero-sub")?.textContent).toBe(
			"Debian 13 · 4 vCPU · 8.6 GB · 100 GB",
		);
	});

	it("uses the title of the machine when it has one", async () => {
		renderHeader(detailOf({ ...DEBIAN, title: "Dev box" }));
		expect((await screen.findByRole("heading", { level: 1 })).textContent).toBe(
			"Dev box",
		);
	});

	it("links back up to the list of machines", async () => {
		renderHeader(detailOf(DEBIAN));
		const hero = await heroOf();
		const back = within(hero).getByRole("link", { name: "Machines" });
		expect(back.getAttribute("href")).toBe("/machines");
	});

	it("leaves the back link to the phone's navigation bar", async () => {
		renderHeader(detailOf(DEBIAN), {
			host: { ...WINDOW, kind: "phone", wide: false },
		});
		const hero = await heroOf();
		expect(within(hero).queryByRole("link", { name: "Machines" })).toBeNull();
	});

	it("shows the IP address (a copy chip), uptime and autostart of a running machine", async () => {
		renderHeader(detailOf(DEBIAN));
		const hero = await heroOf();
		expect(
			within(hero).getByRole("button", { name: "Copy IP address" }).textContent,
		).toContain("10.0.0.41");
		expect(hero.textContent).toMatch(/Up \d/);
		expect(within(hero).getByText("Autostart")).toBeTruthy();
	});

	it("shows no IP address and no uptime for a stopped machine", async () => {
		renderHeader(detailOf({ ...HAOS, ip: "10.0.0.50" }));
		const hero = await heroOf();
		expect(
			within(hero).queryByRole("button", { name: "Copy IP address" }),
		).toBeNull();
		expect(hero.textContent).not.toMatch(/Up \d/);
	});

	it("a running machine offers Console, Restart, Pause and a split Shut down with Force off", async () => {
		const user = userEvent.setup();
		renderHeader(detailOf(DEBIAN));
		const hero = await heroOf();
		expect(
			within(hero).getByRole("link", { name: "Console" }).getAttribute("href"),
		).toBe("/machines/dev-debian-01/console");
		expect(within(hero).getByRole("button", { name: "Restart" })).toBeTruthy();
		expect(within(hero).getByRole("button", { name: "Pause" })).toBeTruthy();
		expect(
			within(hero).getByRole("button", { name: "Shut down" }),
		).toBeTruthy();
		await user.click(
			within(hero).getByRole("button", { name: "More power options" }),
		);
		expect(
			await screen.findByRole("menuitem", { name: /Force off/ }),
		).toBeTruthy();
	});

	it("a paused machine offers Resume and Shut down, and no Pause", async () => {
		renderHeader(detailOf({ ...WIN11, state: "paused" }));
		const hero = await heroOf();
		expect(within(hero).getByRole("button", { name: "Resume" })).toBeTruthy();
		expect(
			within(hero).getByRole("button", { name: "Shut down" }),
		).toBeTruthy();
		expect(within(hero).queryByRole("button", { name: "Pause" })).toBeNull();
	});

	it("a stopped machine offers Start only", async () => {
		const user = userEvent.setup();
		renderHeader(detailOf(HAOS));
		const hero = await heroOf();
		await user.click(within(hero).getByRole("button", { name: "Start" }));
		expect(mocks.power).toHaveBeenCalledWith(
			expect.objectContaining({ name: "haos", action: "start" }),
		);
		expect(within(hero).queryByRole("button", { name: "Restart" })).toBeNull();
		expect(
			within(hero).queryByRole("button", { name: "Shut down" }),
		).toBeNull();
	});

	it("keeps Rename, Clone, Export, Open terminal and Delete in the More actions menu", async () => {
		const user = userEvent.setup();
		renderHeader(detailOf(DEBIAN));
		const hero = await heroOf();
		await user.click(
			within(hero).getByRole("button", {
				name: `More actions for ${DEBIAN.name}`,
			}),
		);
		const menu = await screen.findByRole("menu");
		for (const label of [
			"Rename…",
			"Clone…",
			"Export / convert…",
			"Open terminal",
			"Delete…",
		]) {
			expect(within(menu).getByText(label), label).toBeTruthy();
		}
	});

	it("flags Restart pending with a link to the Hardware tab", async () => {
		renderHeader({ ...detailOf(DEBIAN), pendingRestart: ["vcpus"] });
		const hero = await heroOf();
		const badge = within(hero).getByRole("link", { name: /Restart pending/ });
		expect(badge.getAttribute("href")).toBe("/machines/dev-debian-01/hardware");
	});

	it("has no Console button on the Console tab, whose toolbar is the way in", async () => {
		renderHeader(detailOf(DEBIAN), { activeTab: "console" });
		const hero = await heroOf();
		expect(within(hero).queryByRole("link", { name: "Console" })).toBeNull();
		expect(within(hero).getByRole("button", { name: "Restart" })).toBeTruthy();
	});

	it("in a narrow frame the button row is Console and Shut down, and Restart, Pause and Force off move into the menu", async () => {
		const user = userEvent.setup();
		renderHeader(detailOf(DEBIAN), {
			host: { ...WINDOW, kind: "phone", wide: false },
		});
		const hero = await heroOf();
		expect(within(hero).getByRole("link", { name: "Console" })).toBeTruthy();
		expect(
			within(hero).getByRole("button", { name: "Shut down" }),
		).toBeTruthy();
		expect(within(hero).queryByRole("button", { name: "Restart" })).toBeNull();
		expect(within(hero).queryByRole("button", { name: "Pause" })).toBeNull();
		await user.click(
			within(hero).getByRole("button", {
				name: `More actions for ${DEBIAN.name}`,
			}),
		);
		const menu = await screen.findByRole("menu");
		for (const label of ["Restart", "Pause", "Force off…"]) {
			expect(within(menu).getByText(label), label).toBeTruthy();
		}
	});

	it("shows what a running operation is doing instead of the power buttons", async () => {
		renderHeader(
			detailOf({ ...DEBIAN, busy: { op: "reboot", since: Date.now() } }),
		);
		const hero = await heroOf();
		expect(
			(within(hero).getByRole("button", { name: /Restarting/ }) as HTMLElement)
				.textContent,
		).toContain("Restarting…");
		expect(within(hero).queryByRole("link", { name: "Console" })).toBeNull();
	});

	it("says that a machine did not shut down after a minute, with Force off and Keep waiting", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		renderHeader(
			detailOf(
				machine({
					...DEBIAN,
					name: "test-ubuntu",
					state: "stopping",
					busy: { op: "shutdown", since: Date.now() },
				}),
			),
		);
		const hero = await heroOf();
		expect(hero.textContent).not.toContain("did not shut down.");
		await act(async () => {
			await vi.advanceTimersByTimeAsync(SHUTDOWN_NOTICE_MS);
		});
		expect(
			within(hero).getByText("test-ubuntu did not shut down."),
		).toBeTruthy();
		expect(
			within(hero).getByRole("button", { name: "Force off" }),
		).toBeTruthy();
		expect(
			within(hero).getByRole("button", { name: "Keep waiting" }),
		).toBeTruthy();
	});
});
