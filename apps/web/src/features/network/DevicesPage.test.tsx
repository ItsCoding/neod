import { APP_IDS } from "@neo/shared";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AccessProvider } from "@/features/access/useAccess";
import { mockViewport } from "@/test/media";
import { DevicesPage } from "./DevicesPage";
import { NOW, topology } from "./fixtures";
import { makeApi, renderNet } from "./test-utils";

const api = vi.hoisted(() => ({}) as ReturnType<typeof makeApi>);
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

beforeEach(() => {
	vi.resetAllMocks();
	// only the clock: the query client and user-event keep their timers
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(NOW);
	mockViewport(true);
	Object.assign(api, makeApi());
	api.lan.topology.query.mockResolvedValue(topology());
	api.lan.add.mutate.mockResolvedValue({ displayName: "Test box" });
});

afterEach(() => {
	vi.useRealTimers();
});

const names = () =>
	[...document.querySelectorAll(".net-name-t")].map((e) => e.textContent);

async function open(path = "/") {
	renderNet(<DevicesPage />, path);
	await waitFor(() => expect(names().length).toBeGreaterThan(0));
}

describe("the Devices table", () => {
	it("lists online devices first, then by name", async () => {
		await open();
		expect(names()).toEqual([
			"immich_default",
			"Laptop",
			"Router",
			"Unknown thing",
			"Windows 11",
			"Gaming PC",
			"Lab VM",
			"neo-phone",
			"Zed phone",
		]);
	});

	it("shows the maker, IP and MAC of a device, and when it was last seen", async () => {
		await open();
		const row = screen.getByText("Zed phone").closest("tr") as HTMLElement;
		expect(within(row).getByText("aa:bb:cc:00:00:02")).toBeTruthy();
		expect(within(row).getByText("192.168.1.22")).toBeTruthy();
		expect(within(row).getByText("3 h ago")).toBeTruthy();
		expect(row.getAttribute("data-href")).toBe(
			"/network/devices/aa%3Abb%3Acc%3A00%3A00%3A02",
		);
	});

	it("narrows to a segment from the address", async () => {
		await open("/?segment=lan");
		expect(names()).toEqual([
			"Laptop",
			"Router",
			"Unknown thing",
			"Gaming PC",
			"Zed phone",
		]);
	});

	it("shows what lives inside neod: machines and Docker networks", async () => {
		await open("/?segment=neo");
		expect(names()).toEqual(["immich_default", "Windows 11", "Lab VM"]);
	});

	it("shows the tailnet peers", async () => {
		await open("/?segment=tailnet");
		expect(names()).toEqual(["neo-phone"]);
		expect(screen.getByText("100.101.102.103")).toBeTruthy();
	});

	it("filter=new shows only the devices nobody has looked at, with a way back", async () => {
		await open("/?filter=new");
		expect(names()).toEqual(["Unknown thing"]);
		await userEvent.click(
			screen.getByRole("button", { name: "Remove New devices" }),
		);
		await waitFor(() => expect(names()).toHaveLength(9));
	});

	it("marks a private (per-network) MAC address", async () => {
		await open("/?filter=new");
		expect(screen.getByText("private address")).toBeTruthy();
	});

	it("searches by name, maker, address and MAC", async () => {
		await open();
		await userEvent.type(screen.getByLabelText("Search devices"), "ubiquiti");
		expect(names()).toEqual(["Router"]);
		await userEvent.clear(screen.getByLabelText("Search devices"));
		await userEvent.type(
			screen.getByLabelText("Search devices"),
			"192.168.1.31",
		);
		expect(names()).toEqual(["Gaming PC"]);
	});

	it("says so when nothing matches", async () => {
		await open();
		await userEvent.type(screen.getByLabelText("Search devices"), "zzzz");
		expect(await screen.findByText("No device matches")).toBeTruthy();
	});

	it("says when discovery has found nothing yet", async () => {
		api.lan.topology.query.mockResolvedValue(
			topology({
				devices: [],
				inside: { bridgedVms: [], natVms: [], docker: [] },
				tailnet: [],
			}),
		);
		renderNet(<DevicesPage />);
		expect(
			await screen.findByText("Devices appear here once discovery runs."),
		).toBeTruthy();
	});

	it("explains a refused sweep", async () => {
		api.lan.topology.query.mockResolvedValue(
			topology({
				lan: {
					iface: "br0",
					address: "192.168.1.10",
					prefix: 16,
					sweep: "refused",
					refusal: "The network is larger than a /22.",
				},
			}),
		);
		await open();
		expect(
			screen.getByText(/The network is larger than a \/22\./),
		).toBeTruthy();
	});

	it("shows the server's error when the list cannot be read", async () => {
		api.lan.topology.query.mockRejectedValue(new Error("Broken"));
		renderNet(<DevicesPage />);
		expect(await screen.findByText("Broken")).toBeTruthy();
	});
});

describe("the Add device button", () => {
	it("opens the dialog", async () => {
		await open();
		await userEvent.click(screen.getByRole("button", { name: "Add device" }));
		expect(await screen.findByRole("dialog")).toBeTruthy();
	});
});

describe("at the view level", () => {
	const mine = (level: string) => ({
		network: "tailscale",
		ip: "100.101.102.103",
		levels: {
			...Object.fromEntries(APP_IDS.map((app) => [app, "full"])),
			network: level,
		},
		totpEnrolled: false,
		unlocks: [],
	});

	it("disables adding and says the app is view only", async () => {
		api.access.mine.query.mockResolvedValue(mine("view"));
		renderNet(
			<AccessProvider>
				<DevicesPage />
			</AccessProvider>,
		);
		await screen.findByText("Laptop");
		expect(
			(screen.getByRole("button", { name: "Add device" }) as HTMLButtonElement)
				.disabled,
		).toBe(true);
		expect(await screen.findByText(/View only from Tailscale/)).toBeTruthy();
	});

	it("keeps adding enabled when the app may be changed", async () => {
		api.access.mine.query.mockResolvedValue(mine("full"));
		renderNet(
			<AccessProvider>
				<DevicesPage />
			</AccessProvider>,
		);
		await screen.findByText("Laptop");
		expect(
			(screen.getByRole("button", { name: "Add device" }) as HTMLButtonElement)
				.disabled,
		).toBe(false);
		expect(screen.queryByText(/View only/)).toBeNull();
	});
});
