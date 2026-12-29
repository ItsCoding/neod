import { DEFAULT_AUTO_UPDATE } from "@neo/shared";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { aptStatusKey } from "@/features/settings/updates/queries";
import { renderNative } from "@/test/render-native";
import { statusKey } from "./keys";
import {
	api,
	ENROL_ROW,
	FEATURES,
	resetApi,
	STOPPED_ROW,
} from "./native-harness";
import { HOST_ROW, status, VM_ID } from "./test-fixtures";

vi.mock("@/lib/trpc", async () => ({
	trpcClient: (await import("./native-harness")).api,
}));

/**
 * Maintenance inside the native shell: where the sections, the targets and their hero screens live. What the tabs, the
 * dialogs and the run logs do on their own is tested in maintenance.test.tsx, vulns.test.tsx and changelogs.test.tsx.
 */

beforeEach(() => {
	resetApi();
});

/** The one Maintenance frame: the window's content, or the app on the phone. */
async function frameOf(): Promise<HTMLElement> {
	return waitFor(() => {
		const frames = document.querySelectorAll<HTMLElement>(
			'[data-app-frame="maintenance"]',
		);
		if (frames.length === 0) throw new Error("no Maintenance frame yet");
		expect(frames).toHaveLength(1);
		return frames[0] as HTMLElement;
	});
}
/** Renders with the app's 30 s of freshness: what is cached is shown and not asked again because another part mounts. */
function renderFresh(href: string) {
	const view = renderNative(href, { device: "desktop", features: FEATURES });
	view.queryClient.setDefaultOptions({
		queries: { staleTime: 30_000, retry: false },
	});
	return view;
}
const hero = (frame: HTMLElement) =>
	frame.querySelector<HTMLElement>("section.hero") as HTMLElement;
const sidebarOf = async (frame: HTMLElement) =>
	within(
		frame.querySelector<HTMLElement>(".nx-side") as HTMLElement,
	).findByRole("navigation", { name: "Maintenance sections" });

describe("Maintenance in a desktop window", () => {
	it("has the three sections in the sidebar with counts, and the targets below them with a state dot each", async () => {
		renderNative("/maintenance", { device: "desktop", features: FEATURES });
		const frame = await frameOf();
		const sidebar = await sidebarOf(frame);
		const overview = await within(sidebar).findByRole("link", {
			name: /Overview/,
		});
		expect(overview.getAttribute("href")).toBe("/maintenance");
		// the targets that need attention: the host (security), dev (updates) and the image (updates)
		await waitFor(() => expect(overview.textContent).toContain("3"));
		expect(
			within(sidebar)
				.getByRole("link", { name: /Vulnerabilities/ })
				.getAttribute("href"),
		).toBe("/maintenance/vulnerabilities");
		expect(
			within(sidebar)
				.getByRole("link", { name: /Changelogs/ })
				.getAttribute("href"),
		).toBe("/maintenance/changelogs");
		expect(within(sidebar).getByText("Targets")).toBeTruthy();
		for (const name of ["neo-host", "dev", "nginx:1", "neod"])
			expect(
				within(sidebar).getByRole("link", {
					name: new RegExp(`^${name}(?!-)`),
				}),
			).toBeTruthy();
		expect(
			within(sidebar)
				.getByRole("link", { name: /^neo-host/ })
				.getAttribute("href"),
		).toBe("/maintenance/targets/host%3Ahost");
	});

	it("has no tab strip of its own: the sidebar is the sections", async () => {
		renderNative("/maintenance", { device: "desktop", features: FEATURES });
		const frame = await frameOf();
		await within(frame).findByTestId("mx-row-host:host");
		// one navigation called "Maintenance sections", the sidebar's
		expect(
			screen.getAllByRole("navigation", { name: "Maintenance sections" }),
		).toHaveLength(1);
		expect(within(frame).queryByRole("tablist")).toBeNull();
	});

	it("opens a target as its hero screen in the same window, with the actions of its kind", async () => {
		const user = userEvent.setup();
		renderNative("/maintenance", { device: "desktop", features: FEATURES });
		const frame = await frameOf();
		await user.click(await within(frame).findByTestId("mx-row-host:host"));
		const card = await waitFor(() => {
			const found = hero(frame);
			expect(found).toBeTruthy();
			return found;
		});
		expect(
			within(card).getByRole("heading", { name: "neo-host" }),
		).toBeTruthy();
		expect(within(card).getByText("host")).toBeTruthy();
		expect(within(card).getByText("LAN")).toBeTruthy();
		expect(within(card).getByText("3 updates, 1 security")).toBeTruthy();
		// facts: what is waiting, the reboot and when it was checked
		expect(within(card).getByText("Updates")).toBeTruthy();
		expect(within(card).getByText("Security")).toBeTruthy();
		expect(within(card).getByText("Reboot")).toBeTruthy();
		// the actions as before, now in the hero
		expect(
			await within(card).findByRole("button", { name: "Install 3 updates" }),
		).toBeTruthy();
		expect(
			within(card).getByRole("link", { name: "Open terminal" }),
		).toBeTruthy();
		// the package table, the held-back note and the recent runs are the screen's body
		expect(await within(frame).findByText("libssl3t64")).toBeTruthy();
		expect(within(frame).getByText("Recent runs")).toBeTruthy();
		// still the one Maintenance window, and the Overview is not under the screen
		expect(document.querySelectorAll(".wm-win")).toHaveLength(1);
		expect(within(frame).queryByTestId("mx-row-host:host")).toBeNull();
	});

	it("a security kernel, which is in none of the packages, counts in the facts and is said under them", async () => {
		api.updates.apt.status.query.mockResolvedValue({
			...status(),
			lastCheck: {
				checkedAt: Date.now(),
				packages: [],
				keptBack: ["linux-image-amd64"],
				downloadBytes: 0,
				kernels: [
					{
						meta: "linux-image-amd64",
						from: "6.12.41-1",
						to: "6.12.43-1",
						image: "linux-image-6.12.43+deb13-amd64",
						held: null,
					},
				],
			},
		});
		renderNative(`/maintenance/targets/${encodeURIComponent("host:host")}`, {
			device: "desktop",
			features: FEATURES,
		});
		const frame = await frameOf();
		expect(
			await within(frame).findByText(
				"A security kernel waits (linux-image-amd64). Auto-update installs a security kernel only when the host is set to update by itself and may reboot; otherwise sudo apt upgrade installs it, and it runs after the next reboot.",
			),
		).toBeTruthy();
		// it is not also said to be held back for new dependencies
		expect(within(frame).queryByText(/held back/)).toBeNull();
		const card = hero(frame);
		for (const fact of ["Updates", "Security"])
			expect(within(card).getByText(fact).parentElement?.textContent).toContain(
				"1",
			);
	});

	it("a held security kernel says the root script's reason and promises nothing", async () => {
		api.updates.apt.status.query.mockResolvedValue({
			...status(),
			lastCheck: {
				checkedAt: Date.now(),
				packages: [],
				keptBack: ["linux-image-amd64"],
				downloadBytes: 0,
				kernels: [
					{
						meta: "linux-image-amd64",
						from: "6.12.41-1",
						to: "6.12.43-1",
						image: "linux-image-6.12.43+deb13-amd64",
						held: "/boot has 20 MB free. Make room first.",
					},
				],
			},
		});
		renderNative(`/maintenance/targets/${encodeURIComponent("host:host")}`, {
			device: "desktop",
			features: FEATURES,
		});
		const frame = await frameOf();
		const note = await within(frame).findByText(/A security kernel is held/);
		expect(note.textContent).toBe(
			"A security kernel is held (linux-image-amd64): /boot has 20 MB free. Make room first. ",
		);
		expect(within(frame).queryByText(/auto-update installs/i)).toBeNull();
	});

	it("a newer kernel of the main archive is not said a second time as a held-back package", async () => {
		api.updates.apt.status.query.mockResolvedValue({
			...status(),
			lastCheck: {
				checkedAt: Date.now(),
				packages: [],
				keptBack: ["linux-image-amd64", "mesa-vulkan-drivers"],
				downloadBytes: 0,
				manualKernels: [
					{ meta: "linux-image-amd64", from: "6.12.41-1", to: "6.12.57-1" },
				],
			},
		});
		renderNative(`/maintenance/targets/${encodeURIComponent("host:host")}`, {
			device: "desktop",
			features: FEATURES,
		});
		const frame = await frameOf();
		const note = await within(frame).findByText(/held back/);
		expect(note.textContent).toContain("1 package is held back");
		expect(note.textContent).not.toContain("linux-image-amd64");
	});

	it("a Check all pressed while the first apt status is still on its way shows the finished check, not that old answer", async () => {
		let answerFirst: (view: unknown) => void = () => {};
		api.updates.apt.status.query.mockReturnValueOnce(
			new Promise((resolve) => {
				answerFirst = resolve;
			}),
		);
		api.maintenance.checkAll.mutate.mockResolvedValue({ started: true });
		const user = userEvent.setup();
		renderFresh("/maintenance");
		const frame = await frameOf();
		await within(frame).findByTestId("mx-row-host:host");
		await user.click(screen.getByRole("button", { name: "Check all" }));
		await waitFor(() =>
			expect(api.maintenance.status.query).toHaveBeenCalledTimes(2),
		);
		// asked before the check, so it knows nothing of it
		await act(async () => answerFirst(status({ lastCheck: null })));
		await user.click(within(frame).getByTestId("mx-row-host:host"));
		expect(await within(frame).findByText("libssl3t64")).toBeTruthy();
	});

	it("the host's screen on its own reads the apt status again when a check has ended", async () => {
		api.updates.apt.status.query.mockResolvedValueOnce(
			status({ lastCheck: null }),
		);
		api.maintenance.status.query.mockResolvedValueOnce({
			checking: true,
			checkedAt: null,
		});
		const { queryClient } = renderFresh(
			`/maintenance/targets/${encodeURIComponent("host:host")}`,
		);
		const frame = await frameOf();
		await waitFor(() => {
			expect(queryClient.getQueryData(aptStatusKey)).toBeDefined();
			expect(queryClient.getQueryData(statusKey)).toBeDefined();
		});
		expect(within(hero(frame)).getByText("never")).toBeTruthy();
		// the next look at the maintenance status (every 2.5 s while checking), not the apt status' idle 30 s
		await act(() => queryClient.invalidateQueries({ queryKey: statusKey }));
		expect(await within(frame).findByText("libssl3t64")).toBeTruthy();
		expect(within(hero(frame)).queryByText("never")).toBeNull();
	});

	it("the Overview reads the apt status again when a check started elsewhere has ended", async () => {
		api.maintenance.status.query.mockResolvedValueOnce({
			checking: true,
			checkedAt: null,
		});
		const { queryClient } = renderFresh("/maintenance");
		const frame = await frameOf();
		await within(frame).findByTestId("mx-row-host:host");
		await waitFor(() => {
			expect(queryClient.getQueryData(aptStatusKey)).toBeDefined();
			expect(queryClient.getQueryData(statusKey)).toBeDefined();
		});
		expect(api.updates.apt.status.query).toHaveBeenCalledTimes(1);
		await act(() => queryClient.invalidateQueries({ queryKey: statusKey }));
		await waitFor(() =>
			expect(api.updates.apt.status.query).toHaveBeenCalledTimes(2),
		);
	});

	it("the Overview's host row is read again when the host's own check has ended", async () => {
		api.updates.apt.status.query.mockResolvedValueOnce(
			status({
				running: { id: "run-check", kind: "check", startedAt: 1 },
			}),
		);
		const { queryClient } = renderFresh("/maintenance");
		const frame = await frameOf();
		await within(frame).findByTestId("mx-row-host:host");
		await waitFor(() =>
			expect(queryClient.getQueryData(aptStatusKey)).toBeDefined(),
		);
		const asked = api.maintenance.overview.query.mock.calls.length;
		// the next look at the apt status (every 2.5 s while a run goes) says it is over
		await act(() => queryClient.invalidateQueries({ queryKey: aptStatusKey }));
		await waitFor(() =>
			expect(api.maintenance.overview.query.mock.calls.length).toBeGreaterThan(
				asked,
			),
		);
	});

	it("the hero's back link goes up to the Overview", async () => {
		const user = userEvent.setup();
		renderNative(`/maintenance/targets/${encodeURIComponent("host:host")}`, {
			device: "desktop",
			features: FEATURES,
		});
		const frame = await frameOf();
		await user.click(
			await within(frame).findByRole("link", { name: /Overview/ }),
		);
		expect(await within(frame).findByTestId("mx-row-host:host")).toBeTruthy();
	});

	it("a deep link opens each kind of target with its own actions", async () => {
		const user = userEvent.setup();
		renderNative(`/maintenance/targets/${encodeURIComponent(`vm:${VM_ID}`)}`, {
			device: "desktop",
			features: FEATURES,
		});
		const frame = await frameOf();
		const card = await waitFor(() => {
			const found = hero(frame);
			expect(found).toBeTruthy();
			return found;
		});
		expect(within(card).getByRole("heading", { name: "dev" })).toBeTruthy();
		expect(
			within(card).getByRole("button", { name: "Install 2 updates" }),
		).toBeTruthy();
		await user.click(within(card).getByRole("button", { name: "Check again" }));
		await waitFor(() =>
			expect(api.maintenance.vm.collect.mutate).toHaveBeenCalledWith({
				machineId: VM_ID,
			}),
		);
		expect(
			within(card).getByRole("link", { name: "Open terminal" }),
		).toBeTruthy();
		// the package lists' age is one of the facts
		expect(within(card).getByText(/3 h/)).toBeTruthy();
	});

	it("an image has Update image…, and neod has the link to Settings", async () => {
		renderNative(
			`/maintenance/targets/${encodeURIComponent("image:nginx:1")}`,
			{ device: "desktop", features: FEATURES },
		);
		const frame = await frameOf();
		const card = await waitFor(() => {
			const found = hero(frame);
			expect(found).toBeTruthy();
			return found;
		});
		expect(
			await within(card).findByRole("button", { name: "Update image…" }),
		).toBeTruthy();
		expect(within(card).getByText("Used by")).toBeTruthy();
		expect(within(frame).getByText("At the registry")).toBeTruthy();
	});

	it("neod's screen keeps its note and the link to Settings > Updates", async () => {
		renderNative(`/maintenance/targets/${encodeURIComponent("neo:neo")}`, {
			device: "desktop",
			features: FEATURES,
		});
		const frame = await frameOf();
		expect(
			await within(frame).findByRole("link", {
				name: "Open Settings > Updates",
			}),
		).toBeTruthy();
		expect(
			within(frame).getByText(/neod updates itself from a release you upload/),
		).toBeTruthy();
	});

	it("keeps the reasons and the actions of a target that is not covered", async () => {
		resetApi([HOST_ROW, ENROL_ROW, STOPPED_ROW]);
		const user = userEvent.setup();
		api.machines.power.mutate.mockResolvedValue({});
		renderNative(
			`/maintenance/targets/${encodeURIComponent(`vm:${ENROL_ROW.ref}`)}`,
			{ device: "desktop", features: FEATURES },
		);
		const frame = await frameOf();
		expect(
			await within(frame).findByText(/Not covered: no terminal access\./),
		).toBeTruthy();
		expect(
			within(hero(frame)).getByRole("link", {
				name: "Enroll for terminal access",
			}),
		).toBeTruthy();
		// the stopped machine says so and can be started from its screen
		await user.click(
			within(await sidebarOf(frame)).getByRole("link", { name: /^testvm/ }),
		);
		expect(
			await within(frame).findByText(/Not covered: the machine is stopped\./),
		).toBeTruthy();
		await user.click(
			within(hero(frame)).getByRole("button", { name: "Start testvm" }),
		);
		await waitFor(() =>
			expect(api.machines.power.mutate).toHaveBeenCalledWith(
				expect.objectContaining({
					name: "testvm",
					action: "start",
				}),
			),
		);
	});

	it("says so when the target is not in the overview any more", async () => {
		renderNative(`/maintenance/targets/${encodeURIComponent("vm:gone")}`, {
			device: "desktop",
			features: FEATURES,
		});
		const frame = await frameOf();
		expect(await within(frame).findByText(/No target called/)).toBeTruthy();
	});

	it("the host's reboot banner keeps its Restart… button on the screen", async () => {
		api.updates.apt.status.query.mockResolvedValue(
			status({ reboot: { required: true, packages: ["libc6"] } }),
		);
		renderNative(`/maintenance/targets/${encodeURIComponent("host:host")}`, {
			device: "desktop",
			features: FEATURES,
		});
		const frame = await frameOf();
		expect(
			await within(frame).findByRole("button", { name: "Restart…" }),
		).toBeTruthy();
		expect(within(frame).getByText("A reboot is waiting")).toBeTruthy();
	});
});

describe("Maintenance on the phone", () => {
	it("has the large title, the three sections as pills and Check all in the navigation bar", async () => {
		renderNative("/maintenance", { device: "phone", features: FEATURES });
		const frame = await frameOf();
		expect(document.querySelector(".nx-large")?.textContent).toContain(
			"Maintenance",
		);
		expect(
			await within(frame).findByRole("link", { name: /Vulnerabilities/ }),
		).toBeTruthy();
		expect(
			await screen.findByRole("button", { name: "Check all" }),
		).toBeTruthy();
		expect(frame.querySelector(".nx-side")).toBeNull();
		// the in-page strip is not drawn twice
		expect(
			within(frame).queryByRole("radiogroup", { name: "Maintenance sections" }),
		).toBeNull();
	});

	it("a target is a hero screen with the navigation bar's Back to Maintenance", async () => {
		const user = userEvent.setup();
		renderNative("/maintenance", { device: "phone", features: FEATURES });
		const frame = await frameOf();
		await user.click(await within(frame).findByTestId("mx-row-host:host"));
		const card = await waitFor(() => {
			const found = hero(frame);
			expect(found).toBeTruthy();
			return found;
		});
		expect(
			within(card).getByRole("heading", { name: "neo-host" }),
		).toBeTruthy();
		// no sheet: the row opened a screen
		expect(screen.queryByRole("dialog")).toBeNull();
		await user.click(
			await screen.findByRole("button", { name: "Back to Maintenance" }),
		);
		expect(await within(frame).findByTestId("mx-row-host:host")).toBeTruthy();
	});
});

const JELLYFIN_ID = "11111111-1111-4111-8111-111111111111";

/** One stack that auto-update knows: every setting is inherited from the defaults. */
const AUTO_UPDATE_ITEM = {
	id: JELLYFIN_ID,
	kind: "stack",
	ref: JELLYFIN_ID,
	name: "jellyfin",
	git: false,
	overrides: {},
	effective: {
		mode: "notify",
		schedule: { everyDays: 7, at: "04:00" },
		windowMinutes: 120,
		allowRestart: false,
		allowReboot: false,
		backup: { enabled: true, mounts: null },
		hostScope: null,
		inherited: {
			mode: true,
			schedule: true,
			windowMinutes: true,
			allowRestart: true,
			allowReboot: true,
			backupEnabled: true,
			backupMounts: true,
			hostScope: true,
		},
		clamp: null,
	},
	hold: null,
	waiting: null,
	nextDue: null,
	last: null,
	sudoCheck: null,
	autoBlocked: null,
};

describe("Auto-update in the native shell", () => {
	beforeEach(() => {
		api.autoUpdate.items.query.mockResolvedValue({
			defaults: DEFAULT_AUTO_UPDATE,
			items: [AUTO_UPDATE_ITEM],
		});
	});

	it("is the fourth section of a window's sidebar and shows its items", async () => {
		renderNative("/maintenance/auto-update", {
			device: "desktop",
			features: FEATURES,
		});
		const frame = await frameOf();
		const sidebar = await sidebarOf(frame);
		expect(
			within(sidebar)
				.getByRole("link", { name: /Auto-update/ })
				.getAttribute("href"),
		).toBe("/maintenance/auto-update");
		expect(await within(frame).findByTestId("au-tab")).toBeTruthy();
		expect(await within(frame).findByTestId("au-row-jellyfin")).toBeTruthy();
	});

	it("an item's address opens its drawer on a window, and Close goes back to the tab", async () => {
		const user = userEvent.setup();
		renderNative(`/maintenance/auto-update/${JELLYFIN_ID}`, {
			device: "desktop",
			features: FEATURES,
		});
		const frame = await frameOf();
		expect(await within(frame).findByTestId("au-tab")).toBeTruthy();
		const drawer = await screen.findByRole("dialog", { name: "jellyfin" });
		await user.click(within(drawer).getByRole("button", { name: "Close" }));
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect(within(frame).getByTestId("au-tab")).toBeTruthy();
	});

	it("is a pill on the phone, and an item's address opens its drawer there too", async () => {
		const user = userEvent.setup();
		renderNative(`/maintenance/auto-update/${JELLYFIN_ID}`, {
			device: "phone",
			features: FEATURES,
		});
		const frame = await frameOf();
		expect(await within(frame).findByTestId("au-tab")).toBeTruthy();
		const drawer = await screen.findByRole("dialog", { name: "jellyfin" });
		await user.click(within(drawer).getByRole("button", { name: "Close" }));
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect(
			within(frame)
				.getByRole("link", { name: /Auto-update/ })
				.getAttribute("href"),
		).toBe("/maintenance/auto-update");
	});
});
