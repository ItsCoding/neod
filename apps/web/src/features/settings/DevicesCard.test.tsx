import { type DeviceView, NO_POWER_BUTTON } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { ToastProvider } from "@/components/ui/toast";
import { mockViewport } from "@/test/media";
import { DevicesCard } from "./DevicesCard";

const api = vi.hoisted(() => ({
	devices: {
		list: { query: vi.fn() },
		rename: { mutate: vi.fn() },
		revoke: { mutate: vi.fn() },
	},
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

const NOW = Date.now();
const DAY = 86_400_000;

const MAC = {
	id: "d-mac",
	name: "Safari on macOS",
	createdAt: NOW - 30 * DAY,
	approvedAt: NOW - 30 * DAY,
	approvedVia: "button" as const,
	lastSeenAt: NOW - 5 * 60_000,
	lastNetwork: "lan" as const,
	revokedAt: null,
};
const PHONE = {
	id: "d-phone",
	name: "Chrome on Android",
	createdAt: NOW - 3 * DAY,
	approvedAt: NOW - 3 * DAY,
	approvedVia: "cli" as const,
	lastSeenAt: NOW - 2 * 3_600_000,
	lastNetwork: "tailscale" as const,
	revokedAt: null,
};
const OLD = {
	...PHONE,
	id: "d-old",
	name: "Firefox on Linux",
	revokedAt: NOW - DAY,
	lastSeenAt: null,
	lastNetwork: null,
};

function serve(
	devices: DeviceView[] = [MAC, PHONE],
	over: { thisDevice?: string; powerButton?: boolean } = {},
) {
	api.devices.list.query.mockResolvedValue({
		devices,
		thisDevice: over.thisDevice ?? "d-mac",
		powerButton: over.powerButton ?? true,
	});
}

function renderCard() {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	return {
		client,
		...render(
			<QueryClientProvider client={client}>
				<ToastProvider>
					<DevicesCard />
				</ToastProvider>
			</QueryClientProvider>,
		),
	};
}

const row = (name: string) =>
	screen.getByText(name).closest("li") as HTMLElement;

beforeEach(() => {
	mockViewport(true);
	api.devices.list.query.mockReset();
	api.devices.rename.mutate.mockReset().mockResolvedValue({});
	api.devices.revoke.mutate.mockReset().mockResolvedValue({});
	serve();
});

describe("Settings > Devices", () => {
	it("says which device approved one that came in that way", async () => {
		serve([
			MAC,
			{ ...PHONE, approvedVia: "device", approvedBy: "Safari on macOS" },
		]);
		renderCard();
		expect(await screen.findByText(/approved by Safari on macOS/)).toBeTruthy();
	});

	it("lists the known devices with when they were seen, from where and how they were approved", async () => {
		renderCard();
		await screen.findByText("Safari on macOS");
		const mac = within(row("Safari on macOS"));
		expect(mac.getByText(/last seen 5 minutes ago on LAN/)).toBeTruthy();
		expect(
			mac.getByText(/approved at the host by pressing the power button/),
		).toBeTruthy();
		const phone = within(row("Chrome on Android"));
		expect(phone.getByText(/last seen 2 hours ago on Tailscale/)).toBeTruthy();
		expect(
			phone.getByText(
				/approved at the host by its code, with sudo neo device approve/,
			),
		).toBeTruthy();
	});

	it("marks the device in use", async () => {
		renderCard();
		await screen.findByText("Safari on macOS");
		expect(
			within(row("Safari on macOS")).getByText("This device"),
		).toBeTruthy();
		expect(
			within(row("Chrome on Android")).queryByText("This device"),
		).toBeNull();
	});

	it("shows a revoked device as revoked, without actions", async () => {
		serve([MAC, OLD]);
		renderCard();
		await screen.findByText("Firefox on Linux");
		const old = within(row("Firefox on Linux"));
		expect(old.getByText("Revoked")).toBeTruthy();
		expect(old.getByText(/never seen since/)).toBeTruthy();
		expect(old.queryByRole("button")).toBeNull();
	});

	it("renames a device in place and reads the list again", async () => {
		const user = userEvent.setup();
		renderCard();
		await screen.findByText("Chrome on Android");
		await user.click(
			screen.getByRole("button", { name: "Rename Chrome on Android" }),
		);
		const field = screen.getByLabelText("Name of Chrome on Android");
		await user.clear(field);
		await user.type(field, "Pixel{enter}");
		await waitFor(() =>
			expect(api.devices.rename.mutate).toHaveBeenCalledWith({
				id: "d-phone",
				name: "Pixel",
			}),
		);
		await waitFor(() =>
			expect(api.devices.list.query.mock.calls.length).toBeGreaterThan(1),
		);
		expect(screen.queryByLabelText("Name of Chrome on Android")).toBeNull();
		// The rename says it happened.
		expect(await screen.findByText("Renamed to “Pixel”")).toBeTruthy();
	});

	it("keeps the field and shows the server's sentence when the rename is refused", async () => {
		const user = userEvent.setup();
		api.devices.rename.mutate.mockRejectedValue(new Error("No such device."));
		renderCard();
		await screen.findByText("Chrome on Android");
		await user.click(
			screen.getByRole("button", { name: "Rename Chrome on Android" }),
		);
		const field = screen.getByLabelText("Name of Chrome on Android");
		await user.type(field, " 2{enter}");
		expect(await screen.findByText("No such device.")).toBeTruthy();
		expect(screen.getByLabelText("Name of Chrome on Android")).toBeTruthy();
	});

	it("does not send a rename that changed nothing, and Escape leaves the field", async () => {
		const user = userEvent.setup();
		renderCard();
		await screen.findByText("Chrome on Android");
		await user.click(
			screen.getByRole("button", { name: "Rename Chrome on Android" }),
		);
		await user.type(
			screen.getByLabelText("Name of Chrome on Android"),
			"{enter}",
		);
		expect(api.devices.rename.mutate).not.toHaveBeenCalled();
		await user.click(
			screen.getByRole("button", { name: "Rename Chrome on Android" }),
		);
		await user.type(
			screen.getByLabelText("Name of Chrome on Android"),
			"x{Escape}",
		);
		expect(screen.queryByLabelText("Name of Chrome on Android")).toBeNull();
		expect(api.devices.rename.mutate).not.toHaveBeenCalled();
	});

	it("asks before it revokes, and revokes after the confirmation", async () => {
		const user = userEvent.setup();
		renderCard();
		await screen.findByText("Chrome on Android");
		await user.click(
			screen.getByRole("button", { name: "Revoke Chrome on Android" }),
		);
		const dialog = await screen.findByRole("dialog");
		expect(within(dialog).getByText("Revoke Chrome on Android?")).toBeTruthy();
		expect(api.devices.revoke.mutate).not.toHaveBeenCalled();
		await user.click(
			within(dialog).getByRole("button", { name: "Revoke device" }),
		);
		await waitFor(() =>
			expect(api.devices.revoke.mutate).toHaveBeenCalledWith({ id: "d-phone" }),
		);
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
	});

	it("says that revoking this device signs you out here, and checks the session at once", async () => {
		const user = userEvent.setup();
		const { client } = renderCard();
		const invalidate = vi.spyOn(client, "invalidateQueries");
		await screen.findByText("Safari on macOS");
		await user.click(
			screen.getByRole("button", { name: "Revoke Safari on macOS" }),
		);
		const dialog = await screen.findByRole("dialog");
		expect(within(dialog).getByText(/signs you out here/)).toBeTruthy();
		await user.click(
			within(dialog).getByRole("button", { name: "Revoke device" }),
		);
		await waitFor(() =>
			expect(invalidate).toHaveBeenCalledWith({ queryKey: ["auth", "me"] }),
		);
	});

	it("leaves the dialog open with the sentence when the revoke is refused", async () => {
		const user = userEvent.setup();
		api.devices.revoke.mutate.mockRejectedValue(new Error("No such device."));
		renderCard();
		await screen.findByText("Chrome on Android");
		await user.click(
			screen.getByRole("button", { name: "Revoke Chrome on Android" }),
		);
		const dialog = await screen.findByRole("dialog");
		await user.click(
			within(dialog).getByRole("button", { name: "Revoke device" }),
		);
		expect(await within(dialog).findByText("No such device.")).toBeTruthy();
	});

	it("says there is no power button when the host has none", async () => {
		serve([MAC], { powerButton: false });
		renderCard();
		expect(await screen.findByText(NO_POWER_BUTTON)).toBeTruthy();
	});

	it("says nothing about the button when there is one", async () => {
		renderCard();
		await screen.findByText("Safari on macOS");
		expect(screen.queryByText(NO_POWER_BUTTON)).toBeNull();
	});

	it("says so when the list cannot be loaded", async () => {
		api.devices.list.query.mockRejectedValue(new Error("Database is busy"));
		renderCard();
		expect(await screen.findByText("Database is busy")).toBeTruthy();
	});

	it("is axe clean", async () => {
		serve([MAC, PHONE, OLD], { powerButton: false });
		const { container } = renderCard();
		await screen.findByText("Safari on macOS");
		expect((await axe(container)).violations).toEqual([]);
	});
});
