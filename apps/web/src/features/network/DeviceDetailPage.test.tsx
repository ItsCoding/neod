import { APP_IDS, type LanDevice } from "@neo/shared";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DONE } from "@/components/shell/nav";
import { AccessProvider } from "@/features/access/useAccess";
import { stored } from "@/features/connectivity/fixtures";
import { trpcError } from "@/test/errors";
import { mockViewport } from "@/test/media";
import { DeviceDetailPage, macOfParam } from "./DeviceDetailPage";
import { device, gamingPc, NOW, presence } from "./fixtures";
import { makeApi, renderNet } from "./test-utils";
import { status } from "./traffic/fixtures";

const api = vi.hoisted(() => ({}) as ReturnType<typeof makeApi>);
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

let current: LanDevice;

beforeEach(() => {
	vi.resetAllMocks();
	mockViewport(true);
	Object.assign(api, makeApi());
	current = device();
	api.lan.device.query.mockImplementation(async () => current);
	api.lan.presence.query.mockResolvedValue(presence());
	api.lan.wakeState.query.mockResolvedValue({
		state: "idle",
		sentAt: null,
		answeredAfterMs: null,
	});
	api.lan.update.mutate.mockImplementation(async (input) => {
		const { mac: _mac, ...patch } = input;
		current = { ...current, ...patch } as LanDevice;
		return current;
	});
	api.lan.remove.mutate.mockResolvedValue(undefined);
	api.netflows.status.query.mockResolvedValue(status({ enabled: false }));
	api.connectivity.targets.list.query.mockResolvedValue(stored);
});

async function open(mac = current.mac) {
	const view = renderNet(<DeviceDetailPage mac={mac} />);
	await screen.findByRole(
		"heading",
		{ name: current.displayName },
		{ timeout: 4000 },
	);
	return view;
}

describe("macOfParam", () => {
	it("takes the MAC as the router decoded it, and as a hand-made link spells it", () => {
		expect(macOfParam("aa:bb:cc:00:00:01")).toBe("aa:bb:cc:00:00:01");
		expect(macOfParam("AA%3ABB%3ACC%3A00%3A00%3A01")).toBe("aa:bb:cc:00:00:01");
		expect(macOfParam("not a mac %")).toBe("not a mac %");
	});
});

describe("the device page", () => {
	it("asks the server for the device by its MAC, also from an encoded link", async () => {
		renderNet(<DeviceDetailPage mac="aa%3Abb%3Acc%3A00%3A00%3A01" />);
		await screen.findByRole("heading", { name: "Laptop" }, { timeout: 4000 });
		expect(api.lan.device.query).toHaveBeenCalledWith({
			mac: "aa:bb:cc:00:00:01",
		});
	});

	it("shows what is known about the device", async () => {
		current = device({
			privateMac: true,
			ipv6: ["fe80::1"],
			firstSeen: NOW - 20 * 86_400_000,
		});
		await open();
		expect(screen.getByText("Online")).toBeTruthy();
		expect(screen.getByText("192.168.1.21")).toBeTruthy();
		expect(screen.getByText("fe80::1")).toBeTruthy();
		expect(screen.getByText("Apple, Inc.")).toBeTruthy();
		expect(screen.getByText("private address")).toBeTruthy();
		expect(screen.getByText("Online now")).toBeTruthy();
	});

	it("shows the 30 day timeline", async () => {
		await open();
		await waitFor(() =>
			expect(document.querySelectorAll("svg g[data-day]")).toHaveLength(30),
		);
	});

	it("says when the device is not in the list", async () => {
		api.lan.device.query.mockRejectedValue(
			trpcError("That device is not in the list.", "NOT_FOUND"),
		);
		renderNet(<DeviceDetailPage mac="aa:bb:cc:00:00:99" />);
		expect(
			await screen.findByText("That device is not in the list"),
		).toBeTruthy();
	});

	it("shows another failure as it is", async () => {
		api.lan.device.query.mockRejectedValue(new Error("Broken"));
		renderNet(<DeviceDetailPage mac="aa:bb:cc:00:00:99" />);
		expect(await screen.findByText("Broken")).toBeTruthy();
	});
});

describe("editing the basics", () => {
	it("saves a new name, kind and note", async () => {
		await open();
		const save = screen.getByRole("button", {
			name: "Save",
		}) as HTMLButtonElement;
		expect(save.disabled).toBe(true);
		await userEvent.type(screen.getByLabelText("Name"), "Study laptop");
		await userEvent.selectOptions(screen.getByLabelText("Kind"), "tablet");
		await userEvent.type(screen.getByLabelText(/Note/), "On the desk");
		await userEvent.click(save);
		await waitFor(() =>
			expect(api.lan.update.mutate).toHaveBeenCalledWith({
				mac: "aa:bb:cc:00:00:01",
				name: "Study laptop",
				kind: "tablet",
				note: "On the desk",
			}),
		);
		expect(await screen.findByText("Saved")).toBeTruthy();
	});

	it("clears the name, the kind and the note with null", async () => {
		current = device({
			name: "Mine",
			kind: "laptop",
			note: "x",
			displayName: "Mine",
		});
		await open();
		await userEvent.clear(screen.getByLabelText("Name"));
		await userEvent.selectOptions(screen.getByLabelText("Kind"), "");
		await userEvent.clear(screen.getByLabelText(/Note/));
		await userEvent.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() =>
			expect(api.lan.update.mutate).toHaveBeenCalledWith({
				mac: "aa:bb:cc:00:00:01",
				name: null,
				kind: null,
				note: null,
			}),
		);
	});

	it("shows the server's refusal and keeps the text", async () => {
		api.lan.update.mutate.mockRejectedValue(new Error("Not a valid name"));
		await open();
		await userEvent.type(screen.getByLabelText("Name"), "x");
		await userEvent.click(screen.getByRole("button", { name: "Save" }));
		expect(await screen.findByText("Not a valid name")).toBeTruthy();
		expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("x");
	});
});

describe("pin, known and remove", () => {
	it("pins the device", async () => {
		await open();
		await userEvent.click(screen.getByRole("button", { name: "Pin" }));
		await waitFor(() =>
			expect(api.lan.update.mutate).toHaveBeenCalledWith({
				mac: "aa:bb:cc:00:00:01",
				pinned: true,
			}),
		);
		expect(await screen.findByRole("button", { name: "Pinned" })).toBeTruthy();
	});

	it("shows Pinned before the server has answered, and blocks a second click", async () => {
		let answer: (value: LanDevice) => void = () => {};
		api.lan.update.mutate.mockImplementation(
			() =>
				new Promise<LanDevice>((resolve) => {
					answer = resolve;
				}),
		);
		await open();
		await userEvent.click(screen.getByRole("button", { name: "Pin" }));
		const pinned = await screen.findByRole("button", { name: "Pinned" });
		expect(pinned.getAttribute("aria-pressed")).toBe("true");
		expect(pinned.getAttribute("aria-busy")).toBe("true");
		await userEvent.click(pinned);
		expect(api.lan.update.mutate).toHaveBeenCalledTimes(1);
		current = { ...current, pinned: true };
		answer(current);
		await waitFor(() =>
			expect(
				screen
					.getByRole("button", { name: "Pinned" })
					.getAttribute("aria-busy"),
			).toBeNull(),
		);
	});

	it("puts Pin back and says why when the server refuses", async () => {
		api.lan.update.mutate.mockRejectedValue(new Error("The list is full"));
		await open();
		await userEvent.click(screen.getByRole("button", { name: "Pin" }));
		expect(await screen.findByText("The list is full")).toBeTruthy();
		expect(screen.getByText(/Could not change the pin of Laptop/)).toBeTruthy();
		expect(await screen.findByRole("button", { name: "Pin" })).toBeTruthy();
	});

	it("opens with the device the list already has, before the server answers", async () => {
		api.lan.device.query.mockImplementation(() => new Promise(() => {}));
		renderNet(<DeviceDetailPage mac={current.mac} />, "/", (client) =>
			client.setQueryData(["lan", "devices"], [current]),
		);
		expect(await screen.findByRole("heading", { name: "Laptop" })).toBeTruthy();
		expect(screen.getByRole("button", { name: "Pin" })).toBeTruthy();
	});

	it("marks an unknown device as known, and offers that only for an unknown one", async () => {
		current = device({ known: false });
		await open();
		await userEvent.click(
			screen.getByRole("button", { name: "Mark as known" }),
		);
		await waitFor(() =>
			expect(api.lan.update.mutate).toHaveBeenCalledWith({
				mac: "aa:bb:cc:00:00:01",
				known: true,
			}),
		);
		await waitFor(() =>
			expect(
				screen.queryByRole("button", { name: "Mark as known" }),
			).toBeNull(),
		);
	});

	it("removes a device that is off, after a confirmation", async () => {
		current = device({ online: false });
		const { router } = await open();
		await userEvent.click(screen.getByRole("button", { name: "Remove" }));
		const dialog = within(await screen.findByRole("dialog"));
		expect(api.lan.remove.mutate).not.toHaveBeenCalled();
		await userEvent.click(
			dialog.getByRole("button", { name: "Remove device" }),
		);
		await waitFor(() =>
			expect(api.lan.remove.mutate).toHaveBeenCalledWith({
				mac: "aa:bb:cc:00:00:01",
			}),
		);
		await waitFor(() =>
			expect(router.history.location.pathname).toBe("/network/devices"),
		);
		expect(router.history.location.state).toMatchObject(DONE);
	});

	it("does not offer Remove for a device that is online and was found by neod", async () => {
		await open();
		expect(screen.queryByRole("button", { name: "Remove" })).toBeNull();
	});

	it("offers Remove for a device added by hand even when it is online", async () => {
		current = device({ manual: true });
		await open();
		expect(screen.getByRole("button", { name: "Remove" })).toBeTruthy();
	});
});

describe("wake and start", () => {
	it("offers Wake for a sleeping device", async () => {
		current = gamingPc();
		await open();
		expect(screen.getByRole("button", { name: "Wake Gaming PC" })).toBeTruthy();
	});

	it("offers Start for a machine that is off", async () => {
		current = device({
			mac: "52:54:00:aa:00:01",
			displayName: "Windows 11",
			online: false,
			vm: { name: "win11" },
		});
		await open();
		expect(
			screen.getByRole("button", { name: "Start Windows 11" }),
		).toBeTruthy();
		expect(screen.queryByRole("button", { name: /^Wake/ })).toBeNull();
	});

	it("offers Add as check", async () => {
		await open();
		expect(screen.getByRole("button", { name: "Add as check" })).toBeTruthy();
	});
});

describe("at the view level", () => {
	it("disables every change and says the app is view only", async () => {
		api.access.mine.query.mockResolvedValue({
			network: "tailscale",
			ip: "100.101.102.103",
			levels: {
				...Object.fromEntries(APP_IDS.map((app) => [app, "full"])),
				network: "view",
			},
			totpEnrolled: false,
			unlocks: [],
		});
		current = gamingPc();
		renderNet(
			<AccessProvider>
				<DeviceDetailPage mac={current.mac} />
			</AccessProvider>,
		);
		await screen.findByRole(
			"heading",
			{ name: "Gaming PC" },
			{ timeout: 4000 },
		);
		await screen.findByText(/View only from Tailscale/);
		for (const name of [
			"Wake Gaming PC",
			"Pinned",
			"Remove",
			"Add as check",
			"Save",
		])
			expect(
				(screen.getByRole("button", { name }) as HTMLButtonElement).disabled,
				name,
			).toBe(true);
		expect((screen.getByLabelText("Name") as HTMLInputElement).disabled).toBe(
			true,
		);
	});
});
