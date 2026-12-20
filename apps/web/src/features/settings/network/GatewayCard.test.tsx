import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { gatewayStatus, renderNet, unconfiguredGateway } from "./fixtures";
import { GatewayCard } from "./GatewayCard";

const api = vi.hoisted(() => ({
	network: {
		gateway: {
			checkToken: { mutate: vi.fn() },
			configure: { mutate: vi.fn() },
			renew: { mutate: vi.fn() },
			applyNow: { mutate: vi.fn() },
			disable: { mutate: vi.fn() },
		},
	},
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

const TOKEN = "cfut_SECRET0123456789abcdefghijklmnopqrstuv";

beforeEach(() => {
	api.network.gateway.checkToken.mutate.mockReset();
	api.network.gateway.configure.mutate.mockReset();
	api.network.gateway.renew.mutate.mockReset();
	api.network.gateway.applyNow.mutate.mockReset();
	api.network.gateway.disable.mutate.mockReset();
});

async function fillNames(user: ReturnType<typeof userEvent.setup>) {
	await user.type(screen.getByLabelText("Base domain"), "example.org");
	await user.type(screen.getByLabelText("Cloudflare API token"), TOKEN);
}

describe("GatewayCard", () => {
	it("the token is never rendered back", async () => {
		const user = userEvent.setup();
		const saved = gatewayStatus();
		api.network.gateway.configure.mutate.mockResolvedValue(saved);
		const { container } = renderNet(
			<GatewayCard status={unconfiguredGateway()} />,
		);
		await fillNames(user);
		const input = screen.getByLabelText("Cloudflare API token");
		// A password input: the text is not shown on screen.
		expect(input.getAttribute("type")).toBe("password");
		await user.click(
			screen.getByRole("button", { name: "Set up names and certificate" }),
		);
		await waitFor(() =>
			expect(api.network.gateway.configure.mutate).toHaveBeenCalled(),
		);
		// After sending, the field is empty and nothing in the page holds the token.
		await waitFor(() => expect((input as HTMLInputElement).value).toBe(""));
		expect(container.innerHTML).not.toContain(TOKEN);
		expect(screen.queryByDisplayValue(TOKEN)).toBeNull();
	});

	it("a saved token shows only its last four characters", () => {
		const { container } = renderNet(<GatewayCard status={gatewayStatus()} />);
		expect(screen.getByText(/•••• WxYz/)).toBeTruthy();
		expect(
			screen.getByText(/Valid, Zone:DNS:Edit on example\.org/),
		).toBeTruthy();
		expect(container.querySelector("input[type=password]")).toBeNull();
	});

	it("check shows the zone", async () => {
		const user = userEvent.setup();
		api.network.gateway.checkToken.mutate.mockResolvedValue({
			zone: "example.org",
		});
		renderNet(<GatewayCard status={unconfiguredGateway()} />);
		await fillNames(user);
		await user.click(screen.getByRole("button", { name: "Test token" }));
		expect(await screen.findByText("Token works for example.org")).toBeTruthy();
		expect(api.network.gateway.checkToken.mutate).toHaveBeenCalledWith({
			base: "example.org",
			token: TOKEN,
		});
	});

	it("a refused token shows the server's sentence", async () => {
		const user = userEvent.setup();
		api.network.gateway.checkToken.mutate.mockRejectedValue(
			new Error("The token cannot edit DNS records in example.org"),
		);
		renderNet(<GatewayCard status={unconfiguredGateway()} />);
		await fillNames(user);
		await user.click(screen.getByRole("button", { name: "Test token" }));
		expect(
			await screen.findByText(
				"The token cannot edit DNS records in example.org",
			),
		).toBeTruthy();
	});

	it("configure sends names and token once", async () => {
		const user = userEvent.setup();
		api.network.gateway.configure.mutate.mockResolvedValue(gatewayStatus());
		renderNet(<GatewayCard status={unconfiguredGateway()} />);
		await fillNames(user);
		await user.click(
			screen.getByRole("button", { name: "Set up names and certificate" }),
		);
		await waitFor(() =>
			expect(api.network.gateway.configure.mutate).toHaveBeenCalledTimes(1),
		);
		expect(api.network.gateway.configure.mutate).toHaveBeenCalledWith({
			names: { base: "example.org", sub: "lab" },
			token: TOKEN,
		});
	});

	it("names without a change do not send the saved token again", async () => {
		const user = userEvent.setup();
		api.network.gateway.configure.mutate.mockResolvedValue(gatewayStatus());
		renderNet(<GatewayCard status={gatewayStatus()} />);
		await user.clear(screen.getByLabelText("Internal sub-domain"));
		await user.type(screen.getByLabelText("Internal sub-domain"), "home");
		await user.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() =>
			expect(api.network.gateway.configure.mutate).toHaveBeenCalledWith({
				names: { base: "example.org", sub: "home" },
			}),
		);
	});

	it("while the panel is locked the names are read-only with the reason, and the token can still be replaced", async () => {
		const user = userEvent.setup();
		api.network.gateway.configure.mutate.mockResolvedValue(
			gatewayStatus({ locked: true }),
		);
		renderNet(<GatewayCard status={gatewayStatus({ locked: true })} />);
		const base = screen.getByLabelText("Base domain") as HTMLInputElement;
		const sub = screen.getByLabelText(
			"Internal sub-domain",
		) as HTMLInputElement;
		expect(base.readOnly).toBe(true);
		expect(sub.readOnly).toBe(true);
		expect(screen.getAllByText(/sudo neo gateway unlock/)).toHaveLength(2);
		// Typing changes nothing in a read-only field.
		await user.type(sub, "home");
		expect(sub.value).toBe("lab");
		expect(
			(
				screen.getByRole("button", {
					name: "Save",
				}) as HTMLButtonElement
			).disabled,
		).toBe(true);
		await user.click(screen.getByRole("button", { name: /Replace/ }));
		await user.type(screen.getByLabelText("Cloudflare API token"), TOKEN);
		await user.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() =>
			expect(api.network.gateway.configure.mutate).toHaveBeenCalledWith({
				names: { base: "example.org", sub: "lab" },
				token: TOKEN,
			}),
		);
	});

	it("unlocked, the names stay editable", () => {
		renderNet(<GatewayCard status={gatewayStatus()} />);
		expect(
			(screen.getByLabelText("Base domain") as HTMLInputElement).readOnly,
		).toBe(false);
		expect(screen.queryByText(/sudo neo gateway unlock/)).toBeNull();
	});

	it("a bad domain is refused before the request", async () => {
		const user = userEvent.setup();
		renderNet(<GatewayCard status={unconfiguredGateway()} />);
		await user.type(screen.getByLabelText("Base domain"), "not a domain{x}");
		await user.type(screen.getByLabelText("Cloudflare API token"), TOKEN);
		await user.click(
			screen.getByRole("button", { name: "Set up names and certificate" }),
		);
		expect((await screen.findByRole("alert")).textContent).toContain(
			"Enter the domain you own",
		);
		expect(api.network.gateway.configure.mutate).not.toHaveBeenCalled();
	});

	it("renew calls renew", async () => {
		const user = userEvent.setup();
		api.network.gateway.renew.mutate.mockResolvedValue({ ok: true });
		renderNet(<GatewayCard status={gatewayStatus()} />);
		await user.click(
			screen.getByRole("button", { name: "Renew certificate now" }),
		);
		await waitFor(() =>
			expect(api.network.gateway.renew.mutate).toHaveBeenCalledTimes(1),
		);
	});

	it("shows the certificate and Caddy badges", () => {
		renderNet(<GatewayCard status={gatewayStatus()} />);
		expect(screen.getByText("Gateway · Caddy running")).toBeTruthy();
		expect(screen.getByText(/Certificate valid · 7\d days? left/)).toBeTruthy();
	});

	it("re-apply now asks the server to apply the configuration and says so", async () => {
		const user = userEvent.setup();
		api.network.gateway.applyNow.mutate.mockResolvedValue({
			ok: true,
			changed: false,
			message: null,
		});
		renderNet(<GatewayCard status={gatewayStatus()} />);
		await user.click(screen.getByRole("button", { name: "Re-apply now" }));
		await waitFor(() =>
			expect(api.network.gateway.applyNow.mutate).toHaveBeenCalledTimes(1),
		);
		expect(await screen.findByText("Already up to date")).toBeTruthy();
	});

	it("turning the gateway off stays disabled until the panel host is typed, then calls disable", async () => {
		const user = userEvent.setup();
		api.network.gateway.disable.mutate.mockResolvedValue({ ok: true });
		renderNet(<GatewayCard status={gatewayStatus()} />);
		await user.click(
			screen.getByRole("button", { name: "Turn the gateway off…" }),
		);
		const confirm = screen.getByRole("button", {
			name: "Turn the gateway off",
		}) as HTMLButtonElement;
		expect(confirm.disabled).toBe(true);
		await user.type(
			screen.getByLabelText(/Type .* to confirm/),
			"neo.lab.example.org",
		);
		expect(confirm.disabled).toBe(false);
		await user.click(confirm);
		await waitFor(() =>
			expect(api.network.gateway.disable.mutate).toHaveBeenCalledTimes(1),
		);
	});

	it("shows the issuer, the ACME CA, the panel origins and the listen address read-only", () => {
		renderNet(<GatewayCard status={gatewayStatus()} />);
		expect(screen.getByText("Let's Encrypt")).toBeTruthy();
		expect(screen.getByText("Let's Encrypt (production)")).toBeTruthy();
		expect(screen.getByText("https://neo.lab.example.org")).toBeTruthy();
		expect(
			screen.getByText("LAN 192.168.1.20 · Tailscale 100.64.0.7"),
		).toBeTruthy();
		expect(screen.getByText(/neo\.env/)).toBeTruthy();
	});

	const PUBLIC_NAMES_STOP =
		/Public addresses served through the Cloudflare Tunnel \(published stacks and machines, the webhook address of git stacks, the panel's public address\) stop too until the gateway is set up again\./;

	it("the danger zone says the public addresses through the Cloudflare Tunnel stop too", () => {
		renderNet(<GatewayCard status={gatewayStatus()} />);
		expect(screen.getByText(PUBLIC_NAMES_STOP)).toBeTruthy();
	});

	it("the turn-off dialog says the public addresses through the Cloudflare Tunnel stop too", async () => {
		const user = userEvent.setup();
		renderNet(<GatewayCard status={gatewayStatus()} />);
		await user.click(
			screen.getByRole("button", { name: "Turn the gateway off…" }),
		);
		const dialog = await screen.findByRole("dialog");
		expect(
			dialog.textContent?.match(new RegExp(PUBLIC_NAMES_STOP, "g"))?.length,
		).toBe(1);
	});

	it("with the internal issuer there is no ACME CA row, and the note says where the CA and issuer are set", () => {
		renderNet(<GatewayCard status={gatewayStatus({ issuer: "internal" })} />);
		expect(screen.queryByText("ACME CA")).toBeNull();
		expect(
			screen.getByText(
				/ACME CA and the certificate issuer are set in \/etc\/neo\/neo\.env/,
			),
		).toBeTruthy();
		expect(screen.getByText(/LAN and Tailscale addresses/)).toBeTruthy();
	});

	it("has no accessibility violations", async () => {
		const { container } = renderNet(<GatewayCard status={gatewayStatus()} />);
		expect((await axe(container)).violations).toEqual([]);
	});
});
