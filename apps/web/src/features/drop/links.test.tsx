import type { DropLinkCreated, DropLinkView } from "@neo/shared";
import { DEFAULT_DROP_SETTINGS } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { renderNative } from "@/test/render-native";
import { resetDraft } from "./draft";
import { ShareLinkDialog } from "./ShareLinkDialog";

const api = vi.hoisted(() => ({
	auth: { confirm: { mutate: vi.fn() } },
	storage: { mounts: { list: { query: vi.fn() } } },
	apiTokens: { list: { query: vi.fn() } },
	drop: {
		me: { mutate: vi.fn() },
		usage: { query: vi.fn() },
		devices: { list: { query: vi.fn() } },
		items: { list: { query: vi.fn() }, remove: { mutate: vi.fn() } },
		settings: { get: { query: vi.fn() } },
		rooms: { list: { query: vi.fn() } },
		links: {
			list: { query: vi.fn() },
			create: { mutate: vi.fn() },
			revoke: { mutate: vi.fn() },
			update: { mutate: vi.fn() },
			address: { mutate: vi.fn() },
			forget: { mutate: vi.fn() },
			shareFromFiles: { mutate: vi.fn() },
			freezeStatus: { query: vi.fn() },
		},
	},
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));
const level = vi.hoisted(() => ({ now: "full" as "full" | "view" }));
vi.mock("@/features/access/FullAccessOnly", async (original) => ({
	...(await original<typeof import("@/features/access/FullAccessOnly")>()),
	useViewLevel: () => level.now === "view",
}));

const NOW = Date.now();
const link = (over: Partial<DropLinkView> = {}): DropLinkView => ({
	id: "l1",
	kind: "download",
	title: "report.pdf",
	itemId: "i1",
	itemName: "report.pdf",
	createdAt: NOW - 60_000,
	expiresAt: NOW + 3 * 86_400_000,
	hasPassword: false,
	capBytes: null,
	usedBytes: 0,
	uses: 0,
	lastUsedAt: null,
	revokedAt: null,
	state: "active",
	...over,
});
const created = (over: Partial<DropLinkView> = {}): DropLinkCreated => ({
	link: link(over),
	url: "https://drop.example.org/d/SECRET-TOKEN",
});

const FEATURES = ["home", "settings", "settings.storage"] as const;

beforeEach(() => {
	resetDraft();
	vi.resetAllMocks();
	api.auth.confirm.mutate.mockResolvedValue({ csrfToken: "t" });
	api.storage.mounts.list.query.mockResolvedValue([]);
	api.apiTokens.list.query.mockResolvedValue([]);
	api.drop.me.mutate.mockResolvedValue({ id: "d1", name: "Mac" });
	api.drop.usage.query.mockResolvedValue({
		usedBytes: 0,
		quotaBytes: 50 * 2 ** 30,
		encrypted: false,
		encryptionNote: "",
		target: "local",
		unknownFolders: 0,
	});
	api.drop.devices.list.query.mockResolvedValue([]);
	api.drop.items.list.query.mockResolvedValue({ items: [], nextCursor: null });
	api.drop.rooms.list.query.mockResolvedValue([]);
	api.drop.settings.get.query.mockResolvedValue({
		...DEFAULT_DROP_SETTINGS,
		publicHostname: "drop.example.org",
	});
	api.drop.links.list.query.mockResolvedValue([]);
});

afterEach(() => {
	level.now = "full";
	vi.useRealTimers();
});

const open = async (path = "/drop/links") => {
	const user = userEvent.setup();
	renderNative(path, { device: "desktop", features: FEATURES });
	const win = await screen.findByRole("region", { name: /^Drop/ });
	return { user, win };
};
const rowOf = async (win: HTMLElement, name: string) =>
	(await within(win).findByText(name)).closest("li") as HTMLElement;

describe("links in the list", () => {
	it("says who each link is for and how far it got, and folds the ended ones away", async () => {
		api.drop.links.list.query.mockResolvedValue([
			link({ hasPassword: true, uses: 2, lastUsedAt: NOW - 1000 }),
			link({
				id: "l2",
				kind: "upload",
				title: "Trip photos",
				itemId: null,
				itemName: null,
				capBytes: 2_000_000_000,
				usedBytes: 500_000_000,
				files: 3,
			}),
			link({
				id: "l3",
				title: "old.zip",
				itemName: "old.zip",
				state: "revoked",
				revokedAt: NOW - 86_400_000,
			}),
		]);
		const { user, win } = await open();
		const row = await rowOf(win, "report.pdf");
		expect(row.textContent).toMatch(/Link for someone else/);
		expect(row.textContent).toMatch(/Opened, not downloaded/);
		expect(within(row).getByTitle("With a password")).toBeTruthy();
		const receive = await rowOf(win, "Trip photos");
		expect(receive.textContent).toMatch(
			/Link to send me files · 500 MB of 2 GB/,
		);
		expect(receive.textContent).toMatch(/3 files received/);
		expect(within(win).queryByText("old.zip")).toBeNull();

		await user.click(within(win).getByRole("button", { name: /Ended \(1\)/ }));
		const ended = await rowOf(win, "old.zip");
		expect(ended.textContent).toMatch(/Taken back yesterday/);
		expect(within(win).getByRole("button", { name: "Links" })).toHaveProperty(
			"ariaPressed",
			"true",
		);
	});

	it("says what to do when there is nothing yet, and that a public address is needed first", async () => {
		api.drop.settings.get.query.mockResolvedValue(DEFAULT_DROP_SETTINGS);
		const { user, win } = await open();
		expect(await within(win).findByText("Nothing sent yet")).toBeTruthy();
		expect(
			await within(win).findByText("Set up a public address first"),
		).toBeTruthy();
		await user.click(
			within(win).getByRole("button", { name: "Let someone send me files" }),
		);
		const dialog = await screen.findByRole("dialog");
		expect(
			within(dialog).getByText("This needs a public address"),
		).toBeTruthy();
		expect(
			within(dialog).getByRole("link", { name: "Set it up" }),
		).toBeTruthy();
	});

	it("takes a link back after the owner confirms", async () => {
		api.drop.links.list.query.mockResolvedValue([link()]);
		api.drop.links.revoke.mutate.mockResolvedValue({});
		const { user, win } = await open();
		await user.click(
			await within(win).findByRole("button", {
				name: "Take back: report.pdf",
			}),
		);
		const dialog = await screen.findByRole("dialog");
		expect(
			within(dialog).getByText(/The link stops working at once/),
		).toBeTruthy();
		await user.click(within(dialog).getByRole("button", { name: "Take back" }));
		await waitFor(() =>
			expect(api.drop.links.revoke.mutate).toHaveBeenCalledWith({ id: "l1" }),
		);
		expect(await screen.findByText("Taken back")).toBeTruthy();
	});

	it("changes only what was changed, and keeps the address", async () => {
		api.drop.links.list.query.mockResolvedValue([link({ hasPassword: true })]);
		api.drop.links.update.mutate.mockResolvedValue({});
		const { user, win } = await open();
		await user.click(
			await within(win).findByRole("button", { name: "Change: report.pdf" }),
		);
		const dialog = await screen.findByRole("dialog");
		// a link that hands out a file has no name of its own
		expect(within(dialog).queryByLabelText("Name")).toBeNull();
		await user.selectOptions(within(dialog).getByLabelText("Works for"), "14");
		await user.click(within(dialog).getByRole("button", { name: "Save" }));
		await waitFor(() =>
			expect(api.drop.links.update.mutate).toHaveBeenCalledWith({
				id: "l1",
				expiresDays: 14,
			}),
		);
		expect(await screen.findByText("The link stays the same.")).toBeTruthy();
	});

	it("takes a password off only when it is switched off, and asks nothing when nothing changed", async () => {
		api.drop.links.list.query.mockResolvedValue([link({ hasPassword: true })]);
		api.drop.links.update.mutate.mockResolvedValue({});
		const { user, win } = await open();
		const change = await within(win).findByRole("button", {
			name: "Change: report.pdf",
		});
		await user.click(change);
		let dialog = await screen.findByRole("dialog");
		await user.click(within(dialog).getByRole("button", { name: "Save" }));
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect(api.drop.links.update.mutate).not.toHaveBeenCalled();

		await user.click(change);
		dialog = await screen.findByRole("dialog");
		await user.click(within(dialog).getByRole("switch", { name: /Password/ }));
		await user.click(within(dialog).getByRole("button", { name: "Save" }));
		await waitFor(() =>
			expect(api.drop.links.update.mutate).toHaveBeenCalledWith({
				id: "l1",
				password: null,
			}),
		);
	});

	it("counts again after the owner deletes a file that came through a link", async () => {
		api.drop.items.list.query.mockResolvedValue({
			items: [
				{
					id: "g1",
					kind: "file",
					name: "cake.jpg",
					size: 10,
					origin: { by: "guest", linkId: "l2", label: "Trip photos" },
					createdAt: NOW,
					kept: false,
					expiresAt: NOW + 86_400_000,
				},
			],
			nextCursor: null,
		});
		api.drop.items.remove.mutate.mockResolvedValue({ ok: true });
		const { user, win } = await open("/drop");
		await user.click(
			await within(win).findByRole("button", { name: "Delete: cake.jpg" }),
		);
		const asked = api.drop.links.list.query.mock.calls.length;
		await user.click(
			within(await screen.findByRole("dialog")).getByRole("button", {
				name: "Delete",
			}),
		);
		await waitFor(() =>
			expect(api.drop.links.list.query.mock.calls.length).toBeGreaterThan(
				asked,
			),
		);
	});

	it("shows the full name and line on hover, where the row cuts them", async () => {
		api.drop.links.list.query.mockResolvedValue([link()]);
		const { win } = await open();
		const row = await rowOf(win, "report.pdf");
		expect(within(row).getByTitle("report.pdf").textContent).toBe("report.pdf");
		expect(within(row).getByTitle(/^Link for someone else · /)).toBeTruthy();
	});

	it("offers no taking back of a file while it is not known whether a link hands it out", async () => {
		api.drop.links.list.query.mockRejectedValue(new Error("busy"));
		api.drop.items.list.query.mockResolvedValue({
			items: [
				{
					id: "i1",
					kind: "file",
					name: "report.pdf",
					size: 10,
					origin: { by: "owner", deviceId: "d1" },
					createdAt: NOW,
					kept: true,
					expiresAt: null,
				},
			],
			nextCursor: null,
		});
		const { win } = await open("/drop");
		await within(win).findByText("Could not load the links", undefined, {
			timeout: 5000,
		});
		await rowOf(win, "report.pdf");
		expect(
			within(win).queryByRole("button", { name: "Take back: report.pdf" }),
		).toBeNull();
	});

	it("searches the ended ones too, and says there is nothing only when there is nothing", async () => {
		api.drop.links.list.query.mockResolvedValue([
			link({ state: "revoked", revokedAt: NOW - 1000 }),
		]);
		const { user, win } = await open("/drop");
		expect(
			await within(win).findByRole("button", { name: "Ended (1)" }),
		).toBeTruthy();
		expect(within(win).queryByText("Nothing sent yet")).toBeNull();
		await user.type(within(win).getByLabelText("Search names and text"), "zzz");
		await waitFor(() =>
			expect(
				within(win).queryByRole("button", { name: "Ended (1)" }),
			).toBeNull(),
		);
		expect(within(win).getByText("Nothing found.")).toBeTruthy();
		await user.clear(within(win).getByLabelText("Search names and text"));
		await user.type(
			within(win).getByLabelText("Search names and text"),
			"repo",
		);
		expect(
			await within(win).findByRole("button", { name: "Ended (1)" }),
		).toBeTruthy();
		expect(within(win).queryByText("Nothing found.")).toBeNull();
	});

	it("asks once for an address however often Copy link is tapped", async () => {
		api.drop.links.list.query.mockResolvedValue([link({ canCopy: true })]);
		api.drop.links.address.mutate.mockReturnValue(new Promise(() => {}));
		const { user, win } = await open();
		const copy = await within(win).findByRole("button", {
			name: "Copy link: report.pdf",
		});
		await user.click(copy);
		await user.click(copy);
		expect(api.drop.links.address.mutate).toHaveBeenCalledTimes(1);
	});

	it("removes an ended link once however often Remove now is tapped", async () => {
		api.drop.links.list.query.mockResolvedValue([
			link({ state: "revoked", revokedAt: NOW - 1000 }),
		]);
		api.drop.links.forget.mutate.mockReturnValue(new Promise(() => {}));
		const { user, win } = await open();
		await user.click(
			await within(win).findByRole("button", { name: "Ended (1)" }),
		);
		const remove = within(win).getByRole("button", {
			name: "Remove now: report.pdf",
		});
		await user.click(remove);
		await user.click(remove);
		expect(api.drop.links.forget.mutate).toHaveBeenCalledTimes(1);
	});

	it("copies the address again, asking for it only then", async () => {
		api.drop.links.list.query.mockResolvedValue([link({ canCopy: true })]);
		api.drop.links.address.mutate.mockResolvedValue({
			url: "https://drop.example.org/d/SECRET-TOKEN",
		});
		const { user, win } = await open();
		const copy = await within(win).findByRole("button", {
			name: "Copy link: report.pdf",
		});
		expect(api.drop.links.address.mutate).not.toHaveBeenCalled();
		await user.click(copy);
		expect(await screen.findByText("Link copied")).toBeTruthy();
		expect(await navigator.clipboard.readText()).toBe(
			"https://drop.example.org/d/SECRET-TOKEN",
		);
	});

	it("does not offer to copy an address that cannot be shown again", async () => {
		api.drop.links.list.query.mockResolvedValue([link({ canCopy: false })]);
		const { user, win } = await open();
		const copy = await within(win).findByRole("button", {
			name: "Copy link: report.pdf",
		});
		expect(copy.getAttribute("aria-disabled")).toBe("true");
		await user.click(copy);
		expect(api.drop.links.address.mutate).not.toHaveBeenCalled();
	});

	it("offers nothing that changes anything where this network may only look", async () => {
		level.now = "view";
		api.drop.links.list.query.mockResolvedValue([link({ canCopy: true })]);
		const { win } = await open();
		await rowOf(win, "report.pdf");
		for (const name of [/^Copy link/, /^Change/, /^Take back/, /send me files/])
			expect(within(win).queryByRole("button", { name })).toBeNull();
	});

	it("makes a link to send files: checks the form first, shows the address", async () => {
		api.drop.links.create.mutate.mockResolvedValue(
			created({ kind: "upload", title: "Trip photos", itemId: null }),
		);
		const { user, win } = await open();
		await user.click(
			await within(win).findByRole("button", {
				name: "Let someone send me files",
			}),
		);
		const dialog = await screen.findByRole("dialog");
		await user.click(within(dialog).getByRole("button", { name: "Make link" }));
		expect(
			await within(dialog).findByText(/Say what the link is for/),
		).toBeTruthy();
		expect(api.drop.links.create.mutate).not.toHaveBeenCalled();

		await user.type(within(dialog).getByLabelText(/Name/), "Trip photos");
		await user.click(within(dialog).getByRole("switch", { name: "Password" }));
		const password = () =>
			within(dialog).getByLabelText("Password", {
				selector: "input[type=password]",
			});
		await user.type(password(), "short");
		await user.click(within(dialog).getByRole("button", { name: "Make link" }));
		expect(
			await within(dialog).findByText("A password has 12 to 512 characters."),
		).toBeTruthy();
		expect(api.drop.links.create.mutate).not.toHaveBeenCalled();

		await user.clear(password());
		await user.type(password(), "a long enough password");
		await user.clear(within(dialog).getByLabelText(/Size limit/));
		await user.type(within(dialog).getByLabelText(/Size limit/), "2");
		await user.click(within(dialog).getByRole("button", { name: "Make link" }));
		await waitFor(() =>
			expect(api.drop.links.create.mutate).toHaveBeenCalledWith({
				kind: "upload",
				title: "Trip photos",
				expiresDays: 7,
				password: "a long enough password",
				capBytes: 2_000_000_000,
			}),
		);
		// the dialog closes, and the page shows the address
		expect(
			await within(win).findByDisplayValue(
				/drop\.example\.org\/d\/SECRET-TOKEN/,
			),
		).toBeTruthy();
		expect(within(win).getByText("Ready to receive files")).toBeTruthy();
		expect(screen.queryByRole("dialog")).toBeNull();
	});
});

function mount(props: Partial<Parameters<typeof ShareLinkDialog>[0]> = {}) {
	const onClose = vi.fn();
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	render(
		<QueryClientProvider client={queryClient}>
			<ToastProvider>
				<ConfirmProvider>
					<ShareLinkDialog
						path="/srv/report.pdf"
						name="report.pdf"
						isFolder={false}
						onClose={onClose}
						{...props}
					/>
				</ConfirmProvider>
			</ToastProvider>
		</QueryClientProvider>,
	);
	return { onClose };
}

describe("Share link from Files", () => {
	it("makes the link in one call and shows the address", async () => {
		api.drop.links.shareFromFiles.mutate.mockResolvedValue({
			state: "done",
			jobId: "j1",
			created: created(),
		});
		const user = userEvent.setup();
		mount();
		const dialog = await screen.findByRole("dialog");
		await user.click(within(dialog).getByRole("button", { name: "Make link" }));
		await waitFor(() =>
			expect(api.drop.links.shareFromFiles.mutate).toHaveBeenCalledWith({
				path: "/srv/report.pdf",
				expiresDays: 7,
			}),
		);
		expect(
			await within(dialog).findByDisplayValue(/\/d\/SECRET-TOKEN/),
		).toBeTruthy();
	});

	it("passes the terminal session of a machine's files, and says a folder is a zip", async () => {
		api.drop.links.shareFromFiles.mutate.mockResolvedValue({
			state: "done",
			jobId: "j1",
			created: created(),
			skipped: 2,
		});
		const user = userEvent.setup();
		mount({
			isFolder: true,
			name: "photos",
			path: "/srv/photos",
			session: "s1",
		});
		const dialog = await screen.findByRole("dialog");
		expect(within(dialog).getByText(/this folder as a zip/)).toBeTruthy();
		await user.click(within(dialog).getByRole("button", { name: "Make link" }));
		await waitFor(() =>
			expect(api.drop.links.shareFromFiles.mutate).toHaveBeenCalledWith(
				expect.objectContaining({ path: "/srv/photos", session: "s1" }),
			),
		);
		expect(
			await within(dialog).findByText(/2 links and special files were/),
		).toBeTruthy();
	});

	it("cannot make a link before a hostname is published", async () => {
		api.drop.settings.get.query.mockResolvedValue(DEFAULT_DROP_SETTINGS);
		mount();
		const dialog = await screen.findByRole("dialog");
		await within(dialog).findByText("Set up a public address first");
		expect(
			within(dialog)
				.getByRole("button", { name: "Make link" })
				.getAttribute("aria-disabled"),
		).toBe("true");
	});

	it("follows a copy in the background with a progress bar until the link is ready", async () => {
		api.drop.links.shareFromFiles.mutate.mockResolvedValue({
			state: "running",
			jobId: "j9",
			copiedBytes: 0,
			totalBytes: 400_000_000,
		});
		api.drop.links.freezeStatus.query
			.mockResolvedValueOnce({
				state: "running",
				jobId: "j9",
				copiedBytes: 200_000_000,
				totalBytes: 400_000_000,
			})
			.mockResolvedValueOnce({
				state: "done",
				jobId: "j9",
				created: created(),
			});
		const user = userEvent.setup();
		mount();
		const dialog = await screen.findByRole("dialog");
		await user.click(within(dialog).getByRole("button", { name: "Make link" }));
		expect(await within(dialog).findByText(/Copying/)).toBeTruthy();
		await waitFor(
			() =>
				expect(api.drop.links.freezeStatus.query).toHaveBeenCalledWith({
					jobId: "j9",
				}),
			{ timeout: 4000 },
		);
		expect(
			await within(dialog).findByDisplayValue(/\/d\/SECRET-TOKEN/, undefined, {
				timeout: 6000,
			}),
		).toBeTruthy();
	}, 15_000);

	it("shows a failed copy and lets the owner try again", async () => {
		api.drop.links.shareFromFiles.mutate.mockResolvedValue({
			state: "failed",
			jobId: "j2",
			error: "The disk is full.",
		});
		const user = userEvent.setup();
		mount();
		const dialog = await screen.findByRole("dialog");
		await user.click(within(dialog).getByRole("button", { name: "Make link" }));
		expect(await within(dialog).findByText("The disk is full.")).toBeTruthy();
		expect(
			(
				within(dialog).getByRole("button", {
					name: "Make link",
				}) as HTMLButtonElement
			).disabled,
		).toBe(false);
	});

	it("checks the password before asking the server", async () => {
		const user = userEvent.setup();
		mount();
		const dialog = await screen.findByRole("dialog");
		await user.type(within(dialog).getByLabelText(/Password/), "short");
		await user.click(within(dialog).getByRole("button", { name: "Make link" }));
		expect(
			await within(dialog).findByText("A password has 12 to 512 characters."),
		).toBeTruthy();
		expect(api.drop.links.shareFromFiles.mutate).not.toHaveBeenCalled();
	});
});
