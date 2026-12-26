import {
	CLOUD_INIT_TEXT,
	type HostTimeView,
	OLDER_HELPER_TEXT,
} from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { ToastProvider } from "@/components/ui/toast";
import { DateTimePage } from "./DateTimePage";

const api = vi.hoisted(() => ({
	features: { list: { query: vi.fn() } },
	host: {
		time: { get: { query: vi.fn() } },
		timezones: { query: vi.fn() },
		timezone: { set: { mutate: vi.fn() } },
		ntp: { set: { mutate: vi.fn() } },
		name: { set: { mutate: vi.fn() } },
	},
}));
const reconnect = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock("@/lib/trpc", () => ({ trpcClient: api, reconnectLive: reconnect }));
vi.mock("@/features/auth/ConfirmDialog", () => ({
	useRetryAfterConfirm:
		() =>
		<T,>(run: () => Promise<T>) =>
			run(),
}));
const device = vi.hoisted(() => ({ zone: "Europe/Berlin" }));
vi.mock("./zones", async (importOriginal) => ({
	...(await importOriginal<typeof import("./zones")>()),
	browserZone: () => device.zone,
}));

// what the zone picker's list calls while it is open, and jsdom lacks
class Observer {
	observe() {}
	unobserve() {}
	disconnect() {}
}
vi.stubGlobal("ResizeObserver", Observer);
Element.prototype.scrollIntoView = () => {};

const ZONES = [
	"Asia/Kolkata",
	"Asia/Tokyo",
	"Europe/Berlin",
	"Europe/Lisbon",
	"UTC",
];

const view = (over: Partial<HostTimeView> = {}): HostTimeView => ({
	now: Date.now(),
	zone: "Europe/Berlin",
	zoneUsable: true,
	ntp: { supported: true, enabled: true, synchronized: true },
	hostName: "neo-host",
	renameUnfinished: null,
	cloudInit: false,
	open: {
		byName: ["http://neo-host:8080"],
		kept: [],
		byAddress: "http://192.168.1.10:8080",
		locked: false,
	},
	running: { id: "first", zone: "Europe/Berlin", hostName: "neo-host" },
	helper: "ready",
	...over,
});

function renderPage() {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	client.setQueryData(["features"], ["settings"]);
	const rendered = render(
		<QueryClientProvider client={client}>
			<ToastProvider>
				<DateTimePage />
			</ToastProvider>
		</QueryClientProvider>,
	);
	return { ...rendered, client };
}

const card = (name: string) => screen.findByRole("region", { name });
const button = (within_: HTMLElement, name: string | RegExp) =>
	within(within_).getByRole("button", { name }) as HTMLButtonElement;
const switchOf = (clock: HTMLElement) =>
	within(clock).getByRole("switch") as HTMLInputElement;
const zoneButton = (zone: HTMLElement, name: RegExp) =>
	within(zone).findByRole("button", { name }) as Promise<HTMLButtonElement>;

beforeEach(() => {
	vi.clearAllMocks();
	device.zone = "Europe/Berlin";
	api.host.time.get.query.mockImplementation(async () => view());
	api.host.timezones.query.mockResolvedValue(ZONES);
});

describe("what the page shows", () => {
	it("has the name, the zone with its offset and the two clocks", async () => {
		renderPage();
		const name = await card("Host name");
		expect(
			(within(name).getByLabelText("Host name") as HTMLInputElement).value,
		).toBe("neo-host");
		const zone = await card("Time zone");
		const chosen = await zoneButton(zone, /Europe\/Berlin/);
		expect(chosen.textContent).toMatch(/UTC\+[12]/);
		expect(within(zone).getByText("Now on the host")).toBeTruthy();
		expect(within(zone).queryByText(/This device is on/)).toBeNull();
		expect(button(zone, "Save").disabled).toBe(true);
		const clock = await card("Clock");
		expect(
			(
				within(clock).getByRole("switch", {
					name: "Set the clock automatically (NTP)",
				}) as HTMLInputElement
			).checked,
		).toBe(true);
		expect(within(clock).getByText("Synchronised")).toBeTruthy();
		expect(within(clock).getByText("1 s apart at most")).toBeTruthy();
		expect(within(clock).queryByText(/clocks differ/)).toBeNull();
	});

	it("claims no more for the zone than schedules and reports", async () => {
		renderPage();
		const zone = await card("Time zone");
		expect(zone.textContent).toContain("Schedules and reports use it.");
		expect(zone.textContent).not.toContain("every time neod shows");
	});

	it("says beside the switch what a drifting clock breaks", async () => {
		api.host.time.get.query.mockImplementation(async () => view());
		renderPage();
		const clock = await card("Clock");
		expect(clock.textContent).toContain(
			"Turned off, the clock drifts. Two-factor codes stop working once it is about half a minute off.",
		);
	});

	it("claims no .local name", async () => {
		renderPage();
		await card("Host name");
		expect(document.body.textContent).not.toContain(".local");
	});

	it("offers this device's zone where it differs, and takes it into the picker", async () => {
		device.zone = "Europe/Lisbon";
		const user = userEvent.setup();
		renderPage();
		const zone = await card("Time zone");
		const line = await within(zone).findByText(/This device is on/);
		expect(line.textContent).toBe("This device is on Europe/Lisbon.");
		await user.click(button(zone, "Use this device's zone"));
		expect(await zoneButton(zone, /Europe\/Lisbon/)).toBeTruthy();
		expect(button(zone, "Save").disabled).toBe(false);
		expect(api.host.timezone.set.mutate).not.toHaveBeenCalled();
	});

	it("knows the browser's older name of a zone", async () => {
		device.zone = "Asia/Calcutta";
		renderPage();
		const zone = await card("Time zone");
		const line = await within(zone).findByText(/This device is on/);
		expect(line.textContent).toBe("This device is on Asia/Kolkata.");
	});

	it("warns when the two clocks differ by more than 2 minutes", async () => {
		api.host.time.get.query.mockImplementation(async () =>
			view({
				now: Date.now() - 452_000,
				ntp: { supported: true, enabled: false, synchronized: false },
			}),
		);
		renderPage();
		const clock = await card("Clock");
		expect(within(clock).getByText("7 min 32 s ahead")).toBeTruthy();
		expect(within(clock).getByText("Not synchronised")).toBeTruthy();
		expect(
			within(clock).getByText("The clocks differ by more than 2 minutes"),
		).toBeTruthy();
		expect(clock.textContent).toContain(
			"Two-factor codes and certificates need a correct clock. Turn automatic time on",
		);
	});

	it("says a host without a time service cannot set its clock", async () => {
		api.host.time.get.query.mockImplementation(async () =>
			view({
				ntp: { supported: false, enabled: false, synchronized: false },
			}),
		);
		renderPage();
		const clock = await card("Clock");
		expect(switchOf(clock).disabled).toBe(true);
		expect(clock.textContent).toContain("This host has no time service");
	});

	it.each([
		["down", "The root helper does not answer"],
		["old", OLDER_HELPER_TEXT],
	] as const)(
		"stays readable with a helper that is %s",
		async (helper, text) => {
			device.zone = "Europe/Lisbon";
			api.host.time.get.query.mockImplementation(async () => view({ helper }));
			renderPage();
			expect(await screen.findByText(text)).toBeTruthy();
			const zone = await card("Time zone");
			expect((await zoneButton(zone, /Europe\/Berlin/)).disabled).toBe(true);
			expect((await zoneButton(zone, /Use this device's zone/)).disabled).toBe(
				true,
			);
			expect(switchOf(await card("Clock")).disabled).toBe(true);
			const name = await card("Host name");
			expect(
				(within(name).getByLabelText("Host name") as HTMLInputElement).value,
			).toBe("neo-host");
		},
	);

	it("says when neod still runs with the zone from before", async () => {
		api.host.time.get.query.mockImplementation(async () =>
			view({ zone: "Asia/Tokyo" }),
		);
		renderPage();
		expect(
			await screen.findByText("neod still runs with Europe/Berlin"),
		).toBeTruthy();
	});

	it("says when the server is in a zone neod cannot use, and takes another", async () => {
		api.host.time.get.query.mockImplementation(async () =>
			view({
				zone: "Factory",
				zoneUsable: false,
				running: { id: "first", zone: "Factory", hostName: "neo-host" },
			}),
		);
		const user = userEvent.setup();
		renderPage();
		expect(
			await screen.findByText("neod cannot use the zone Factory"),
		).toBeTruthy();
		const zone = await card("Time zone");
		await user.click(await zoneButton(zone, /Factory/));
		await user.click(
			await screen.findByRole("option", { name: /Europe\/Berlin/ }),
		);
		expect(button(zone, "Save").disabled).toBe(false);
	});

	it("says why when the server cannot tell", async () => {
		api.host.time.get.query.mockRejectedValue(
			new Error("The host did not say what time it is"),
		);
		renderPage();
		expect(await screen.findByText(/did not say what time it is/)).toBeTruthy();
	});

	it("is axe clean", async () => {
		device.zone = "Europe/Lisbon";
		const { container } = renderPage();
		await card("Clock");
		await screen.findByText(/This device is on/);
		expect((await axe(container)).violations).toEqual([]);
	});
});

describe("picking a zone", () => {
	it("searches the host's list by the name of a city", async () => {
		const user = userEvent.setup();
		renderPage();
		const zone = await card("Time zone");
		await user.click(await zoneButton(zone, /Europe\/Berlin/));
		const dialog = await screen.findByRole("dialog", {
			name: "Choose a time zone",
		});
		await user.type(within(dialog).getByRole("combobox"), "tokyo");
		const options = within(dialog).getAllByRole("option");
		expect(options).toHaveLength(1);
		expect(options[0]?.textContent).toContain("Asia/Tokyo");
		expect(options[0]?.textContent).toContain("UTC+9");
		await user.keyboard("{Enter}");
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect(await zoneButton(zone, /Asia\/Tokyo/)).toBeTruthy();
	});
});

describe("saving a zone", () => {
	async function pickAndSave() {
		const user = userEvent.setup();
		device.zone = "Europe/Lisbon";
		renderPage();
		const zone = await card("Time zone");
		await user.click(await zoneButton(zone, /Use this device's zone/));
		await user.click(button(zone, "Save"));
		const dialog = await screen.findByRole("dialog", {
			name: "Change the time zone?",
		});
		return { user, dialog };
	}

	it("first says that neod restarts and what that means for schedules", async () => {
		const { dialog, user } = await pickAndSave();
		const text = dialog.textContent ?? "";
		expect(text).toContain("Europe/Berlin to Europe/Lisbon");
		expect(text).toMatch(/neod restarts/);
		expect(text).toMatch(/keep their local times/);
		expect(text).toMatch(/just passed in the new zone runs once/);
		expect(text).toMatch(/Auto-update/);
		await user.click(button(dialog, "Cancel"));
		expect(api.host.timezone.set.mutate).not.toHaveBeenCalled();
	});

	it("waits for the new neod, then reconnects and says so", async () => {
		api.host.timezone.set.mutate.mockResolvedValue({ replaces: "first" });
		const { dialog, user } = await pickAndSave();
		let back = false;
		api.host.time.get.query.mockImplementation(async () => {
			if (!back) throw new Error("Failed to fetch");
			return view({
				zone: "Europe/Lisbon",
				running: {
					id: "second",
					zone: "Europe/Lisbon",
					hostName: "neo-host",
				},
			});
		});
		await user.click(button(dialog, "Change and restart"));
		expect(api.host.timezone.set.mutate).toHaveBeenCalledWith({
			zone: "Europe/Lisbon",
		});
		const waiting = await screen.findByRole("dialog", {
			name: "neod is restarting",
		});
		expect(waiting.textContent).toContain("about 10 seconds");
		expect(reconnect).not.toHaveBeenCalled();
		act(() => {
			back = true;
		});
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), {
			timeout: 5000,
		});
		expect(reconnect).toHaveBeenCalledTimes(1);
		expect(
			await screen.findByText("Time zone is now Europe/Lisbon"),
		).toBeTruthy();
		const zone = await card("Time zone");
		expect(await zoneButton(zone, /Europe\/Lisbon/)).toBeTruthy();
		expect(button(zone, "Save").disabled).toBe(true);
	});

	it("says saved, and what to do, when neod could not restart", async () => {
		api.host.timezone.set.mutate.mockResolvedValue({
			replaces: "first",
			notRestarted: "A job would be cut off (vuln.scan).",
		});
		const { dialog, user } = await pickAndSave();
		api.host.time.get.query.mockImplementation(async () =>
			view({ zone: "Europe/Lisbon" }),
		);
		await user.click(button(dialog, "Change and restart"));
		expect(
			await screen.findByText("Saved, but neod could not restart"),
		).toBeTruthy();
		expect(document.body.textContent).toContain(
			"A job would be cut off (vuln.scan). To restart it yourself, on the server: sudo systemctl restart neo",
		);
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(screen.queryByText("The time zone was not changed")).toBeNull();
		expect(
			await screen.findByText("neod still runs with Europe/Berlin"),
		).toBeTruthy();
		const zone = await card("Time zone");
		expect(button(zone, "Save").disabled).toBe(true);
	});

	it("shows the server's refusal and keeps the choice", async () => {
		api.host.timezone.set.mutate.mockRejectedValue(
			new Error("A second box is being set up."),
		);
		const { dialog, user } = await pickAndSave();
		await user.click(button(dialog, "Change and restart"));
		expect(
			await screen.findByText("A second box is being set up."),
		).toBeTruthy();
		expect(screen.queryByRole("dialog", { name: /restarting/ })).toBeNull();
		const zone = await card("Time zone");
		expect(button(zone, "Save").disabled).toBe(false);
	});
});

describe("renaming", () => {
	const field = (name: HTMLElement) =>
		within(name).getByRole("textbox") as HTMLInputElement;

	async function typed(text: string) {
		const user = userEvent.setup();
		renderPage();
		const name = await card("Host name");
		await user.clear(field(name));
		if (text) await user.type(field(name), text);
		return { user, name };
	}

	it("lower-cases what is typed and offers Rename only for a new, valid name", async () => {
		const { user, name } = await typed("Attic");
		expect(field(name).value).toBe("attic");
		expect(button(name, "Rename…").disabled).toBe(false);
		await user.clear(field(name));
		await user.type(field(name), "neo-host");
		expect(button(name, "Rename…").disabled).toBe(true);
		await user.clear(field(name));
		await user.type(field(name), "at tic");
		expect(button(name, "Rename…").disabled).toBe(true);
		expect(name.textContent).toContain("Use lower case letters");
		await user.clear(field(name));
		expect(name.textContent).toContain("Give the server a name.");
	});

	it("says what changes, what stays and where neod opens afterwards", async () => {
		const { user, name } = await typed("attic");
		await user.click(button(name, "Rename…"));
		const dialog = await screen.findByRole("dialog", {
			name: "Rename this server?",
		});
		for (const text of [
			"neo-host → attic",
			"What changes",
			"neod restarts, which takes about 10 seconds. Terminal sessions keep running.",
			"What stays",
			"Backups, and their folder on the NAS.",
			"Addresses neod answers on now stay allowed.",
			"What you change by hand",
			"Where to open neod afterwards",
			"http://attic:8080",
			"http://192.168.1.10:8080",
		])
			expect(dialog.textContent).toContain(text);
		expect(api.host.name.set.mutate).not.toHaveBeenCalled();
		await user.click(button(dialog, "Cancel"));
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("names the address in use where the panel is open under HTTPS names only", async () => {
		api.host.time.get.query.mockImplementation(async () =>
			view({ open: { byName: [], kept: [], byAddress: null, locked: true } }),
		);
		const { user, name } = await typed("attic");
		await user.click(button(name, "Rename…"));
		const dialog = await screen.findByRole("dialog");
		expect(dialog.textContent).toContain(window.location.origin);
		expect(dialog.textContent).not.toContain("attic:");
		expect(dialog.textContent).not.toContain("until your network has learned");
	});

	it("says how long the address with the old name goes on working", async () => {
		api.host.time.get.query.mockImplementation(async () =>
			view({
				open: {
					byName: [window.location.origin],
					kept: [],
					byAddress: "http://192.168.1.10:8080",
					locked: false,
				},
			}),
		);
		const { user, name } = await typed("attic");
		await user.click(button(name, "Rename…"));
		const dialog = await screen.findByRole("dialog");
		expect(dialog.textContent).toContain(
			`The address you use now, ${window.location.origin}, works until your network has learned the new name.`,
		);
	});

	it("renames, waits for neod and then says where to open it", async () => {
		let back = false;
		api.host.time.get.query.mockImplementation(async () =>
			back
				? view({
						hostName: "attic",
						running: { id: "second", zone: "Europe/Berlin", hostName: "attic" },
					})
				: view(),
		);
		api.host.name.set.mutate.mockResolvedValue({ replaces: "first" });
		const { user, name } = await typed("attic");
		await user.click(button(name, "Rename…"));
		await user.click(
			button(await screen.findByRole("dialog"), "Rename and restart"),
		);
		expect(api.host.name.set.mutate).toHaveBeenCalledWith({ name: "attic" });
		await screen.findByRole("dialog", { name: "neod is restarting" });
		act(() => {
			back = true;
		});
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), {
			timeout: 5000,
		});
		expect(reconnect).toHaveBeenCalledTimes(1);
		const banner = (
			await screen.findAllByText("This server is now called attic")
		)
			.map((el) => el.closest(".banner"))
			.find((el) => el !== null) as HTMLElement;
		expect(banner.textContent).toContain(
			// and always the address that is in use
			`Open neod at http://attic:8080 or http://192.168.1.10:8080 or ${window.location.origin}.`,
		);
		await user.click(button(banner, "Dismiss"));
		expect(document.querySelector(".banner-success")).toBeNull();
	});

	it("says saved when the server is renamed and neod could not restart", async () => {
		api.host.name.set.mutate.mockResolvedValue({
			replaces: "first",
			notRestarted: "systemd did not take the restart of neod",
		});
		const { user, name } = await typed("attic");
		api.host.time.get.query.mockImplementation(async () =>
			view({ hostName: "attic" }),
		);
		await user.click(button(name, "Rename…"));
		await user.click(
			button(await screen.findByRole("dialog"), "Rename and restart"),
		);
		expect(
			await screen.findByText("Saved, but neod could not restart"),
		).toBeTruthy();
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(screen.queryByText("The server was not renamed")).toBeNull();
		expect(
			await screen.findByText("neod still runs under the name neo-host"),
		).toBeTruthy();
	});

	it("says that mails follow once neod has restarted", async () => {
		const { user, name } = await typed("attic");
		await user.click(button(name, "Rename…"));
		const dialog = await screen.findByRole("dialog");
		expect(dialog.textContent).toContain(
			"Links in mails from neod to a plain or a Tailscale address use the new name once neod has restarted, even where your Tailscale name does not change with it.",
		);
	});

	it("offers to take a rename that stopped back to the name before it", async () => {
		api.host.time.get.query.mockImplementation(async () =>
			view({ renameUnfinished: { to: "attic", was: "neo-host" } }),
		);
		api.host.name.set.mutate.mockResolvedValue({ replaces: "first" });
		const user = userEvent.setup();
		renderPage();
		const name = await card("Host name");
		await user.click(button(name, "Keep neo-host"));
		const dialog = await screen.findByRole("dialog", {
			name: "Keep the name neo-host?",
		});
		expect(dialog.textContent).toContain("The rename to attic is taken back");
		expect(dialog.textContent).toContain("neod restarts");
		await user.click(button(dialog, "Keep and restart"));
		expect(api.host.name.set.mutate).toHaveBeenCalledWith({
			name: "neo-host",
		});
		await screen.findByRole("dialog", { name: "neod is restarting" });
	});

	it("offers to finish a rename that stopped, with the name it was on its way to", async () => {
		api.host.time.get.query.mockImplementation(async () =>
			view({ renameUnfinished: { to: "attic", was: null } }),
		);
		api.host.name.set.mutate.mockRejectedValue(
			new Error("The server was not renamed all the way."),
		);
		const user = userEvent.setup();
		renderPage();
		const name = await card("Host name");
		expect(name.textContent).toContain("The rename to attic did not finish");
		await user.click(button(name, "Finish the rename"));
		await user.click(
			button(await screen.findByRole("dialog"), "Rename and restart"),
		);
		expect(api.host.name.set.mutate).toHaveBeenCalledWith({ name: "attic" });
		expect(
			await screen.findByText("The server was not renamed all the way."),
		).toBeTruthy();
	});

	it("is not offered where cloud-init writes the hosts file, and says why", async () => {
		api.host.time.get.query.mockImplementation(async () =>
			view({ cloudInit: true }),
		);
		renderPage();
		const name = await card("Host name");
		expect(name.textContent).toContain(CLOUD_INIT_TEXT);
		expect(field(name).disabled).toBe(true);
		expect(button(name, "Rename…").disabled).toBe(true);
	});

	it("cannot be started with a helper that is older", async () => {
		api.host.time.get.query.mockImplementation(async () =>
			view({
				helper: "old",
				renameUnfinished: { to: "attic", was: "neo-host" },
			}),
		);
		renderPage();
		const name = await card("Host name");
		expect(field(name).disabled).toBe(true);
		expect(button(name, "Finish the rename").disabled).toBe(true);
		expect(button(name, "Keep neo-host").disabled).toBe(true);
	});
});

describe("changed meanwhile", () => {
	/** The server holds something else now, and the page reads it again. */
	async function elsewhere(
		client: QueryClient,
		over: Partial<HostTimeView>,
	): Promise<void> {
		api.host.time.get.query.mockImplementation(async () => view(over));
		await act(() => client.invalidateQueries());
	}
	const nameField = async () => {
		const name = await card("Host name");
		return within(name).getByLabelText("Host name") as HTMLInputElement;
	};

	it("keeps the typed name, and loads the new one when asked", async () => {
		const user = userEvent.setup();
		const { client } = renderPage();
		const input = await nameField();
		await user.clear(input);
		await user.type(input, "attic");
		expect(screen.queryByText("Changed meanwhile")).toBeNull();
		await elsewhere(client, { hostName: "cellar" });
		expect(await screen.findByText("Changed meanwhile")).toBeTruthy();
		expect(input.value).toBe("attic");
		await user.click(
			screen.getByRole("button", { name: "Load the new values" }),
		);
		expect(input.value).toBe("cellar");
		expect(screen.queryByText("Changed meanwhile")).toBeNull();
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("keeps the picked zone, and loads the new one when asked", async () => {
		const user = userEvent.setup();
		const { client } = renderPage();
		const zone = await card("Time zone");
		await user.click(await zoneButton(zone, /Europe\/Berlin/));
		await user.type(
			within(await screen.findByRole("dialog")).getByRole("combobox"),
			"tokyo",
		);
		await user.keyboard("{Enter}");
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		await elsewhere(client, { zone: "Europe/Lisbon" });
		expect(await screen.findByText("Changed meanwhile")).toBeTruthy();
		expect(await zoneButton(zone, /Asia\/Tokyo/)).toBeTruthy();
		await user.click(button(zone, "Load the new values"));
		expect(await zoneButton(zone, /Europe\/Lisbon/)).toBeTruthy();
		expect(screen.queryByText("Changed meanwhile")).toBeNull();
		expect(button(zone, "Save").disabled).toBe(true);
	});

	it("says nothing where nothing was typed, or the server took what was", async () => {
		const user = userEvent.setup();
		const { client } = renderPage();
		const input = await nameField();
		await elsewhere(client, { hostName: "cellar" });
		await waitFor(() => expect(input.value).toBe("cellar"));
		expect(screen.queryByText("Changed meanwhile")).toBeNull();
		await user.clear(input);
		await user.type(input, "attic");
		await elsewhere(client, { hostName: "attic" });
		expect(screen.queryByText("Changed meanwhile")).toBeNull();
	});
});

describe("automatic time", () => {
	it("is switched at once and read again", async () => {
		const user = userEvent.setup();
		api.host.ntp.set.mutate.mockResolvedValue({ ok: true });
		renderPage();
		const clock = await card("Clock");
		api.host.time.get.query.mockImplementation(async () =>
			view({
				ntp: { supported: true, enabled: false, synchronized: false },
			}),
		);
		await user.click(switchOf(clock));
		expect(api.host.ntp.set.mutate).toHaveBeenCalledWith({ enabled: false });
		await waitFor(() => expect(switchOf(clock).checked).toBe(false));
	});

	it("says why it could not be switched", async () => {
		const user = userEvent.setup();
		api.host.ntp.set.mutate.mockRejectedValue(new Error("No time service"));
		renderPage();
		const clock = await card("Clock");
		await user.click(switchOf(clock));
		expect(await screen.findByText("No time service")).toBeTruthy();
		expect(switchOf(clock).checked).toBe(true);
	});
});
