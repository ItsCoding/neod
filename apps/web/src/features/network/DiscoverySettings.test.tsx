import { APP_IDS } from "@neo/shared";
import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AccessProvider } from "@/features/access/useAccess";
import { mockViewport } from "@/test/media";
import { DiscoverySettings, toSweepMinutes } from "./DiscoverySettings";
import { settings } from "./fixtures";
import { makeApi, renderNet } from "./test-utils";

const api = vi.hoisted(() => ({}) as ReturnType<typeof makeApi>);
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

beforeEach(() => {
	vi.resetAllMocks();
	mockViewport(true);
	Object.assign(api, makeApi());
	api.lan.settings.query.mockResolvedValue(settings());
	api.lan.setSettings.mutate.mockImplementation(async (s) => s);
});

const save = () => screen.getByRole("button", { name: "Save" });

describe("toSweepMinutes", () => {
	it("takes whole minutes from 1 to 60", () => {
		expect(toSweepMinutes("1")).toBe(1);
		expect(toSweepMinutes("60")).toBe(60);
		expect(toSweepMinutes("0")).toBeNull();
		expect(toSweepMinutes("61")).toBeNull();
		expect(toSweepMinutes("2.5")).toBeNull();
		expect(toSweepMinutes("")).toBeNull();
	});
});

describe("the discovery settings", () => {
	it("shows the saved interval and saves a new one", async () => {
		renderNet(<DiscoverySettings />);
		expect(await screen.findByText("Currently every 5 minutes")).toBeTruthy();
		expect((save() as HTMLButtonElement).disabled).toBe(true);
		const minutes = screen.getByLabelText("Look every");
		await userEvent.clear(minutes);
		await userEvent.type(minutes, "10");
		await userEvent.click(save());
		await waitFor(() =>
			expect(api.lan.setSettings.mutate).toHaveBeenCalledWith({
				sweepMinutes: 10,
				mutePrivate: false,
			}),
		);
		expect(await screen.findByText("Discovery settings saved")).toBeTruthy();
	});

	it("keeps minutes typed while the save ran, without a notice about that save", async () => {
		let finish: () => void = () => {};
		api.lan.setSettings.mutate.mockImplementationOnce(
			(s) =>
				new Promise((resolve) => {
					finish = () => {
						api.lan.settings.query.mockResolvedValue({ ...settings(), ...s });
						resolve(s);
					};
				}),
		);
		renderNet(<DiscoverySettings />);
		const minutes = (await screen.findByLabelText(
			"Look every",
		)) as HTMLInputElement;
		await userEvent.clear(minutes);
		await userEvent.type(minutes, "10");
		await userEvent.click(save());
		await userEvent.clear(minutes);
		await userEvent.type(minutes, "20");
		await act(async () => finish());
		expect(await screen.findByText("Discovery settings saved")).toBeTruthy();
		expect(minutes.value).toBe("20");
		expect(screen.queryByText("Changed meanwhile")).toBeNull();
		expect((save() as HTMLButtonElement).disabled).toBe(false);
	});

	it("turns the sweep off with 0 minutes", async () => {
		renderNet(<DiscoverySettings />);
		await userEvent.click(
			await screen.findByRole("switch", {
				name: "Look for devices on a schedule",
			}),
		);
		// a switch saves at once, no Save
		await waitFor(() =>
			expect(api.lan.setSettings.mutate).toHaveBeenCalledWith({
				sweepMinutes: 0,
				mutePrivate: false,
			}),
		);
	});

	it("a switch shows its new value at once and is off until the server answers", async () => {
		let answer: () => void = () => {};
		api.lan.setSettings.mutate.mockImplementation(
			(s) =>
				new Promise((resolve) => {
					answer = () => resolve(s);
				}),
		);
		renderNet(<DiscoverySettings />);
		const mute = (await screen.findByRole("switch", {
			name: "Mute alerts for private addresses",
		})) as HTMLInputElement;
		await userEvent.click(mute);
		await waitFor(() => expect(mute.checked).toBe(true));
		expect(mute.disabled).toBe(true);
		answer();
		await waitFor(() => expect(mute.disabled).toBe(false));
	});

	it("mutes alerts for private addresses", async () => {
		renderNet(<DiscoverySettings />);
		await userEvent.click(
			await screen.findByRole("switch", {
				name: "Mute alerts for private addresses",
			}),
		);
		await waitFor(() =>
			expect(api.lan.setSettings.mutate).toHaveBeenCalledWith({
				sweepMinutes: 5,
				mutePrivate: true,
			}),
		);
	});

	it("refuses an interval outside 1 to 60 minutes", async () => {
		renderNet(<DiscoverySettings />);
		const minutes = await screen.findByLabelText("Look every");
		await userEvent.clear(minutes);
		await userEvent.type(minutes, "90");
		expect(
			(await screen.findAllByText("Choose between 1 and 60 minutes")).length,
		).toBeGreaterThan(0);
		expect(save().getAttribute("aria-disabled")).toBe("true");
	});

	it("shows the server's refusal and puts the switch back", async () => {
		api.lan.setSettings.mutate.mockRejectedValue(new Error("Not now"));
		renderNet(<DiscoverySettings />);
		const mute = await screen.findByRole("switch", {
			name: "Mute alerts for private addresses",
		});
		await userEvent.click(mute);
		expect(await screen.findByText("Not now")).toBeTruthy();
		expect(
			screen.getByText("Could not change the alerts for private addresses"),
		).toBeTruthy();
		await waitFor(() => expect((mute as HTMLInputElement).checked).toBe(false));
	});

	it("cannot be changed at the view level", async () => {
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
		renderNet(
			<AccessProvider>
				<DiscoverySettings />
			</AccessProvider>,
		);
		const mute = await screen.findByRole("switch", {
			name: "Mute alerts for private addresses",
		});
		expect((mute as HTMLInputElement).disabled).toBe(true);
		expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
	});
});
