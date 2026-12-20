import type { DropLinkCreated, DropLinkView } from "@neo/shared";
import { DEFAULT_DROP_SETTINGS } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { renderNative } from "@/test/render-native";
import { ShareLinkDialog } from "./ShareLinkDialog";

const api = vi.hoisted(() => ({
	auth: { confirm: { mutate: vi.fn() } },
	storage: { mounts: { list: { query: vi.fn() } } },
	apiTokens: { list: { query: vi.fn() } },
	drop: {
		me: { mutate: vi.fn() },
		usage: { query: vi.fn() },
		devices: { list: { query: vi.fn() } },
		items: { list: { query: vi.fn() } },
		settings: { get: { query: vi.fn() } },
		rooms: { list: { query: vi.fn() } },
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
	vi.useRealTimers();
});

describe("the Links section", () => {
	it("lists each link with what it is, its password and its use, and only an active one can be revoked", async () => {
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
			}),
			link({
				id: "l3",
				title: "old.zip",
				itemName: "old.zip",
				state: "revoked",
			}),
			link({
				id: "l4",
				title: "gone.txt",
				itemName: "gone.txt",
				state: "expired",
			}),
		]);
		renderNative("/drop/links", { device: "desktop", features: FEATURES });
		const win = await screen.findByRole("region", { name: /^Drop/ });
		const row = (await within(win).findByText("report.pdf")).closest("li");
		expect(row?.textContent).toMatch(/Download link, with a password/);
		expect(row?.textContent).toMatch(/Opened 2 times/);
		const upload = within(win).getByText("Trip photos").closest("li");
		expect(upload?.textContent).toMatch(/Upload-only link/);
		expect(upload?.textContent).toMatch(/Never opened/);
		expect(within(win).getAllByRole("button", { name: /Revoke/ })).toHaveLength(
			2,
		);
		expect(within(win).getAllByText("Revoked").length).toBeGreaterThan(0);
	});

	it("says what to do when there are no links, and that a hostname is needed first", async () => {
		api.drop.settings.get.query.mockResolvedValue(DEFAULT_DROP_SETTINGS);
		renderNative("/drop/links", { device: "desktop", features: FEATURES });
		const win = await screen.findByRole("region", { name: /^Drop/ });
		expect(await within(win).findByText(/No links yet/)).toBeTruthy();
		expect(
			await within(win).findByText("Set up a public address first"),
		).toBeTruthy();
	});

	it("revokes a link after the owner confirms", async () => {
		api.drop.links.list.query.mockResolvedValue([link()]);
		api.drop.links.revoke.mutate.mockResolvedValue({});
		const user = userEvent.setup();
		renderNative("/drop/links", { device: "desktop", features: FEATURES });
		const win = await screen.findByRole("region", { name: /^Drop/ });
		await user.click(
			await within(win).findByRole("button", { name: /Revoke/ }),
		);
		const dialog = await screen.findByRole("dialog");
		expect(within(dialog).getByText(/the copy that Drop made/)).toBeTruthy();
		await user.click(
			within(dialog).getByRole("button", { name: "Revoke link" }),
		);
		await waitFor(() =>
			expect(api.drop.links.revoke.mutate).toHaveBeenCalledWith({ id: "l1" }),
		);
	});

	it("makes an upload-only link: checks the form first, shows the address once", async () => {
		api.drop.links.create.mutate.mockResolvedValue(
			created({ kind: "upload", title: "Trip photos", itemId: null }),
		);
		const user = userEvent.setup();
		renderNative("/drop/links", { device: "desktop", features: FEATURES });
		const win = await screen.findByRole("region", { name: /^Drop/ });
		await user.click(
			await within(win).findByRole("button", { name: /New upload-only link/ }),
		);
		const dialog = await screen.findByRole("dialog");
		await user.click(within(dialog).getByRole("button", { name: "Make link" }));
		expect(
			await within(dialog).findByText(/Say what the link is for/),
		).toBeTruthy();
		expect(api.drop.links.create.mutate).not.toHaveBeenCalled();

		await user.type(within(dialog).getByLabelText(/Name/), "Trip photos");
		await user.type(within(dialog).getByLabelText(/Password/), "short");
		await user.click(within(dialog).getByRole("button", { name: "Make link" }));
		expect(
			await within(dialog).findByText("A password has 12 to 512 characters."),
		).toBeTruthy();
		expect(api.drop.links.create.mutate).not.toHaveBeenCalled();

		await user.clear(within(dialog).getByLabelText(/Password/));
		await user.type(
			within(dialog).getByLabelText(/Password/),
			"a long enough password",
		);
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
		expect(
			await within(dialog).findByDisplayValue(
				/drop.example.org\/d\/SECRET-TOKEN/,
			),
		).toBeTruthy();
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
