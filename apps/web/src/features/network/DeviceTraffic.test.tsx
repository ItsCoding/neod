import { screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockViewport } from "@/test/media";
import { DeviceTraffic } from "./DeviceTraffic";
import { device } from "./fixtures";
import { makeApi, renderNet } from "./test-utils";
import { result, row, status } from "./traffic/fixtures";

const api = vi.hoisted(() => ({}) as ReturnType<typeof makeApi>);
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

const IP = "192.168.1.21";

beforeEach(() => {
	vi.resetAllMocks();
	mockViewport(true);
	Object.assign(api, makeApi());
	api.netflows.status.query.mockResolvedValue(status());
	api.netflows.series.query.mockResolvedValue({ stepMs: 300_000, points: [] });
	api.netflows.query.query.mockResolvedValue(
		result({
			rows: [
				row({
					peerIp: IP,
					ownerLabel: "immich",
					bytesIn: 3_000_000,
					bytesOut: 1_000_000,
					port: 2283,
				}),
				row({
					peerIp: IP,
					owner: "stack:jellyfin",
					ownerLabel: "jellyfin",
					bytesIn: 500_000,
					bytesOut: 0,
					port: 8096,
				}),
				// the search matches addresses that merely contain the text
				row({ peerIp: "192.168.1.211", ownerLabel: "other", bytesIn: 9e9 }),
			],
			total: 3,
		}),
	);
});

describe("the device's traffic", () => {
	it("asks for the flows of the device's IPv4 address over the last 24 hours", async () => {
		renderNet(<DeviceTraffic device={device({ ipv4: IP })} />);
		await screen.findByText("immich");
		expect(api.netflows.query.query).toHaveBeenCalledWith(
			expect.objectContaining({ range: "24h", search: IP }),
		);
	});

	it("sums and lists only the flows of exactly that address", async () => {
		renderNet(<DeviceTraffic device={device({ ipv4: IP })} />);
		expect(await screen.findByText("Received 3.5 MB")).toBeTruthy();
		expect(screen.getByText("Sent 1 MB")).toBeTruthy();
		expect(screen.getByText("jellyfin")).toBeTruthy();
		expect(screen.queryByText("other")).toBeNull();
	});

	it("draws the history of the busiest flow", async () => {
		renderNet(<DeviceTraffic device={device({ ipv4: IP })} />);
		await waitFor(() =>
			expect(api.netflows.series.query).toHaveBeenCalledWith(
				expect.objectContaining({ peerIp: IP, port: 2283, range: "24h" }),
			),
		);
		expect(
			await screen.findByRole("img", { name: /busiest flow/ }),
		).toBeTruthy();
	});

	it("links to Traffic with the address as the search", async () => {
		renderNet(<DeviceTraffic device={device({ ipv4: IP })} />);
		const link = await screen.findByRole("link", { name: "Open in Traffic" });
		expect(link.getAttribute("href")).toBe(`/network/traffic?q=${IP}`);
	});

	it("says when there was no traffic", async () => {
		api.netflows.query.query.mockResolvedValue(result({ rows: [], total: 0 }));
		renderNet(<DeviceTraffic device={device({ ipv4: IP })} />);
		expect(
			await screen.findByText("No traffic with neod in the last 24 hours."),
		).toBeTruthy();
	});

	it("is hidden while Traffic is off", async () => {
		api.netflows.status.query.mockResolvedValue(status({ enabled: false }));
		const { container } = renderNet(
			<DeviceTraffic device={device({ ipv4: IP })} />,
		);
		await waitFor(() => expect(api.netflows.status.query).toHaveBeenCalled());
		expect(container.querySelector(".card")).toBeNull();
		expect(api.netflows.query.query).not.toHaveBeenCalled();
	});

	it("is hidden for a device without an IPv4 address", async () => {
		const { container } = renderNet(
			<DeviceTraffic device={device({ ipv4: null })} />,
		);
		await waitFor(() => expect(api.netflows.status.query).toHaveBeenCalled());
		expect(container.querySelector(".card")).toBeNull();
		expect(api.netflows.query.query).not.toHaveBeenCalled();
	});
});
