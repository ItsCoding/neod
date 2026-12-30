import type { ApiTokenView, DropItemView, DropSettings } from "@neo/shared";
import { DEFAULT_DROP_SETTINGS } from "@neo/shared";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { appsFor, BUILTIN_APPS } from "@/features/desktop/builtin-apps";
import { renderNative } from "@/test/render-native";
import { resetDraft } from "./draft";
import { resetTransfers } from "./transfers";

const api = vi.hoisted(() => ({
	auth: { confirm: { mutate: vi.fn() } },
	storage: { mounts: { list: { query: vi.fn() } } },
	disk: { data: { list: { query: vi.fn() } } },
	notifications: {
		get: { query: vi.fn() },
		events: { set: { mutate: vi.fn() } },
	},
	apiTokens: {
		list: { query: vi.fn() },
		create: { mutate: vi.fn() },
		revoke: { mutate: vi.fn() },
	},
	drop: {
		me: { mutate: vi.fn() },
		usage: { query: vi.fn() },
		sendTo: { mutate: vi.fn() },
		devices: { list: { query: vi.fn() }, rename: { mutate: vi.fn() } },
		items: {
			list: { query: vi.fn() },
			addText: { mutate: vi.fn() },
			keep: { mutate: vi.fn() },
			remove: { mutate: vi.fn() },
		},
		settings: { get: { query: vi.fn() }, set: { mutate: vi.fn() } },
		rooms: { list: { query: vi.fn() } },
		publishing: {
			status: { query: vi.fn() },
			publish: { mutate: vi.fn() },
			unpublish: { mutate: vi.fn() },
		},
		links: {
			list: { query: vi.fn() },
			create: { mutate: vi.fn() },
			revoke: { mutate: vi.fn() },
			shareFromFiles: { mutate: vi.fn() },
			freezeStatus: { query: vi.fn() },
		},
	},
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

const NOW = Date.now();
const item = (over: Partial<DropItemView> = {}): DropItemView => ({
	id: "i1",
	kind: "file",
	name: "report.pdf",
	size: 2048,
	origin: { by: "owner", deviceId: "d1" },
	createdAt: NOW - 60_000,
	kept: false,
	expiresAt: null,
	...over,
});
const token = (over: Partial<ApiTokenView> = {}): ApiTokenView => ({
	id: "t1",
	name: "iPhone",
	kind: "drop-upload",
	prefix: "abcd2345",
	ceiling: "read",
	allowShell: false,
	expiresAt: null,
	createdAt: NOW - 86_400_000,
	lastUsedAt: null,
	lastSource: null,
	revokedAt: null,
	state: "active",
	...over,
});

const FEATURES = ["home", "settings", "settings.storage"] as const;
let items: DropItemView[] = [];
let settings: DropSettings = DEFAULT_DROP_SETTINGS;
let downloadsTold = false;

beforeEach(() => {
	vi.resetAllMocks();
	resetTransfers();
	resetDraft();
	localStorage.clear();
	items = [];
	settings = DEFAULT_DROP_SETTINGS;
	api.auth.confirm.mutate.mockResolvedValue({ csrfToken: "t" });
	api.storage.mounts.list.query.mockResolvedValue([]);
	api.drop.me.mutate.mockResolvedValue({ id: "d1", name: "Mac" });
	api.drop.usage.query.mockResolvedValue({
		usedBytes: 1024,
		quotaBytes: 50 * 2 ** 30,
		encrypted: false,
		encryptionNote: "Not encrypted on this disk.",
		target: "local",
		unknownFolders: 0,
	});
	api.drop.devices.list.query.mockResolvedValue([
		{ id: "d1", name: "Mac", createdAt: NOW, lastSeenAt: NOW },
		{ id: "d2", name: "iPhone", createdAt: NOW, lastSeenAt: NOW },
	]);
	api.drop.items.list.query.mockImplementation(async () => ({
		items,
		nextCursor: null,
	}));
	api.drop.items.addText.mutate.mockImplementation(async ({ text }) =>
		item({ id: "t", kind: "text", name: text.slice(0, 20), text }),
	);
	api.drop.rooms.list.query.mockResolvedValue([]);
	api.drop.links.list.query.mockResolvedValue([]);
	api.drop.settings.get.query.mockImplementation(async () => settings);
	api.drop.settings.set.mutate.mockResolvedValue({});
	api.drop.publishing.status.query.mockResolvedValue({
		hostname: null,
		base: "example.org",
		reason: null,
	});
	api.apiTokens.list.query.mockResolvedValue([]);
	downloadsTold = false;
	api.notifications.get.query.mockImplementation(async () => ({
		smtp: null,
		events: { "drop.downloaded": downloadsTold },
		push: { available: true, devices: [], reachable: 0 },
		secretsAvailable: true,
	}));
	api.notifications.events.set.mutate.mockImplementation(
		async ({ enabled }) => {
			downloadsTold = enabled;
		},
	);
});

describe("the Drop app is registered", () => {
	it("is a single-window app on every host, launched at /drop (not pinned: it is found in the launcher)", () => {
		expect(appsFor([]).map((a) => a.id)).toContain("drop");
		expect(BUILTIN_APPS.find((a) => a.id === "drop")).toMatchObject({
			title: "Drop",
			single: true,
			launchHref: "/drop",
		});
	});
});

describe("the list", () => {
	it("says who each thing is for, how far it got, and when a guest item goes away", async () => {
		items = [
			item(),
			item({
				id: "i2",
				kind: "text",
				name: "a note",
				text: "buy milk",
				origin: { by: "owner", deviceId: "d2" },
			}),
			item({
				id: "i3",
				kind: "folder",
				name: "photos",
				size: 5000,
				fileCount: 3,
			}),
			item({
				id: "i4",
				kind: "image",
				name: "cat.png",
				origin: { by: "guest", label: "Sam" },
				expiresAt: NOW + 5 * 86_400_000 - 1000,
			}),
		];
		renderNative("/drop", { device: "desktop", features: FEATURES });
		const win = await screen.findByRole("region", { name: /^Drop/ });
		expect(await within(win).findByText("report.pdf")).toBeTruthy();
		expect(within(win).getByText("a note")).toBeTruthy();
		expect(within(win).getByText(/For my devices · 3 files, /)).toBeTruthy();
		expect(within(win).getAllByText("On all my devices")).toHaveLength(3);
		expect(within(win).getByText(/From Sam/)).toBeTruthy();
		expect(within(win).getByText("From a guest")).toBeTruthy();
		expect(within(win).getByText("Goes away in 5 days")).toBeTruthy();
		// only the guest item can be kept; a text is copied, a file downloaded
		expect(within(win).getAllByRole("button", { name: /^Keep:/ })).toHaveLength(
			1,
		);
		expect(
			within(win).getByRole("button", { name: "Copy: a note" }),
		).toBeTruthy();
		expect(
			within(win).getByRole("link", { name: "Download: report.pdf" }),
		).toBeTruthy();
	});

	it("says where a send got, and that neod is not open on the device it waits for", async () => {
		api.drop.devices.list.query.mockResolvedValue([
			{
				id: "d2",
				name: "iPhone",
				createdAt: NOW,
				lastSeenAt: NOW,
				open: false,
			},
		]);
		items = [
			item({
				sends: [
					{
						deviceId: "d2",
						deviceName: "iPhone",
						sentAt: NOW,
						arrivedAt: null,
					},
				],
			}),
		];
		renderNative("/drop", { device: "desktop", features: FEATURES });
		const win = await screen.findByRole("region", { name: /^Drop/ });
		expect(await within(win).findByText("Waiting for iPhone")).toBeTruthy();
		expect(await within(win).findByText("neod is not open there")).toBeTruthy();
		expect(within(win).getByText(/For iPhone/)).toBeTruthy();
	});

	it("is one page: no sections, the gear leads to the settings", async () => {
		renderNative("/drop", { device: "desktop", features: FEATURES });
		const win = await screen.findByRole("region", { name: /^Drop/ });
		await within(win).findByText("Nothing sent yet");
		for (const name of ["History", "Links", "Rooms", "Settings"])
			expect(within(win).queryByRole("link", { name })).toBeNull();
		expect(
			within(win)
				.getByRole("link", { name: "Drop settings" })
				.getAttribute("href"),
		).toBe("/drop/settings");
	});

	it("keeps pasted text as a text item", async () => {
		renderNative("/drop", { device: "desktop", features: FEATURES });
		const win = await screen.findByRole("region", { name: /^Drop/ });
		await within(win).findByText("Nothing sent yet");
		const paste = new Event("paste", { bubbles: true, cancelable: true });
		Object.defineProperty(paste, "clipboardData", {
			value: { files: [], getData: () => "hello from the clipboard" },
		});
		act(() => {
			document.body.dispatchEvent(paste);
		});
		await waitFor(() =>
			expect(api.drop.items.addText.mutate).toHaveBeenCalledWith({
				text: "hello from the clipboard",
			}),
		);
	});

	it("Add text puts the cursor in the field, Ctrl+Enter adds it, and asks who it is for", async () => {
		const user = userEvent.setup();
		renderNative("/drop", { device: "desktop", features: FEATURES });
		const win = await screen.findByRole("region", { name: "Drop" });
		await user.click(
			await within(win).findByRole("button", { name: "Add text" }),
		);
		const field = within(win).getByLabelText("Text or a link");
		expect(document.activeElement).toBe(field);
		await user.keyboard("typed with the keyboard");
		await user.keyboard("{Control>}{Enter}{/Control}");
		await waitFor(() =>
			expect(api.drop.items.addText.mutate).toHaveBeenCalledWith({
				text: "typed with the keyboard",
			}),
		);
		// the form gives way to the question
		expect(
			await within(win).findByRole("heading", { name: "Who is it for?" }),
		).toBeTruthy();
		expect(within(win).queryByLabelText("Text or a link")).toBeNull();
	});

	it("a text that could not be added stays in its field", async () => {
		const user = userEvent.setup();
		renderNative("/drop", { device: "desktop", features: FEATURES });
		const win = await screen.findByRole("region", { name: "Drop" });
		api.drop.items.addText.mutate.mockRejectedValueOnce(new Error("no room"));
		await user.click(
			await within(win).findByRole("button", { name: "Add text" }),
		);
		await user.keyboard("typed with the keyboard");
		await user.keyboard("{Control>}{Enter}{/Control}");
		expect(await screen.findByText("Could not add the text")).toBeTruthy();
		expect(
			(within(win).getByLabelText("Text or a link") as HTMLTextAreaElement)
				.value,
		).toBe("typed with the keyboard");
	});

	it("asks the server once when typing pauses, and the list stays while the answer is on its way", async () => {
		items = [item()];
		const user = userEvent.setup();
		renderNative("/drop", { device: "desktop", features: FEATURES });
		const win = await screen.findByRole("region", { name: "Drop" });
		await within(win).findByText("report.pdf");
		let release: (value: { items: DropItemView[]; nextCursor: null }) => void =
			() => {};
		api.drop.items.list.query.mockImplementation((input: { query?: string }) =>
			input.query
				? new Promise((resolve) => {
						release = resolve;
					})
				: Promise.resolve({ items, nextCursor: null }),
		);
		await user.type(within(win).getByLabelText("Search names and text"), "rep");
		await waitFor(() =>
			expect(api.drop.items.list.query).toHaveBeenCalledWith(
				expect.objectContaining({ query: "rep" }),
			),
		);
		const asked = api.drop.items.list.query.mock.calls.map(
			([input]) => (input as { query?: string }).query,
		);
		expect(asked.filter((q) => q !== undefined)).toEqual(["rep"]);
		// the previous results are kept until the new ones arrive
		expect(within(win).getByText("report.pdf")).toBeTruthy();
		release({ items: [], nextCursor: null });
		expect(await within(win).findByText("Nothing found.")).toBeTruthy();
	});

	it("Take back removes the row at once and puts it back with a reason when the server refuses", async () => {
		items = [item()];
		let refuse: (error: Error) => void = () => {};
		api.drop.items.remove.mutate.mockImplementation(
			() =>
				new Promise((_, reject) => {
					refuse = reject;
				}),
		);
		const user = userEvent.setup();
		renderNative("/drop", { device: "desktop", features: FEATURES });
		const win = await screen.findByRole("region", { name: "Drop" });
		await user.click(
			await within(win).findByRole("button", { name: "Take back: report.pdf" }),
		);
		const dialog = await screen.findByRole("dialog");
		expect(dialog.textContent).toMatch(/It is removed from neod/);
		await user.click(within(dialog).getByRole("button", { name: "Take back" }));
		// the row is gone while the dialog still waits for the answer
		await waitFor(() =>
			expect(within(win).queryByLabelText("Take back: report.pdf")).toBeNull(),
		);
		refuse(new Error("The disk is busy"));
		expect(await screen.findByText("Could not delete it")).toBeTruthy();
		expect(await screen.findByText("The disk is busy")).toBeTruthy();
		expect(await within(win).findByText("report.pdf")).toBeTruthy();
	});

	it("Keep fails loudly: the item is not kept and a toast says why", async () => {
		items = [
			item({
				origin: { by: "guest", label: "Sam" },
				expiresAt: NOW + 86_400_000,
			}),
		];
		api.drop.items.keep.mutate.mockRejectedValue(new Error("No room left"));
		const user = userEvent.setup();
		renderNative("/drop", { device: "desktop", features: FEATURES });
		const win = await screen.findByRole("region", { name: "Drop" });
		await user.click(
			await within(win).findByRole("button", { name: "Keep: report.pdf" }),
		);
		expect(await screen.findByText("Could not keep it")).toBeTruthy();
		expect(await screen.findByText("No room left")).toBeTruthy();
		expect(
			await within(win).findByRole("button", { name: "Keep: report.pdf" }),
		).toBeTruthy();
	});

	it("Send to with no other device says what to do next", async () => {
		items = [item()];
		api.drop.devices.list.query.mockResolvedValue([
			{ id: "d1", name: "Mac", createdAt: NOW, lastSeenAt: NOW },
		]);
		const user = userEvent.setup();
		renderNative("/drop", { device: "desktop", features: FEATURES });
		const win = await screen.findByRole("region", { name: "Drop" });
		await user.click(
			await within(win).findByRole("button", { name: "Share: report.pdf" }),
		);
		await user.click(
			await screen.findByRole("button", { name: /^One of my devices/ }),
		);
		expect(
			await screen.findByText(/Sign in to neod on your other device/),
		).toBeTruthy();
	});

	it("starts an upload for a pasted picture", async () => {
		const fetchFn = vi.fn(async () => new Response("{}", { status: 500 }));
		vi.stubGlobal("fetch", fetchFn);
		renderNative("/drop", { device: "desktop", features: FEATURES });
		const win = await screen.findByRole("region", { name: /^Drop/ });
		await within(win).findByText("Nothing sent yet");
		const file = new File([new Uint8Array(8)], "image.png", {
			type: "image/png",
		});
		const paste = new Event("paste", { bubbles: true, cancelable: true });
		Object.defineProperty(paste, "clipboardData", {
			value: { files: [file], getData: () => "" },
		});
		act(() => {
			document.body.dispatchEvent(paste);
		});
		await waitFor(() => expect(fetchFn).toHaveBeenCalled());
		const [url, init] = fetchFn.mock.calls[0] as unknown as [
			string,
			RequestInit,
		];
		expect(url).toBe("/api/drop/upload/begin");
		expect(JSON.parse(String(init.body))).toMatchObject({
			kind: "image",
			size: 8,
			name: expect.stringMatching(/^Pasted image .*\.png$/),
		});
		resetTransfers();
	});

	it("an upload that stopped with its bytes on the server offers Retry, which finishes it without sending them again", async () => {
		const calls: string[] = [];
		const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
			calls.push(`${init?.method ?? "GET"} ${url}`);
			if (url.endsWith("/begin"))
				return Response.json({ id: "u1", chunkBytes: 50_000_000 });
			if (init?.method === "PUT") return Response.json({ received: 8 });
			// the session expired just before the commit: the bytes stay on the server
			if (url.endsWith("/commit"))
				return Response.json({ error: "Sign in first" }, { status: 401 });
			if (url.endsWith("/status"))
				return Response.json({ state: "done", item: item({ id: "u1i" }) });
			return Response.json({});
		});
		vi.stubGlobal("fetch", fetchFn);
		const user = userEvent.setup();
		renderNative("/drop", { device: "desktop", features: FEATURES });
		const win = await screen.findByRole("region", { name: /^Drop/ });
		await within(win).findByText("Nothing sent yet");
		const file = new File([new Uint8Array(8)], "image.png", {
			type: "image/png",
		});
		const paste = new Event("paste", { bubbles: true, cancelable: true });
		Object.defineProperty(paste, "clipboardData", {
			value: { files: [file], getData: () => "" },
		});
		act(() => {
			document.body.dispatchEvent(paste);
		});
		const retry = await within(win).findByRole("button", {
			name: "Try again",
		});
		expect(within(win).getByRole("alert").textContent).toMatch(
			/The upload stopped at .* %\. Sign in first/,
		);
		// not cancelled: the server still has the bytes
		expect(calls.some((c) => c.startsWith("DELETE"))).toBe(false);
		await user.click(retry);
		await waitFor(() =>
			expect(
				within(win).queryByRole("button", { name: "Try again" }),
			).toBeNull(),
		);
		await waitFor(() => expect(calls.at(-1)).toContain("/status"));
		expect(calls.filter((c) => c.startsWith("PUT"))).toHaveLength(1);
		expect(calls.at(-1)).toBe("GET /api/drop/upload/u1/status");
		resetTransfers();
	});

	it("says how many unknown folders it leaves alone on the NAS", async () => {
		api.drop.usage.query.mockResolvedValue({
			usedBytes: 1024,
			quotaBytes: 50 * 2 ** 30,
			encrypted: false,
			encryptionNote: "not encrypted (NAS share)",
			target: "nas",
			unknownFolders: 2,
		});
		renderNative("/drop", { device: "desktop", features: FEATURES });
		const win = await screen.findByRole("region", { name: /^Drop/ });
		expect(
			await within(win).findByText(
				"2 unknown folders in Drop's NAS folder, left alone",
			),
		).toBeTruthy();
	});

	it("sends an item to another device", async () => {
		items = [item()];
		api.drop.sendTo.mutate.mockResolvedValue({});
		const user = userEvent.setup();
		renderNative("/drop", { device: "desktop", features: FEATURES });
		const win = await screen.findByRole("region", { name: /^Drop/ });
		await within(win).findByText("report.pdf");
		await user.click(
			await within(win).findByRole("button", { name: "Share: report.pdf" }),
		);
		await user.click(
			await screen.findByRole("button", { name: /^One of my devices/ }),
		);
		await user.click(await screen.findByRole("button", { name: /^iPhone/ }));
		await waitFor(() =>
			expect(api.drop.sendTo.mutate).toHaveBeenCalledWith({
				deviceId: "d2",
				itemId: "i1",
			}),
		);
	});
});

const saveOf = (win: HTMLElement, card: string) =>
	within(within(win).getByRole("region", { name: card })).getByRole("button", {
		name: "Save",
	});

describe("the settings", () => {
	it("saves what was changed and nothing else, whatever the other fields can show", async () => {
		// sizes the form can only show rounded, and one it would refuse as typed
		settings = {
			...DEFAULT_DROP_SETTINGS,
			quotaBytes: 53_687_091_200,
			defaultCapBytes: 1_048_576,
		};
		const user = userEvent.setup();
		renderNative("/drop/settings", { device: "desktop", features: FEATURES });
		const win = await screen.findByRole("region", { name: /^Drop/ });
		const days = await within(win).findByLabelText(/Default expiry/);
		await user.clear(days);
		await user.type(days, "31");
		await user.click(saveOf(win, "New links and rooms"));
		expect(
			await within(win).findByText("Use a whole number of days from 1 to 30."),
		).toBeTruthy();
		await user.clear(days);
		await user.type(days, "3");
		await user.click(saveOf(win, "New links and rooms"));
		await waitFor(() =>
			expect(api.drop.settings.set.mutate).toHaveBeenCalledWith({
				defaultExpiryDays: 3,
			}),
		);
	});

	it("tells about downloads only after the switch is turned on, and says when no device would get it", async () => {
		const user = userEvent.setup();
		renderNative("/drop/settings", { device: "desktop", features: FEATURES });
		const win = await screen.findByRole("region", { name: /^Drop/ });
		const toggle = (await within(win).findByLabelText(
			/When something is downloaded/,
		)) as HTMLInputElement;
		expect(toggle.checked).toBe(false);
		expect(
			within(win).getByText(/No device gets push messages yet/),
		).toBeTruthy();
		await user.click(toggle);
		expect(api.notifications.events.set.mutate).toHaveBeenCalledWith({
			event: "drop.downloaded",
			enabled: true,
		});
		await waitFor(() => expect(toggle.checked).toBe(true));
	});

	it("refuses a quota below 1 GB without asking the server", async () => {
		const user = userEvent.setup();
		renderNative("/drop/settings", { device: "desktop", features: FEATURES });
		const win = await screen.findByRole("region", { name: /^Drop/ });
		const quota = await within(win).findByLabelText(/Quota/);
		await user.clear(quota);
		await user.type(quota, "0.5");
		await user.click(saveOf(win, "Storage"));
		expect(
			await within(win).findByText("The quota is at least 1 GB."),
		).toBeTruthy();
		expect(api.drop.settings.set.mutate).not.toHaveBeenCalled();
	});

	const PHOTOS = "a".repeat(32);
	const OTHER = "b".repeat(32);
	const dataDisk = (over: object) => ({
		slot: "disk1",
		diskId: PHOTOS,
		name: "Photos",
		state: "ready",
		encrypted: false,
		freeBytes: 2_600_000_000_000,
		...over,
	});
	const withDisks = (...disks: object[]) =>
		api.disk.data.list.query.mockResolvedValue({
			disks,
			leftovers: [],
			unreadable: [],
		});

	it("keeps the files on a data disk, once the owner knows that it is not encrypted", async () => {
		withDisks(
			dataDisk({}),
			dataDisk({
				slot: "disk2",
				name: "Travel",
				state: "missing",
				freeBytes: null,
			}),
			dataDisk({ slot: "disk3", name: "Half", state: "not-finished" }),
		);
		const user = userEvent.setup();
		renderNative("/drop/settings", { device: "desktop", features: FEATURES });
		const where = await screen.findByLabelText("Where Drop keeps its files");
		await screen.findByRole("option", { name: "A data disk" });
		await user.selectOptions(where, "disk");
		const disk = screen.getByRole("combobox", { name: "Disk" });
		expect(
			within(disk)
				.getAllByRole("option")
				.map((o) => o.textContent),
		).toEqual(["Choose…", "Photos (2.6 TB free)", "Travel (not connected)"]);
		await user.selectOptions(disk, `disk1 ${PHOTOS}`);
		expect(screen.getByText("This disk is not encrypted")).toBeTruthy();
		const form = where.closest("form") as HTMLFormElement;
		await user.click(within(form).getByRole("button", { name: /Save/ }));
		expect(api.drop.settings.set.mutate).not.toHaveBeenCalled();
		await user.click(
			screen.getByRole("checkbox", { name: /not encrypted there/ }),
		);
		await user.click(within(form).getByRole("button", { name: /Save/ }));
		await waitFor(() =>
			expect(api.drop.settings.set.mutate).toHaveBeenCalledWith({
				target: { kind: "disk", disk: "disk1", diskId: PHOTOS },
				acceptPlain: true,
			}),
		);
	});

	it("asks nothing for an encrypted disk, and offers no disk where there is none", async () => {
		withDisks(dataDisk({ encrypted: true }));
		const user = userEvent.setup();
		const view = renderNative("/drop/settings", {
			device: "desktop",
			features: FEATURES,
		});
		await screen.findByRole("option", { name: "A data disk" });
		await user.selectOptions(
			screen.getByLabelText("Where Drop keeps its files"),
			"disk",
		);
		await user.selectOptions(
			screen.getByRole("combobox", { name: "Disk" }),
			`disk1 ${PHOTOS}`,
		);
		expect(screen.queryByText("This disk is not encrypted")).toBeNull();
		expect(screen.queryByRole("checkbox", { name: /encrypted/ })).toBeNull();
		view.unmount();
		withDisks();
		renderNative("/drop/settings", { device: "desktop", features: FEATURES });
		await screen.findByLabelText("Where Drop keeps its files");
		await waitFor(() =>
			expect(screen.queryByRole("option", { name: "A data disk" })).toBeNull(),
		);
	});

	it.each([
		["missing", "Drop is off: Photos is not connected"],
		["errors", "Drop is off: Photos had errors"],
	] as const)(
		"says that Drop is off while its disk is %s",
		async (state, title) => {
			settings = {
				...settings,
				target: { kind: "disk", disk: "disk1", diskId: PHOTOS },
			};
			withDisks(dataDisk({ state, freeBytes: null }));
			renderNative("/drop/settings", { device: "desktop", features: FEATURES });
			expect(await screen.findByText(title)).toBeTruthy();
			expect(
				screen.getByRole("link", { name: "Open Drives" }).getAttribute("href"),
			).toBe("/disk/drives");
		},
	);

	it("another disk at the same place is not Drop's: the page says so and asks again, with the tick", async () => {
		settings = {
			...settings,
			target: { kind: "disk", disk: "disk1", diskId: PHOTOS },
		};
		withDisks(dataDisk({ diskId: OTHER, name: "New one" }));
		const user = userEvent.setup();
		renderNative("/drop/settings", { device: "desktop", features: FEATURES });
		expect(
			await screen.findByText(
				"Drop is off: neod does not know its disk any more",
			),
		).toBeTruthy();
		const disk = await screen.findByRole<HTMLSelectElement>("combobox", {
			name: "Disk",
		});
		expect(disk.selectedOptions[0]?.textContent).toBe("Choose…");
		await user.selectOptions(disk, `disk1 ${OTHER}`);
		const save = () =>
			within(disk.closest("form") as HTMLFormElement).getByRole("button", {
				name: /Save/,
			});
		await user.click(save());
		expect(api.drop.settings.set.mutate).not.toHaveBeenCalled();
		await user.click(
			screen.getByRole("checkbox", { name: /not encrypted there/ }),
		);
		await user.click(save());
		await waitFor(() =>
			expect(api.drop.settings.set.mutate).toHaveBeenCalledWith({
				target: { kind: "disk", disk: "disk1", diskId: OTHER },
				acceptPlain: true,
			}),
		);
	});

	it("saves valid settings in the server's units", async () => {
		const user = userEvent.setup();
		renderNative("/drop/settings", { device: "desktop", features: FEATURES });
		const win = await screen.findByRole("region", { name: /^Drop/ });
		const quota = await within(win).findByLabelText(/Quota/);
		await user.clear(quota);
		await user.type(quota, "20");
		await user.click(saveOf(win, "Storage"));
		await waitFor(() =>
			expect(api.drop.settings.set.mutate).toHaveBeenCalledWith({
				quotaBytes: 20_000_000_000,
			}),
		);
	});

	it("shows a new upload-only token once, valid for a year unless another lifetime is chosen", async () => {
		api.apiTokens.create.mutate.mockResolvedValue({
			token: `neo_${"z".repeat(52)}`,
			id: "t1",
		});
		const user = userEvent.setup();
		renderNative("/drop/settings", { device: "desktop", features: FEATURES });
		const win = await screen.findByRole("region", { name: /^Drop/ });
		await user.click(
			await within(win).findByRole("button", { name: /New token/ }),
		);
		const dialog = await screen.findByRole("dialog");
		await user.type(within(dialog).getByLabelText(/Name/), "iPhone");
		await user.click(
			within(dialog).getByRole("button", { name: "Create token" }),
		);
		await waitFor(() =>
			expect(api.apiTokens.create.mutate).toHaveBeenCalledWith({
				name: "iPhone",
				kind: "drop-upload",
				ceiling: "read",
				allowShell: false,
				lifetime: "1y",
			}),
		);
		expect(
			await screen.findAllByText(/This token is shown only once/),
		).toBeTruthy();
		expect(
			screen.getAllByDisplayValue(`neo_${"z".repeat(52)}`).length,
		).toBeGreaterThan(0);
		await user.click(screen.getByRole("button", { name: "Done" }));
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect(document.body.textContent).not.toContain("z".repeat(52));
	});
});

describe("the public hostname", () => {
	it("warns that it is public, asks again before making the name, then shows it", async () => {
		api.drop.publishing.publish.mutate.mockResolvedValue({
			hostname: "files.example.org",
		});
		const user = userEvent.setup();
		renderNative("/drop/settings", { device: "desktop", features: FEATURES });
		const win = await screen.findByRole("region", { name: /^Drop/ });
		expect(
			await within(win).findByText("Public: anyone with a link can open it"),
		).toBeTruthy();
		const label = within(win).getByLabelText("Subdomain") as HTMLInputElement;
		expect(label.value).toBe("drop");
		await user.clear(label);
		await user.type(label, "files");
		expect(
			within(win).getByText("The address will be files.example.org"),
		).toBeTruthy();
		await user.click(
			within(win).getByRole("button", { name: /Make it public/ }),
		);
		// nothing is made until the owner confirms
		expect(api.drop.publishing.publish.mutate).not.toHaveBeenCalled();
		const dialog = await screen.findByRole("dialog");
		expect(
			within(dialog).getByText(
				/files.example.org will be reachable from the internet/,
			),
		).toBeTruthy();
		api.drop.publishing.status.query.mockResolvedValue({
			hostname: "files.example.org",
			base: "example.org",
			reason: null,
		});
		await user.click(
			within(dialog).getByRole("button", { name: "Make it public" }),
		);
		await waitFor(() =>
			expect(api.drop.publishing.publish.mutate).toHaveBeenCalledWith({
				label: "files",
			}),
		);
		expect(await within(win).findByText("files.example.org")).toBeTruthy();
		expect(within(win).getByText("Public")).toBeTruthy();
	});

	it("refuses a label that is not a DNS label without asking the server", async () => {
		const user = userEvent.setup();
		renderNative("/drop/settings", { device: "desktop", features: FEATURES });
		const win = await screen.findByRole("region", { name: /^Drop/ });
		const label = (await within(win).findByLabelText(
			"Subdomain",
		)) as HTMLInputElement;
		await user.clear(label);
		await user.type(label, "a.b");
		await user.click(
			within(win).getByRole("button", { name: /Make it public/ }),
		);
		expect(
			await within(win).findByText("Use lowercase letters, digits and dashes."),
		).toBeTruthy();
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(api.drop.publishing.publish.mutate).not.toHaveBeenCalled();
	});

	it("shows the server's refusal in the dialog and makes nothing", async () => {
		api.drop.publishing.publish.mutate.mockRejectedValue(
			new Error("drop.example.org is already in use"),
		);
		const user = userEvent.setup();
		renderNative("/drop/settings", { device: "desktop", features: FEATURES });
		const win = await screen.findByRole("region", { name: /^Drop/ });
		await user.click(
			await within(win).findByRole("button", { name: /Make it public/ }),
		);
		const dialog = await screen.findByRole("dialog");
		await user.click(
			within(dialog).getByRole("button", { name: "Make it public" }),
		);
		expect(await within(dialog).findByText(/already in use/)).toBeTruthy();
	});

	it("says why no name can be made yet", async () => {
		api.drop.publishing.status.query.mockResolvedValue({
			hostname: null,
			base: null,
			reason: "Set the base domain in Settings > Network first",
		});
		renderNative("/drop/settings", { device: "desktop", features: FEATURES });
		const win = await screen.findByRole("region", { name: /^Drop/ });
		expect(
			await within(win).findByText("No public address can be made yet"),
		).toBeTruthy();
		expect(
			within(win).getByText(/Set the base domain in Settings > Network first/),
		).toBeTruthy();
		expect(
			within(win).queryByRole("button", { name: /Make it public/ }),
		).toBeNull();
	});

	it("removes the name after the owner confirms what happens to the links", async () => {
		api.drop.publishing.status.query.mockResolvedValue({
			hostname: "files.example.org",
			base: "example.org",
			reason: null,
		});
		api.drop.publishing.unpublish.mutate.mockResolvedValue({ ok: true });
		const user = userEvent.setup();
		renderNative("/drop/settings", { device: "desktop", features: FEATURES });
		const win = await screen.findByRole("region", { name: /^Drop/ });
		expect(await within(win).findByText("files.example.org")).toBeTruthy();
		await user.click(
			within(win).getByRole("button", { name: /Remove the public address/ }),
		);
		const dialog = await screen.findByRole("dialog");
		expect(
			within(dialog).getByText(/Every link stops working at once/),
		).toBeTruthy();
		expect(api.drop.publishing.unpublish.mutate).not.toHaveBeenCalled();
		api.drop.publishing.status.query.mockResolvedValue({
			hostname: null,
			base: "example.org",
			reason: null,
		});
		await user.click(
			within(dialog).getByRole("button", { name: "Remove address" }),
		);
		await waitFor(() =>
			expect(api.drop.publishing.unpublish.mutate).toHaveBeenCalled(),
		);
		expect(
			await within(win).findByRole("button", { name: /Make it public/ }),
		).toBeTruthy();
	});
});

describe("the upload-only tokens", () => {
	it("no expiry is a choice the owner makes, not the default", async () => {
		api.apiTokens.create.mutate.mockResolvedValue({
			token: `neo_${"y".repeat(52)}`,
			id: "t2",
		});
		const user = userEvent.setup();
		renderNative("/drop/settings", { device: "desktop", features: FEATURES });
		const win = await screen.findByRole("region", { name: /^Drop/ });
		await user.click(
			await within(win).findByRole("button", { name: /New token/ }),
		);
		const dialog = await screen.findByRole("dialog");
		const lifetime = within(dialog).getByLabelText(
			"Lifetime",
		) as HTMLSelectElement;
		expect(lifetime.value).toBe("1y");
		await user.type(within(dialog).getByLabelText(/Name/), "old phone");
		await user.selectOptions(lifetime, "none");
		await user.click(
			within(dialog).getByRole("button", { name: "Create token" }),
		);
		await waitFor(() =>
			expect(api.apiTokens.create.mutate).toHaveBeenCalledWith(
				expect.objectContaining({ kind: "drop-upload", lifetime: "none" }),
			),
		);
	});

	it("the list shows when each token expires", async () => {
		api.apiTokens.list.query.mockResolvedValue([
			token({ id: "a", name: "iPhone", expiresAt: NOW + 200 * 86_400_000 }),
			token({ id: "b", name: "iPad", expiresAt: null }),
		]);
		renderNative("/drop/settings", { device: "desktop", features: FEATURES });
		const win = await screen.findByRole("region", { name: /^Drop/ });
		const iphone = (await within(win).findByText("iPhone")).closest("li");
		const ipad = (await within(win).findByText("iPad")).closest("li");
		expect(iphone?.textContent).toMatch(/Expires /);
		expect(ipad?.textContent).toMatch(/No expiry/);
	});
});
