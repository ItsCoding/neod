import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { gatewayStatus, renderNet } from "@/features/settings/network/fixtures";
import { NamesStep } from "./NamesStep";

const api = vi.hoisted(() => ({
	network: {
		gateway: {
			checkToken: { mutate: vi.fn() },
			configure: { mutate: vi.fn() },
		},
	},
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

const TOKEN = "cfut_SECRET0123456789abcdefghijklmnopqrstuv";

beforeEach(() => {
	api.network.gateway.configure.mutate.mockReset();
	api.network.gateway.checkToken.mutate.mockReset();
});

describe("NamesStep", () => {
	it("skip shows the plain-http warning and continues without calling the server", async () => {
		const user = userEvent.setup();
		const onDone = vi.fn();
		renderNet(<NamesStep onDone={onDone} />);
		expect(screen.queryByText("Plain HTTP, no certificate")).toBeNull();
		await user.click(screen.getByLabelText(/Set up later in Settings/));
		expect(screen.getByText("Plain HTTP, no certificate")).toBeTruthy();
		await user.click(
			screen.getByRole("button", { name: "Continue without names" }),
		);
		expect(onDone).toHaveBeenCalledWith(null);
		expect(api.network.gateway.configure.mutate).not.toHaveBeenCalled();
	});

	it("configures the names and the token, then finishes", async () => {
		const user = userEvent.setup();
		const onDone = vi.fn();
		api.network.gateway.configure.mutate.mockResolvedValue(gatewayStatus());
		renderNet(<NamesStep onDone={onDone} />);
		await user.type(screen.getByLabelText("Base domain"), "example.org");
		await user.type(screen.getByLabelText("Cloudflare API token"), TOKEN);
		await user.click(
			screen.getByRole("button", { name: "Set up names and certificate" }),
		);
		await waitFor(() =>
			expect(onDone).toHaveBeenCalledWith("https://neo.lab.example.org"),
		);
		expect(api.network.gateway.configure.mutate).toHaveBeenCalledWith({
			names: { base: "example.org", sub: "lab" },
			token: TOKEN,
		});
	});

	it("a refused token keeps the step open with the server's message", async () => {
		const user = userEvent.setup();
		const onDone = vi.fn();
		api.network.gateway.configure.mutate.mockRejectedValue(
			new Error("The token is not active"),
		);
		renderNet(<NamesStep onDone={onDone} />);
		await user.type(screen.getByLabelText("Base domain"), "example.org");
		await user.type(screen.getByLabelText("Cloudflare API token"), TOKEN);
		await user.click(
			screen.getByRole("button", { name: "Set up names and certificate" }),
		);
		expect((await screen.findByRole("alert")).textContent).toContain(
			"The token is not active",
		);
		expect(onDone).not.toHaveBeenCalled();
	});

	it("has no accessibility violations", async () => {
		const { container } = renderNet(<NamesStep onDone={() => {}} />);
		expect((await axe(container)).violations).toEqual([]);
	});
});
