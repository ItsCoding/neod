import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { DnsModePanel } from "./DnsModePanel";
import { dnsStatus, renderNet, verifyResult } from "./fixtures";
import { TailscaleSteps } from "./TailscaleSteps";

const api = vi.hoisted(() => ({
	network: {
		dns: { setEnabled: { mutate: vi.fn() }, verify: { mutate: vi.fn() } },
	},
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

beforeEach(() => {
	api.network.dns.setEnabled.mutate.mockReset();
	api.network.dns.verify.mutate.mockReset();
});

const panel = (enabled = true) => (
	<DnsModePanel
		mode="tailscale"
		title="Tailscale mode"
		desc="Devices on your tailnet"
		icon="network"
		instance={{ ...dnsStatus().tailscale, enabled }}
		zone="lab.example.org"
		panelLabel="Set up split DNS in Tailscale"
	>
		<TailscaleSteps ip="100.64.0.7" zone="lab.example.org" />
	</DnsModePanel>
);

describe("DnsModePanel", () => {
	it("verify renders pass/warn/fail with fixes", async () => {
		const user = userEvent.setup();
		api.network.dns.verify.mutate.mockResolvedValue(verifyResult());
		renderNet(panel());
		await user.click(screen.getByRole("button", { name: "Verify" }));
		const list = await screen.findByRole("list", { name: "Verify results" });
		const rows = within(list).getAllByRole("listitem");
		expect(rows).toHaveLength(3);
		expect(rows[0]?.textContent).toContain("(pass)");
		expect(rows[1]?.textContent).toContain("(warn)");
		expect(rows[1]?.textContent).toContain("Delete the record at Cloudflare.");
		expect(rows[2]?.textContent).toContain("(fail)");
		expect(rows[2]?.textContent).toContain(
			"Restrict to domain: lab.example.org",
		);
		expect(api.network.dns.verify.mutate).toHaveBeenCalledWith({
			mode: "tailscale",
		});
	});

	it("steps show the live tailscale ip", async () => {
		const user = userEvent.setup();
		renderNet(panel());
		await user.click(
			screen.getByRole("button", { name: "Set up split DNS in Tailscale" }),
		);
		expect(screen.getAllByText("100.64.0.7").length).toBeGreaterThan(1);
		expect(screen.getAllByText("lab.example.org").length).toBeGreaterThan(0);
		expect(
			screen.getByRole("button", { name: "Copy Nameserver" }),
		).toBeTruthy();
	});

	it("the switch asks the server and shows its refusal", async () => {
		const user = userEvent.setup();
		api.network.dns.setEnabled.mutate.mockRejectedValue(
			new Error("Tailscale has no address; log in to Tailscale first"),
		);
		renderNet(panel(false));
		await user.click(screen.getByRole("switch", { name: "Tailscale mode" }));
		await waitFor(() =>
			expect(api.network.dns.setEnabled.mutate).toHaveBeenCalledWith({
				mode: "tailscale",
				enabled: true,
			}),
		);
		expect((await screen.findByRole("alert")).textContent).toContain(
			"log in to Tailscale first",
		);
	});

	it("an instance that is off cannot be verified", () => {
		renderNet(panel(false));
		expect(
			(screen.getByRole("button", { name: "Verify" }) as HTMLButtonElement)
				.disabled,
		).toBe(true);
		expect(screen.getByText("Off, not listening")).toBeTruthy();
	});

	it("has no accessibility violations", async () => {
		const { container } = renderNet(panel());
		expect((await axe(container)).violations).toEqual([]);
	});
});
