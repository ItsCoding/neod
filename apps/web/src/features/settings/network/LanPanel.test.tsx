import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { dnsStatus, renderNet } from "./fixtures";
import { LanPanel } from "./LanPanel";

const api = vi.hoisted(() => ({
	network: {
		dns: {
			setEnabled: { mutate: vi.fn() },
			verify: { mutate: vi.fn() },
			lan: { update: { mutate: vi.fn() } },
			publicWildcard: { set: { mutate: vi.fn() } },
			routerGuide: { query: vi.fn() },
		},
	},
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

const guide = (kind: string) => ({
	kind,
	steps:
		kind === "unifi"
			? [
					{
						title: "Forward the zone to neod (preferred)",
						body: "Create a record of type Forward Domain.",
						values: [
							{ label: "Domain", value: "lab.example.org" },
							{ label: "Server (this host)", value: "192.168.1.20" },
						],
						caution: null,
					},
					{
						title: "Check what can get in the way",
						body: "Ad Blocking and Content Filtering.",
						values: [],
						caution: "If this host is off, names stop resolving.",
					},
				]
			: [
					{
						title: "Conditional forwarding (preferred)",
						body: "Forward the zone.",
						values: [],
						caution: null,
					},
				],
});

const lanOn = (over: object = {}) =>
	dnsStatus({
		lan: {
			enabled: true,
			active: true,
			listen: "192.168.1.20",
			answer: "192.168.1.20",
			message: null,
		},
		lanSettings: {
			upstreams: [],
			effective: ["192.168.1.1"],
			publicWildcard: false,
		},
		...over,
	});

const panel = (status = lanOn()) => (
	<LanPanel status={status} zone="lab.example.org" lanIp="192.168.1.20" />
);

beforeEach(() => {
	for (const m of [
		api.network.dns.setEnabled.mutate,
		api.network.dns.verify.mutate,
		api.network.dns.lan.update.mutate,
		api.network.dns.publicWildcard.set.mutate,
		api.network.dns.routerGuide.query,
	])
		m.mockReset();
	api.network.dns.routerGuide.query.mockImplementation(
		async ({ kind }: { kind: string }) => guide(kind),
	);
});

describe("LanPanel", () => {
	it("shows the LAN address it answers and the upstreams in use", () => {
		renderNet(panel());
		expect(screen.getByText("Listening on 192.168.1.20:53")).toBeTruthy();
		expect(screen.getByText("192.168.1.1")).toBeTruthy();
		expect(screen.getByText(/this host's own resolvers/)).toBeTruthy();
	});

	it("the guide offers UniFi first and the generic page second", async () => {
		const user = userEvent.setup();
		renderNet(panel());
		await user.click(
			screen.getByRole("button", { name: "Set up your router" }),
		);
		const buttons = within(
			screen.getByRole("group", { name: "Router" }),
		).getAllByRole("button");
		expect(buttons.map((b) => b.textContent)).toEqual([
			"UniFi / UCG",
			"Other router",
		]);
		expect(buttons[0]?.getAttribute("aria-pressed")).toBe("true");
		expect(
			await screen.findByText("Forward the zone to neod (preferred)"),
		).toBeTruthy();
		expect(api.network.dns.routerGuide.query).toHaveBeenCalledWith({
			kind: "unifi",
		});
		// values are copyable, cautions are called out
		expect(screen.getByRole("button", { name: "Copy Domain" })).toBeTruthy();
		expect(screen.getByText(/names stop resolving/)).toBeTruthy();
		await user.click(buttons[1] as HTMLElement);
		expect(
			await screen.findByText("Conditional forwarding (preferred)"),
		).toBeTruthy();
		expect(api.network.dns.routerGuide.query).toHaveBeenCalledWith({
			kind: "generic",
		});
	});

	it("verify renders the router path failure with its fix", async () => {
		const user = userEvent.setup();
		api.network.dns.verify.mutate.mockResolvedValue({
			mode: "lan",
			at: 1,
			checks: [
				{
					id: "router-path",
					label: "The router forwards the zone to neod",
					state: "fail",
					detail:
						"The router drops private answers (DNS rebind protection): add an exception for lab.example.org.",
					fix: "Open the router guide below and follow the steps, then press Verify again.",
				},
				{
					id: "client-notes",
					label: "Notes for devices",
					state: "pass",
					detail:
						"Android Private DNS and browser DNS-over-HTTPS bypass the router.",
					fix: null,
				},
			],
		});
		renderNet(panel());
		await user.click(screen.getByRole("button", { name: "Verify" }));
		const list = await screen.findByRole("list", { name: "Verify results" });
		expect(list.textContent).toContain("drops private answers");
		expect(list.textContent).toContain("router guide");
		expect(list.textContent).toContain("DNS-over-HTTPS");
		expect(api.network.dns.verify.mutate).toHaveBeenCalledWith({ mode: "lan" });
	});

	it("saving upstreams sends the list; a bad address is refused in the browser", async () => {
		const user = userEvent.setup();
		api.network.dns.lan.update.mutate.mockResolvedValue(lanOn());
		renderNet(panel());
		await user.click(screen.getByRole("button", { name: "Change resolvers" }));
		const input = screen.getByLabelText("Upstream resolvers");
		await user.type(input, "127.0.0.1");
		await user.click(screen.getByRole("button", { name: "Save" }));
		expect((await screen.findByRole("alert")).textContent).toContain(
			"127.0.0.1",
		);
		expect(api.network.dns.lan.update.mutate).not.toHaveBeenCalled();
		await user.clear(input);
		await user.type(input, "9.9.9.9, 192.168.1.1");
		await user.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() =>
			expect(api.network.dns.lan.update.mutate).toHaveBeenCalledWith({
				upstreams: ["9.9.9.9", "192.168.1.1"],
			}),
		);
	});

	it("'use this host's resolvers' sends an empty list", async () => {
		const user = userEvent.setup();
		api.network.dns.lan.update.mutate.mockResolvedValue(lanOn());
		renderNet(
			panel(
				lanOn({
					lanSettings: {
						upstreams: ["9.9.9.9"],
						effective: ["9.9.9.9"],
						publicWildcard: false,
					},
				}),
			),
		);
		await user.click(screen.getByRole("button", { name: "Change resolvers" }));
		await user.click(
			screen.getByRole("button", { name: "Use this host's resolvers" }),
		);
		await waitFor(() =>
			expect(api.network.dns.lan.update.mutate).toHaveBeenCalledWith({
				upstreams: [],
			}),
		);
	});

	it("wildcard dialog explains what becomes public: only a private IP, no names", async () => {
		const user = userEvent.setup();
		api.network.dns.publicWildcard.set.mutate.mockResolvedValue(lanOn());
		renderNet(panel());
		await user.click(
			screen.getByRole("button", { name: "Use a public wildcard instead…" }),
		);
		const dialog = await screen.findByRole("dialog");
		expect(dialog.textContent).toContain("*.lab.example.org");
		expect(dialog.textContent).toContain("192.168.1.20");
		expect(dialog.textContent).toContain("Only a private address");
		expect(dialog.textContent).toContain("No names are published");
		expect(dialog.textContent).toContain("not proxied");
		expect(api.network.dns.publicWildcard.set.mutate).not.toHaveBeenCalled();
		await user.click(
			within(dialog).getByRole("button", { name: "Publish the record" }),
		);
		await waitFor(() =>
			expect(api.network.dns.publicWildcard.set.mutate).toHaveBeenCalledWith({
				enabled: true,
			}),
		);
	});

	it("with the wildcard on it says so and offers to delete the record", async () => {
		const user = userEvent.setup();
		api.network.dns.publicWildcard.set.mutate.mockResolvedValue(lanOn());
		renderNet(
			panel(
				lanOn({
					lan: {
						enabled: false,
						active: false,
						listen: null,
						answer: null,
						message: "Off while the public wildcard answers instead",
					},
					lanSettings: {
						upstreams: [],
						effective: ["192.168.1.1"],
						publicWildcard: true,
					},
				}),
			),
		);
		expect(screen.getByText(/Public wildcard on/)).toBeTruthy();
		expect(
			screen.getByText("Off while the public wildcard answers instead"),
		).toBeTruthy();
		await user.click(
			screen.getByRole("button", { name: "Turn off the public wildcard…" }),
		);
		const dialog = await screen.findByRole("dialog");
		await user.click(
			within(dialog).getByRole("button", { name: "Delete the record" }),
		);
		await waitFor(() =>
			expect(api.network.dns.publicWildcard.set.mutate).toHaveBeenCalledWith({
				enabled: false,
			}),
		);
	});

	it("a refusal from Cloudflare is shown and the dialog closes", async () => {
		const user = userEvent.setup();
		api.network.dns.publicWildcard.set.mutate.mockRejectedValue(
			new Error("The token cannot edit DNS records in this zone"),
		);
		renderNet(panel());
		await user.click(
			screen.getByRole("button", { name: "Use a public wildcard instead…" }),
		);
		await user.click(
			within(await screen.findByRole("dialog")).getByRole("button", {
				name: "Publish the record",
			}),
		);
		const alerts = await screen.findAllByRole("alert");
		expect(alerts.some((a) => a.textContent?.includes("cannot edit DNS"))).toBe(
			true,
		);
	});

	it("has no accessibility violations", async () => {
		const user = userEvent.setup();
		const { container } = renderNet(panel());
		await user.click(
			screen.getByRole("button", { name: "Set up your router" }),
		);
		await screen.findByText("Forward the zone to neod (preferred)");
		expect((await axe(container)).violations).toEqual([]);
	});
});
