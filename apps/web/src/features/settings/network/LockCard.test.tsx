import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { gatewayStatus, renderNet } from "./fixtures";
import { LockCard } from "./LockCard";

const api = vi.hoisted(() => ({
	network: { gateway: { lock: { mutate: vi.fn() } } },
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

/** The page "is" on `origin` (jsdom's location). */
function pageOn(origin: string) {
	const url = new URL(origin);
	vi.stubGlobal("location", {
		origin: url.origin,
		protocol: url.protocol,
		host: url.host,
		hostname: url.hostname,
	});
}

beforeEach(() => api.network.gateway.lock.mutate.mockReset());
afterEach(() => vi.unstubAllGlobals());

describe("LockCard", () => {
	it("hidden on a plain-http origin", () => {
		pageOn("http://192.168.1.20:8080");
		const { container } = renderNet(<LockCard status={gatewayStatus()} />);
		expect(container.querySelector("section")).toBeNull();
	});

	it("hidden on another https name than the panel's", () => {
		pageOn("https://other.example.org");
		const { container } = renderNet(<LockCard status={gatewayStatus()} />);
		expect(container.querySelector("section")).toBeNull();
	});

	it("hidden while the certificate is not valid", () => {
		pageOn("https://neo.lab.example.org");
		const { container } = renderNet(
			<LockCard
				status={gatewayStatus({
					certificate: {
						state: "pending",
						issuer: null,
						notAfter: null,
						message: null,
					},
				})}
			/>,
		);
		expect(container.querySelector("section")).toBeNull();
	});

	it("on the gateway origin it confirms with the way back, then locks", async () => {
		pageOn("https://neo.lab.example.org");
		api.network.gateway.lock.mutate.mockResolvedValue({ ok: true });
		const user = userEvent.setup();
		renderNet(<LockCard status={gatewayStatus()} />);
		await user.click(
			screen.getByRole("button", { name: "Close the plain address…" }),
		);
		const dialog = await screen.findByRole("dialog");
		expect(dialog.textContent).toContain("ssh -L");
		expect(dialog.textContent).toContain("sudo neo gateway unlock");
		expect(api.network.gateway.lock.mutate).not.toHaveBeenCalled();
		await user.click(
			screen.getByRole("button", { name: "Close HTTP address" }),
		);
		await waitFor(() =>
			expect(api.network.gateway.lock.mutate).toHaveBeenCalledTimes(1),
		);
		expect(
			await screen.findByText("neod is restarting on the HTTPS address"),
		).toBeTruthy();
	});

	it("a locked panel says how to open it again", () => {
		pageOn("https://neo.lab.example.org");
		renderNet(<LockCard status={gatewayStatus({ locked: true })} />);
		expect(screen.getByText(/sudo neo gateway unlock/)).toBeTruthy();
	});

	it("has no accessibility violations", async () => {
		pageOn("https://neo.lab.example.org");
		const { container } = renderNet(<LockCard status={gatewayStatus()} />);
		expect((await axe(container)).violations).toEqual([]);
	});
});
