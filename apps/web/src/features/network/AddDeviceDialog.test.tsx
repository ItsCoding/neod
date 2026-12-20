import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockViewport } from "@/test/media";
import { AddDeviceDialog, macProblem } from "./AddDeviceDialog";
import { makeApi, renderNet } from "./test-utils";

const api = vi.hoisted(() => ({}) as ReturnType<typeof makeApi>);
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

beforeEach(() => {
	vi.resetAllMocks();
	mockViewport(true);
	Object.assign(api, makeApi());
});

function open() {
	const onOpenChange = vi.fn();
	renderNet(<AddDeviceDialog open onOpenChange={onOpenChange} />);
	return onOpenChange;
}

const fill = async (name: string, mac: string) => {
	await userEvent.type(await screen.findByLabelText("Name"), name);
	await userEvent.type(screen.getByLabelText("MAC address"), mac);
};
const submit = () =>
	userEvent.click(screen.getByRole("button", { name: "Add device" }));

describe("macProblem", () => {
	it("accepts the usual spellings and refuses what is not a device address", () => {
		expect(macProblem("02:00:00:00:00:99")).toBeNull();
		expect(macProblem("02-00-00-00-00-99")).toBeNull();
		expect(macProblem("020000000099")).toBeNull();
		expect(macProblem("")).toBe("Enter the MAC address");
		expect(macProblem("02:00:00")).toMatch(/not the MAC address/);
		// a multicast address names no device
		expect(macProblem("01:00:5e:00:00:01")).toMatch(/not the MAC address/);
	});
});

describe("the Add device dialog", () => {
	it("asks for a name and a valid MAC address before it sends anything", async () => {
		open();
		await screen.findByLabelText("Name");
		await submit();
		expect(await screen.findByText("Enter a name")).toBeTruthy();
		expect(screen.getByText("Enter the MAC address")).toBeTruthy();
		await userEvent.type(screen.getByLabelText("Name"), "Test box");
		await userEvent.type(screen.getByLabelText("MAC address"), "nope");
		await submit();
		expect(
			await screen.findByText("That is not the MAC address of a device"),
		).toBeTruthy();
		expect(api.lan.add.mutate).not.toHaveBeenCalled();
	});

	it("adds the device with its MAC address in the normal form and closes", async () => {
		api.lan.add.mutate.mockResolvedValue({ displayName: "Test box" });
		const onOpenChange = open();
		await fill("Test box", "02-00-00-00-00-99");
		await userEvent.selectOptions(screen.getByLabelText(/Kind/), "tv");
		await submit();
		await waitFor(() =>
			expect(api.lan.add.mutate).toHaveBeenCalledWith({
				name: "Test box",
				mac: "02:00:00:00:00:99",
				kind: "tv",
			}),
		);
		await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
		expect(await screen.findByText("Test box added")).toBeTruthy();
	});

	it("leaves the kind out when none is chosen", async () => {
		api.lan.add.mutate.mockResolvedValue({ displayName: "Test box" });
		open();
		await fill("Test box", "02:00:00:00:00:99");
		await submit();
		await waitFor(() =>
			expect(api.lan.add.mutate).toHaveBeenCalledWith({
				name: "Test box",
				mac: "02:00:00:00:00:99",
			}),
		);
	});

	it("shows the server's refusal in the dialog and keeps what was typed", async () => {
		api.lan.add.mutate.mockRejectedValue(
			new Error("That device is already in the list."),
		);
		const onOpenChange = open();
		await fill("Test box", "02:00:00:00:00:99");
		await submit();
		expect(
			await screen.findByText("That device is already in the list."),
		).toBeTruthy();
		expect(onOpenChange).not.toHaveBeenCalled();
		expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe(
			"Test box",
		);
	});
});
