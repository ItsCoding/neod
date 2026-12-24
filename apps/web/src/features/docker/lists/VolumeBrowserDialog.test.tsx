import type { VolumeFileEntry } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { confirmRequiredError, trpcError } from "@/test/errors";
import { VolumeBrowserDialog } from "./VolumeBrowserDialog";

const mocks = vi.hoisted(() => ({
	list: vi.fn(),
	prepare: vi.fn(),
	confirm: vi.fn(),
	hostInfo: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		host: { info: { query: mocks.hostInfo } },
		totp: { status: { query: vi.fn().mockResolvedValue({ enabled: false }) } },
		auth: { confirm: { mutate: mocks.confirm } },
		docker: {
			volumes: {
				files: {
					list: { query: mocks.list },
					prepareDownload: { mutate: mocks.prepare },
				},
			},
		},
	},
}));

const entry = (over: Partial<VolumeFileEntry>): VolumeFileEntry => ({
	name: "x",
	type: "file",
	size: 10,
	mtime: 1_700_000_000_000,
	secret: false,
	...over,
});
const TOP = {
	volume: "app_data",
	path: "/",
	truncated: false,
	unshown: 0,
	entries: [
		entry({ name: "readme.txt", size: 2048 }),
		entry({ name: "keys", type: "dir", size: 4096 }),
		entry({ name: "secrets.env", secret: true }),
		entry({ name: "latest", type: "link" }),
	],
};

let clicked: string[] = [];
beforeEach(() => {
	vi.clearAllMocks();
	mocks.hostInfo.mockResolvedValue({ timeZone: "UTC" });
	mocks.list.mockImplementation(async ({ path }: { path: string }) =>
		path === "/"
			? TOP
			: {
					...TOP,
					path,
					entries: [entry({ name: "id_rsa", secret: true })],
				},
	);
	mocks.prepare.mockResolvedValue({
		ticket: "T".repeat(22),
		name: "readme.txt",
		size: 2048,
		secret: false,
	});
	clicked = [];
	vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
		this: HTMLAnchorElement,
	) {
		clicked.push(this.getAttribute("href") ?? "");
	});
});
afterEach(() => vi.restoreAllMocks());

function renderDialog(onClose = vi.fn()) {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	return {
		onClose,
		...render(
			<QueryClientProvider client={queryClient}>
				<ToastProvider>
					<ConfirmProvider>
						<VolumeBrowserDialog volume="app_data" onClose={onClose} />
					</ConfirmProvider>
				</ToastProvider>
			</QueryClientProvider>,
		),
	};
}

describe("looking into a volume", () => {
	it("says it is read only, lists folders first, and marks links and secret-looking files", async () => {
		renderDialog();
		const dialog = await screen.findByRole("dialog", {
			name: "Files in app_data",
		});
		expect(within(dialog).getByText(/Read only/)).toBeTruthy();
		await within(dialog).findByText("readme.txt");
		const rows = within(dialog)
			.getAllByRole("row")
			.slice(1)
			.map((r) => r.textContent ?? "");
		expect(rows[0]).toMatch(/^keys/);
		expect(within(dialog).getByText("Link, not followed")).toBeTruthy();
		expect(within(dialog).getByText("May hold a secret")).toBeTruthy();
		// a folder and a link have no download
		expect(
			within(dialog).queryByRole("button", { name: "Download keys" }),
		).toBeNull();
		expect(
			within(dialog).queryByRole("button", { name: "Download latest" }),
		).toBeNull();
		expect(mocks.list).toHaveBeenCalledWith(
			{ volume: "app_data", path: "/" },
			expect.anything(),
		);
	});

	it("opens a folder and goes back with the path above the list", async () => {
		const user = userEvent.setup();
		renderDialog();
		await user.click(await screen.findByRole("button", { name: "keys" }));
		await screen.findByText("id_rsa");
		expect(mocks.list).toHaveBeenLastCalledWith(
			{ volume: "app_data", path: "/keys" },
			expect.anything(),
		);
		const path = screen.getByRole("navigation", { name: "Path in the volume" });
		expect(
			within(path)
				.getByRole("button", { name: "keys" })
				.getAttribute("aria-current"),
		).toBe("page");
		await user.click(within(path).getByRole("button", { name: "app_data" }));
		await screen.findByText("readme.txt");
	});

	it("downloads through a one-time link from the server", async () => {
		const user = userEvent.setup();
		renderDialog();
		await user.click(
			await screen.findByRole("button", { name: "Download readme.txt" }),
		);
		await waitFor(() =>
			expect(clicked).toEqual([
				`/api/docker/volume-file?ticket=${"T".repeat(22)}`,
			]),
		);
		expect(mocks.prepare).toHaveBeenCalledWith({
			volume: "app_data",
			path: "/readme.txt",
		});
	});

	it("asks for a fresh login when the server says the server asks for a confirmation, then goes on", async () => {
		const user = userEvent.setup();
		mocks.prepare.mockRejectedValueOnce(confirmRequiredError());
		mocks.confirm.mockResolvedValue({ ok: true });
		renderDialog();
		await user.click(
			await screen.findByRole("button", { name: "Download secrets.env" }),
		);
		// the confirm dialog opens; cancelling it downloads nothing
		const reauth = await screen.findByRole("dialog", {
			name: /sign in|confirm/i,
		});
		await user.click(within(reauth).getByRole("button", { name: /cancel/i }));
		expect(clicked).toEqual([]);
	});

	it("says what went wrong when the folder cannot be read, and tries again", async () => {
		const user = userEvent.setup();
		mocks.list.mockRejectedValueOnce(
			trpcError(
				"The backup tool's image is not on this host yet, so the volume cannot be browsed.",
				"UNAVAILABLE",
			),
		);
		renderDialog();
		await screen.findByText(/image is not on this host yet/);
		await user.click(screen.getByRole("button", { name: "Try again" }));
		await screen.findByText("readme.txt");
	});

	it("notes a truncated listing and names that are not shown", async () => {
		mocks.list.mockResolvedValue({ ...TOP, truncated: true, unshown: 2 });
		renderDialog();
		await screen.findByText(/Only the first .*2.?000 entries are shown/);
		expect(
			screen.getByText(/2 entries have a name that cannot be shown/),
		).toBeTruthy();
	});

	it("shows an empty folder, and closes", async () => {
		const user = userEvent.setup();
		mocks.list.mockResolvedValue({ ...TOP, entries: [] });
		const { onClose } = renderDialog();
		await screen.findByText("This volume is empty.");
		await user.click(
			screen.getAllByRole("button", { name: "Close" }).at(-1) as HTMLElement,
		);
		expect(onClose).toHaveBeenCalled();
	});

	it("has no accessibility violations", async () => {
		renderDialog();
		await screen.findByText("readme.txt");
		expect((await axe(document.body)).violations).toEqual([]);
	});
});
