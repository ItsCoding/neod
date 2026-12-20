import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { stored } from "@/features/connectivity/fixtures";
import { mockViewport } from "@/test/media";
import { AddCheckButton, addCheckProblem } from "./AddCheckButton";
import { device } from "./fixtures";
import { makeApi, renderNet } from "./test-utils";

const api = vi.hoisted(() => ({}) as ReturnType<typeof makeApi>);
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

beforeEach(() => {
	vi.resetAllMocks();
	mockViewport(true);
	Object.assign(api, makeApi());
	api.connectivity.targets.list.query.mockResolvedValue(stored);
	api.connectivity.targets.create.mutate.mockResolvedValue({});
});

const button = () =>
	screen.findByRole("button", {
		name: "Add as check",
	}) as Promise<HTMLButtonElement>;

describe("addCheckProblem", () => {
	it("names why a check cannot be added", () => {
		expect(addCheckProblem(device({ ipv4: null }), [])).toMatch(/no IPv4/);
		expect(addCheckProblem(device({ ipv4: "1.1.1.1" }), ["1.1.1.1"])).toMatch(
			/already exists/,
		);
		expect(
			addCheckProblem(device({ ipv4: "192.168.1.21" }), ["1.1.1.1"]),
		).toBeNull();
	});
});

describe("Add as check", () => {
	it("creates a ping check in the network group, named after the device", async () => {
		renderNet(<AddCheckButton device={device({ ipv4: "192.168.1.21" })} />);
		const add = await button();
		await waitFor(() => expect(add.disabled).toBe(false));
		await userEvent.click(add);
		await waitFor(() =>
			expect(api.connectivity.targets.create.mutate).toHaveBeenCalledWith({
				name: "Laptop",
				kind: "icmp",
				group: "network",
				host: "192.168.1.21",
			}),
		);
		expect(await screen.findByText("Checking Laptop now")).toBeTruthy();
	});

	it("is off, with the reason on hover, when a check for the address exists", async () => {
		renderNet(<AddCheckButton device={device({ ipv4: "1.1.1.1" })} />);
		await button();
		// the button is replaced by one with a reason once the checks are read
		await waitFor(async () =>
			expect((await button()).getAttribute("aria-disabled")).toBe("true"),
		);
		await userEvent.tab();
		expect(
			(await screen.findAllByText("A check for this address already exists."))
				.length,
		).toBeGreaterThan(0);
		expect(api.connectivity.targets.create.mutate).not.toHaveBeenCalled();
	});

	it("is off for a device without an IPv4 address", async () => {
		renderNet(<AddCheckButton device={device({ ipv4: null })} />);
		const add = await button();
		expect(add.getAttribute("aria-disabled")).toBe("true");
	});

	it("shows the server's refusal", async () => {
		api.connectivity.targets.create.mutate.mockRejectedValue(
			new Error("Too many checks"),
		);
		renderNet(<AddCheckButton device={device({ ipv4: "192.168.1.21" })} />);
		const add = await button();
		await waitFor(() => expect(add.disabled).toBe(false));
		await userEvent.click(add);
		expect(await screen.findByText("Too many checks")).toBeTruthy();
	});
});
