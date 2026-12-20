import { screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { status as connStatus } from "@/features/connectivity/fixtures";
import { makeApi as connectivityApi } from "@/features/connectivity/test-utils";
import { run, state } from "@/features/speedtest/fixtures";
import { makeApi as speedApi } from "@/features/speedtest/test-utils";
import { renderNative } from "@/test/render-native";
import { device, HOME, topology } from "./overview/fixtures";

const api = vi.hoisted(
	() =>
		({}) as Record<string, unknown> & {
			features: { list: { query: import("vitest").Mock } };
		},
);
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

// biome-ignore lint/suspicious/noExplicitAny: the merged test double of three features
const a = api as any;

const FEATURES = ["home", "activity", "settings"] as const;

beforeEach(() => {
	vi.resetAllMocks();
	localStorage.clear();
	Object.assign(api, connectivityApi(), speedApi());
	a.host = {
		info: { query: vi.fn().mockResolvedValue({ hostname: "neo-host" }) },
	};
	a.activity = {
		live: { subscribe: vi.fn().mockReturnValue({ unsubscribe: vi.fn() }) },
	};
	a.jobs = {
		watch: { subscribe: vi.fn().mockReturnValue({ unsubscribe: vi.fn() }) },
	};
	a.netflows = {
		status: { query: vi.fn().mockResolvedValue({ enabled: false }) },
	};
	a.connectivity.status.query.mockResolvedValue(connStatus());
	a.connectivity.watch.subscribe.mockReturnValue({ unsubscribe: vi.fn() });
	a.speedtest.state.query.mockResolvedValue(state());
	a.speedtest.latest.query.mockResolvedValue(run());
	a.lan = {
		topology: { query: vi.fn().mockResolvedValue(HOME) },
		graph: { query: vi.fn().mockResolvedValue({}) },
		setPosition: { mutate: vi.fn().mockResolvedValue(undefined) },
		resetLayout: { mutate: vi.fn().mockResolvedValue(undefined) },
		wakeState: {
			query: vi.fn().mockResolvedValue({
				state: "idle",
				sentAt: null,
				answeredAfterMs: null,
			}),
		},
	};
});

async function open() {
	renderNative("/network", { device: "desktop", features: FEATURES });
	const win = await screen.findByRole("region", { name: "Network" });
	await waitFor(() =>
		expect(win.querySelector('[data-app-frame="network"]')).not.toBeNull(),
	);
	return win;
}

describe("the Network Overview", () => {
	it("shows the status strip above the graph", async () => {
		const win = await open();
		expect(
			await within(win).findByRole("link", { name: /Internet up/ }),
		).toBeTruthy();
		expect(
			await within(win).findByRole("link", { name: /143 Mbps down/ }),
		).toBeTruthy();
		expect(
			await within(win).findByRole("group", { name: "Network map" }),
		).toBeTruthy();
		expect(await within(win).findByText("Laptop")).toBeTruthy();
	});

	it("says a pinned device is asleep and links to its page", async () => {
		const win = await open();
		const link = await within(win).findByRole("link", {
			name: "Gaming PC is asleep",
		});
		expect(link.getAttribute("href")).toBe(
			"/network/devices/00%3A11%3A22%3A00%3A00%3A01",
		);
	});

	it("gives an asleep pinned device a Wake button", async () => {
		const win = await open();
		expect(
			await within(win).findByRole("button", { name: "Wake Gaming PC" }),
		).toBeTruthy();
	});

	it("counts the new devices and links to the filtered list", async () => {
		a.lan.topology.query.mockResolvedValue(
			topology({
				devices: [
					device({ mac: "aa:bb:cc:00:00:01", known: false, isNew: true }),
					device({ mac: "aa:bb:cc:00:00:02", known: false, isNew: true }),
					// not known, but no alert (a neo machine, or a muted private address): not counted
					device({ mac: "aa:bb:cc:00:00:04", known: false, isNew: false }),
					device({ mac: "aa:bb:cc:00:00:03" }),
				],
			}),
		);
		const win = await open();
		const link = await within(win).findByRole("link", {
			name: "2 new devices",
		});
		expect(link.getAttribute("href")).toBe("/network/devices?filter=new");
		expect(within(win).queryByText(/is asleep/)).toBeNull();
	});

	it("has no note line when nothing needs attention", async () => {
		a.lan.topology.query.mockResolvedValue(topology({ devices: [] }));
		const win = await open();
		await within(win).findByRole("group", { name: "Network map" });
		expect(win.querySelector(".net-note")).toBeNull();
	});

	it("shows a skeleton, not the graph, until the saved positions are there too", async () => {
		let answer: (value: Record<string, never>) => void = () => {};
		a.lan.graph.query.mockImplementation(
			() =>
				new Promise((resolve) => {
					answer = resolve;
				}),
		);
		const win = await open();
		await waitFor(() => expect(a.lan.topology.query).toHaveBeenCalled());
		await within(win).findByText("Loading…");
		expect(
			within(win).queryByRole("group", { name: "Network map" }),
		).toBeNull();
		answer({});
		expect(
			await within(win).findByRole("group", { name: "Network map" }),
		).toBeTruthy();
	});

	it("says so when the map cannot be loaded", async () => {
		a.lan.topology.query.mockRejectedValue(new Error("down"));
		const win = await open();
		expect(
			await within(win).findByText("The network map could not be loaded"),
		).toBeTruthy();
	});
});
