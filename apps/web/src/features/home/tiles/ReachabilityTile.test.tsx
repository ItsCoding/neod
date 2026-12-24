import { screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import {
	gatewayStatus,
	renderNet,
	tailscaleStatus,
	unconfiguredGateway,
} from "@/features/settings/network/fixtures";
import { useFeatures } from "@/lib/features";
import { ReachabilityBody, reachabilityTile } from "./ReachabilityTile";

const api = vi.hoisted(() => ({
	features: { list: { query: vi.fn() } },
	network: {
		tailscale: { status: { query: vi.fn() } },
		gateway: { status: { query: vi.fn() } },
	},
	storage: { mounts: { list: { query: vi.fn() } } },
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));
// Links are plain anchors here: the router is not part of this test.
vi.mock("@/components/shell/nav", () => ({
	NavLink: ({ href, ...props }: { href: string }) => (
		<a href={href} {...props} />
	),
}));

beforeEach(() => {
	api.features.list.query.mockResolvedValue([
		"home",
		"settings",
		"settings.network",
		"gateway",
	]);
	api.network.tailscale.status.query.mockResolvedValue(tailscaleStatus());
	api.network.gateway.status.query.mockResolvedValue(gatewayStatus());
});

/** Where a press on the whole tile goes, once the features are known (before, the answer is the same for every host). */
function Target() {
	const features = useFeatures();
	const href = reachabilityTile.useOpen?.(undefined);
	return features ? <span>{href}</span> : null;
}

describe("ReachabilityBody", () => {
	it("lists the LAN, Tailscale and gateway rows from the status", async () => {
		renderNet(<ReachabilityBody conn="live" address="192.168.1.20:8080" />);
		expect(await screen.findByText("Tailscale")).toBeTruthy();
		expect(screen.getByText("LAN")).toBeTruthy();
		expect(screen.getByText("192.168.1.20:8080")).toBeTruthy();
		expect(screen.getByText("100.64.0.7")).toBeTruthy();
		expect(screen.getByText("Tailnet example-tailnet.ts.net")).toBeTruthy();
		expect(await screen.findByText("https://neo.lab.example.org")).toBeTruthy();
		expect(screen.getByText(/Certificate valid/)).toBeTruthy();
	});

	it("only the LAN row without the network features", async () => {
		api.features.list.query.mockResolvedValue(["home"]);
		renderNet(<ReachabilityBody conn="live" address="192.168.1.20:8080" />);
		expect(await screen.findByText("LAN")).toBeTruthy();
		expect(screen.queryByText("Tailscale")).toBeNull();
		expect(screen.queryByText("Gateway")).toBeNull();
		expect(api.network.gateway.status.query).not.toHaveBeenCalled();
	});

	it("a logged-out Tailscale and an unconfigured gateway say what to do", async () => {
		api.network.tailscale.status.query.mockResolvedValue(
			tailscaleStatus({ backend: "needs-login", ipv4: null }),
		);
		api.network.gateway.status.query.mockResolvedValue(unconfiguredGateway());
		renderNet(<ReachabilityBody conn="live" address="192.168.1.20:8080" />);
		expect(await screen.findByText("Not connected")).toBeTruthy();
		const link = await screen.findByRole("link", {
			name: "Set up in Settings › Names & DNS",
		});
		expect(link.getAttribute("href")).toBe("/settings/names");
	});

	it.each([
		{
			has: "the gateway",
			features: ["home", "settings.network", "gateway"],
			page: "names",
		},
		{
			has: "no gateway",
			features: ["home", "settings.network"],
			page: "tailscale",
		},
		{ has: "neither", features: ["home"], page: "names" },
	])(
		"as a whole opens /settings/$page with $has",
		async ({ features, page }) => {
			api.features.list.query.mockResolvedValue(features);
			renderNet(<Target />);
			expect(await screen.findByText(`/settings/${page}`)).toBeTruthy();
		},
	);

	it("adds the NAS row with the storage feature, and says when a share does not answer", async () => {
		api.features.list.query.mockResolvedValue(["home", "settings.storage"]);
		const status = (state: string) => ({
			name: "nas",
			state,
			since: 1,
			message: null,
			freeBytes: null,
			sizeBytes: null,
		});
		api.storage.mounts.list.query.mockResolvedValue([
			{
				spec: {
					name: "nas",
					server: "192.168.1.20",
					export: "/volume1/neo",
					version: "3",
					readOnly: false,
				},
				purposes: ["backup"],
				status: status("stalled"),
			},
		]);
		renderNet(<ReachabilityBody conn="live" address="192.168.1.20:8080" />);
		expect(await screen.findByText("NAS")).toBeTruthy();
		expect(screen.getByText("Not reachable")).toBeTruthy();
		expect(screen.getByText("nas not answering")).toBeTruthy();
	});

	it("has no NAS row without the storage feature", async () => {
		renderNet(<ReachabilityBody conn="live" address="192.168.1.20:8080" />);
		await screen.findByText("Tailscale");
		expect(screen.queryByText("NAS")).toBeNull();
		expect(api.storage.mounts.list.query).not.toHaveBeenCalled();
	});

	it("has no accessibility violations", async () => {
		const { container } = renderNet(
			<ReachabilityBody conn="live" address="192.168.1.20:8080" />,
		);
		await screen.findByText("Tailscale");
		expect((await axe(container)).violations).toEqual([]);
	});
});
