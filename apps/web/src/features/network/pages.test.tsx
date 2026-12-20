import { screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { activityPages } from "@/features/activity/pages";
import {
	status as connStatus,
	stored as connStored,
} from "@/features/connectivity/fixtures";
import { makeApi as connectivityApi } from "@/features/connectivity/test-utils";
import { run, state } from "@/features/speedtest/fixtures";
import { makeApi as speedApi } from "@/features/speedtest/test-utils";
import { mockViewport } from "@/test/media";
import { renderNative } from "@/test/render-native";
import { gamingPc, presence, settings, topology } from "./fixtures";
import { makeApi as lanApi } from "./test-utils";
import { status as flowsStatus } from "./traffic/fixtures";
import {
	answerWithData,
	fakeContext,
	makeApi as trafficApi,
} from "./traffic/test-utils";

const api = vi.hoisted(
	() =>
		({}) as Record<string, unknown> & {
			features: { list: { query: import("vitest").Mock } };
		},
);
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

// biome-ignore lint/suspicious/noExplicitAny: the merged test double of three features
const a = api as any;

beforeEach(() => {
	vi.resetAllMocks();
	localStorage.clear();
	Object.assign(api, connectivityApi(), speedApi(), trafficApi());
	a.host = {
		info: { query: vi.fn().mockResolvedValue({ hostname: "neo-host" }) },
	};
	a.activity = {
		live: { subscribe: vi.fn().mockReturnValue({ unsubscribe: vi.fn() }) },
	};
	a.connectivity.status.query.mockResolvedValue(connStatus());
	a.connectivity.watch.subscribe.mockReturnValue({ unsubscribe: vi.fn() });
	a.connectivity.targets.list.query.mockResolvedValue(connStored);
	a.connectivity.settings.get.query.mockResolvedValue({ quorum: 2 });
	a.connectivity.outages.query.mockResolvedValue([]);
	a.connectivity.history.query.mockResolvedValue({ points: [] });
	a.speedtest.state.query.mockResolvedValue(state());
	a.speedtest.latest.query.mockResolvedValue(run());
	a.speedtest.history.query.mockResolvedValue({
		range: "24h",
		runs: [],
		summary: null,
	});
	a.speedtest.settings.get.query.mockResolvedValue({ intervalMinutes: 360 });
	a.netflows.status.query.mockResolvedValue(flowsStatus({ enabled: false }));
	a.jobs.watch.subscribe.mockReturnValue({ unsubscribe: vi.fn() });
	a.lan = lanApi().lan;
	a.lan.topology.query.mockResolvedValue(
		topology({
			devices: [],
			inside: { bridgedVms: [], natVms: [], docker: [] },
			tailnet: [],
		}),
	);
	a.lan.settings.query.mockResolvedValue(settings());
});

const FEATURES = ["home", "activity", "settings"] as const;

async function open(href: string, features: readonly string[] = FEATURES) {
	renderNative(href, {
		device: "desktop",
		features: features as typeof FEATURES,
	});
	const win = await screen.findByRole("region", { name: /^Network/ });
	await waitFor(() =>
		expect(win.querySelector('[data-app-frame="network"]')).not.toBeNull(),
	);
	return win;
}

describe("the Network app's pages", () => {
	it("is one window with the sections in its sidebar, in order", async () => {
		const win = await open("/network");
		const links = await within(win).findAllByRole("link");
		const names = links
			// "Devices" carries the number of devices online
			.map((l) => l.textContent?.replace(/\s*\d+$/, ""))
			.filter((t) =>
				[
					"Overview",
					"Devices",
					"Traffic",
					"Connectivity",
					"Speed",
					"Automation",
				].includes(t ?? ""),
			);
		expect(names).toEqual([
			"Overview",
			"Devices",
			"Traffic",
			"Connectivity",
			"Speed",
			"Automation",
		]);
	});

	it("Overview shows the connectivity line and the last speed test, each linking to its section", async () => {
		const win = await open("/network");
		const net = await within(win).findByRole("link", {
			name: /Internet up/,
		});
		expect(net.getAttribute("href")).toBe("/network/connectivity");
		const speed = await within(win).findByRole("link", { name: /143 Mbps/ });
		expect(speed.getAttribute("href")).toBe("/network/speed");
	});

	it("Devices says discovery has not run yet", async () => {
		const win = await open("/network/devices");
		expect(
			await within(win).findByText("Devices appear here once discovery runs."),
		).toBeTruthy();
	});

	it("Traffic is the flows view that used to be Activity's Network tab", async () => {
		const win = await open("/network/traffic");
		expect(
			await within(win).findByRole("heading", {
				name: "Network flows are off",
			}),
		).toBeTruthy();
	});

	it("Connectivity is the checks list that used to be Activity's Connectivity tab", async () => {
		const win = await open("/network/connectivity");
		expect(
			(await within(win).findAllByText("Cloudflare 1.1.1.1")).length,
		).toBeGreaterThan(0);
		expect(await within(win).findByText("Online")).toBeTruthy();
	});

	it("Speed is the speed test tab that used to be Activity's", async () => {
		const win = await open("/network/speed");
		expect(await within(win).findByText("143 Mbps")).toBeTruthy();
	});

	it("Automation holds the check editor and the speed-test schedule", async () => {
		const win = await open("/network/automation");
		expect(
			await within(win).findByRole("button", { name: "Add a check" }),
		).toBeTruthy();
		expect(await within(win).findByText("Speed test")).toBeTruthy();
		expect(
			await within(win).findByText("Currently every 6 hours"),
		).toBeTruthy();
	});

	it("Automation also holds the discovery settings", async () => {
		const win = await open("/network/automation");
		expect(await within(win).findByText("Discovery")).toBeTruthy();
		expect(
			await within(win).findByText("Currently every 5 minutes"),
		).toBeTruthy();
	});

	it("Devices lists the LAN's devices and the sidebar has the segments and the pinned devices", async () => {
		a.lan.topology.query.mockResolvedValue(topology());
		const win = await open("/network/devices");
		expect(
			(await within(win).findAllByText("Gaming PC")).length,
		).toBeGreaterThan(1);
		const segment = await within(win).findByRole("link", { name: /^LAN/ });
		expect(segment.getAttribute("href")).toBe("/network/devices?segment=lan");
		// Gaming PC is pinned: the WAKE section links to it
		const wake = await within(win).findByRole("link", {
			name: /Gaming PC.*asleep since/,
		});
		expect(wake.getAttribute("href")).toBe(
			"/network/devices/00%3A11%3A22%3A00%3A00%3A01",
		);
	});

	it("opens a device from the percent-encoded address the attention item links to", async () => {
		a.lan.device.query.mockResolvedValue(gamingPc());
		a.lan.presence.query.mockResolvedValue(presence());
		a.lan.wakeState.query.mockResolvedValue({
			state: "idle",
			sentAt: null,
			answeredAfterMs: null,
		});
		const win = await open("/network/devices/00%3A11%3A22%3A00%3A00%3A01");
		expect(
			await within(win).findByRole("heading", { name: "Gaming PC" }),
		).toBeTruthy();
		expect(a.lan.device.query).toHaveBeenCalledWith({
			mac: "00:11:22:00:00:01",
		});
		expect(
			await within(win).findByRole("button", { name: "Wake Gaming PC" }),
		).toBeTruthy();
	});

	it("the list filter link of the attention items shows the new devices", async () => {
		a.lan.topology.query.mockResolvedValue(topology());
		const win = await open("/network/devices?filter=new");
		expect(await within(win).findByText("Unknown thing")).toBeTruthy();
		expect(
			within(win).queryByText("Gaming PC", { selector: ".net-name-t" }),
		).toBeNull();
	});
});

describe("the old Activity addresses", () => {
	const redirectOf = (tab: string, search: Record<string, unknown>) => {
		// the page table's own rows: the row for `/activity/<tab>` renders a redirect element
		const row = activityPages.find((p) => p.path === `/activity/${tab}`);
		expect(row, tab).toBeDefined();
		const el = row?.render({
			params: {},
			search: row.validateSearch?.(search) ?? search,
		}) as {
			props: { to: string; search: unknown; replace: boolean };
		};
		return el.props;
	};

	it.each([
		["network", "/network/traffic"],
		["connectivity", "/network/connectivity"],
		["speed", "/network/speed"],
	])("/activity/%s redirects to %s and keeps the query", (tab, to) => {
		expect(redirectOf(tab, { x: "1" })).toMatchObject({
			to,
			search: { x: "1" },
			replace: true,
		});
		const row = activityPages.find((p) => p.path === `/activity/${tab}`);
		expect(row?.app).toBe("network");
		expect(row?.windowKey({}, {})).toBe("network");
	});

	it("/activity/connectivity lands on the Network app's Connectivity page, not in an Activity window", async () => {
		renderNative("/activity/connectivity?x=1", {
			device: "desktop",
			features: FEATURES,
		});
		const win = await screen.findByRole("region", { name: /^Network/ });
		expect(
			(await within(win).findAllByText("Cloudflare 1.1.1.1")).length,
		).toBeGreaterThan(0);
		expect(screen.queryByRole("region", { name: "Activity" })).toBeNull();
	});

	it("/activity/speed lands on the Speed page", async () => {
		renderNative("/activity/speed?x=1", {
			device: "desktop",
			features: FEATURES,
		});
		const win = await screen.findByRole("region", { name: /^Network/ });
		expect(await within(win).findByText("143 Mbps")).toBeTruthy();
	});

	it("/activity/network?dir=out lands on Traffic with its filter kept", async () => {
		vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
			() => fakeContext() as never,
		);
		answerWithData(a);
		renderNative("/activity/network?dir=out", {
			device: "desktop",
			features: FEATURES,
		});
		const win = await screen.findByRole("region", { name: /^Network/ });
		await within(win).findByRole("group", { name: "Totals" });
		await waitFor(() =>
			expect(a.netflows.query.query).toHaveBeenCalledWith(
				expect.objectContaining({ direction: "out" }),
			),
		);
	});
});

describe("accessibility", () => {
	it("the Connectivity page has no violations at phone width", async () => {
		mockViewport(true);
		const { container } = renderNative("/network/connectivity", {
			device: "phone",
			features: FEATURES,
		});
		await screen.findAllByText("Cloudflare 1.1.1.1");
		expect(
			await axe(container, {
				rules: {
					"color-contrast": { enabled: false },
					region: { enabled: false },
				},
			}),
		).toHaveProperty("violations", []);
	});
});
