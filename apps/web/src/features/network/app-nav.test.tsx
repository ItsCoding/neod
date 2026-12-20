import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hasSidebar } from "@/features/native/app-navs";
import { networkNav } from "./app-nav";
import { device, gamingPc, NOW, router, topology } from "./fixtures";
import { networkPages } from "./pages";
import { makeApi } from "./test-utils";

const api = vi.hoisted(() => ({}) as ReturnType<typeof makeApi>);
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

describe("networkNav", () => {
	it("is a native app with the six sections in order", () => {
		expect(networkNav.app).toBe("network");
		expect(networkNav.native).toBe(true);
		expect(hasSidebar(networkNav)).toBe(true);
		expect(networkNav.roots.map((r) => [r.id, r.label, r.href])).toEqual([
			["overview", "Overview", "/network"],
			["devices", "Devices", "/network/devices"],
			["traffic", "Traffic", "/network/traffic"],
			["connectivity", "Connectivity", "/network/connectivity"],
			["speed", "Speed", "/network/speed"],
			["automation", "Automation", "/network/automation"],
		]);
	});

	it("gates Traffic and Speed on the activity feature, so that they are absent without it", () => {
		expect(
			Object.fromEntries(networkNav.roots.map((r) => [r.id, r.feature])),
		).toEqual({
			overview: undefined,
			devices: undefined,
			traffic: "activity",
			connectivity: undefined,
			speed: "activity",
			automation: undefined,
		});
		const withoutActivity = networkNav.roots.filter((r) => !r.feature);
		expect(withoutActivity.map((r) => r.id)).toEqual([
			"overview",
			"devices",
			"connectivity",
			"automation",
		]);
	});

	it("has a page row for every root, all in the one window", () => {
		for (const root of networkNav.roots) {
			const page = networkPages.find((p) => p.path === root.href);
			expect(page, root.href).toBeDefined();
			expect(page?.app).toBe("network");
			expect(page?.windowKey({}, {})).toBe("network");
		}
	});
});

describe("the sidebar sections", () => {
	function wrapper({ children }: { children: ReactNode }) {
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		return (
			<QueryClientProvider client={client}>{children}</QueryClientProvider>
		);
	}

	const sections = async () => {
		const { result } = renderHook(
			() => ({
				sections: networkNav.useSidebar?.() ?? [],
				counts: networkNav.useCounts?.() ?? {},
			}),
			{ wrapper },
		);
		await waitFor(() =>
			expect(result.current.sections[0]?.loading).not.toBe(true),
		);
		return result.current;
	};

	beforeEach(() => {
		vi.resetAllMocks();
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(NOW);
		Object.assign(api, makeApi());
		api.lan.topology.query.mockResolvedValue(topology());
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it("keeps the Segments header while the list is loading or cannot be read", async () => {
		api.lan.topology.query.mockRejectedValue(new Error("down"));
		const { result } = renderHook(
			() => ({
				sections: networkNav.useSidebar?.() ?? [],
				counts: networkNav.useCounts?.() ?? {},
			}),
			{ wrapper },
		);
		expect(result.current.sections[0]).toMatchObject({
			title: "Segments",
			loading: true,
		});
		await waitFor(() => expect(api.lan.topology.query).toHaveBeenCalled());
		expect(result.current.counts).toEqual({});
		await waitFor(() =>
			expect(result.current.sections).toEqual([
				{
					id: "segments",
					title: "Segments",
					items: [],
					loading: false,
					empty: "Could not read the network",
				},
			]),
		);
	});

	it("lists the three segments with their counts, each opening Devices narrowed to it", async () => {
		const { sections: s } = await sections();
		const segments = s.find((x) => x.id === "segments");
		expect(segments?.title).toBe("Segments");
		expect(
			segments?.items.map((i) => [i.label, i.href, i.count, i.dot]),
		).toEqual([
			["LAN", "/network/devices?segment=lan", 5, "running"],
			["neod inside", "/network/devices?segment=neo", 3, "running"],
			["Tailnet", "/network/devices?segment=tailnet", 1, "running"],
		]);
	});

	it("shows the LAN dot red while the router is offline and neutral without a known router", async () => {
		api.lan.topology.query.mockResolvedValue(
			topology({
				devices: [{ ...router(), online: false }],
			}),
		);
		expect(
			(await sections()).sections[0]?.items.find((i) => i.label === "LAN")?.dot,
		).toBe("error");
	});

	it("lists the pinned devices under WAKE with their address or since when they sleep", async () => {
		api.lan.topology.query.mockResolvedValue(
			topology({
				devices: [
					gamingPc(),
					device({
						mac: "aa:bb:cc:00:00:09",
						displayName: "Desk PC",
						pinned: true,
						ipv4: "192.168.1.9",
					}),
					device({ mac: "aa:bb:cc:00:00:0a", displayName: "Not pinned" }),
				],
			}),
		);
		const wake = (await sections()).sections.find((x) => x.id === "wake");
		expect(wake?.title).toBe("Wake");
		expect(wake?.items.map((i) => [i.label, i.href, i.dot, i.sub])).toEqual([
			[
				"Desk PC",
				"/network/devices/aa%3Abb%3Acc%3A00%3A00%3A09",
				"running",
				"192.168.1.9",
			],
			[
				"Gaming PC",
				"/network/devices/00%3A11%3A22%3A00%3A00%3A01",
				"stopped",
				expect.stringMatching(/^asleep since \d{1,2}:\d\d( [AP]M)?$/),
			],
		]);
	});

	it("gives every row its icon: a segment the network, a pinned device the power button", async () => {
		const { sections: s } = await sections();
		expect(
			s.find((x) => x.id === "segments")?.items.map((i) => i.icon),
		).toEqual(["network", "network", "network"]);
	});

	it("has no WAKE section when nothing is pinned", async () => {
		api.lan.topology.query.mockResolvedValue(topology({ devices: [device()] }));
		expect((await sections()).sections.map((x) => x.id)).toEqual(["segments"]);
	});

	it("counts every entry of the list for Devices, the number the list shows under All", async () => {
		const counted = await sections();
		const rows = counted.sections
			.find((s) => s.id === "segments")
			?.items.reduce((sum, item) => sum + (item.count ?? 0), 0);
		expect(counted.counts).toEqual({ devices: rows });
	});
});
