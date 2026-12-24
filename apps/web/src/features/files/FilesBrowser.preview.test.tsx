import type { FileEntry } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { FilesBrowser, type FilesBrowserProps } from "./FilesBrowser";
import { openInTab } from "./preview";
import { type FilesTarget, FilesTargetProvider } from "./target";

const api = vi.hoisted(() => ({
	home: vi.fn(),
	list: vi.fn(),
	stat: vi.fn(),
	read: vi.fn(),
	info: vi.fn(),
	count: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		auth: { confirm: { mutate: vi.fn() } },
		totp: { status: { query: vi.fn() } },
		files: {
			home: { query: api.home },
			list: { query: api.list },
			stat: { query: api.stat },
			read: { query: api.read },
			info: { query: api.info },
			count: { query: api.count },
		},
	},
}));
vi.mock("./preview", async (importOriginal) => ({
	...(await importOriginal<typeof import("./preview")>()),
	openInTab: vi.fn(),
}));

const HOME = "/home/user";
const entry = (name: string, type: FileEntry["type"] = "file"): FileEntry => ({
	name,
	type,
	size: 5,
	mtime: 1_700_000_000_000,
	mode: type === "dir" ? 0o755 : 0o644,
	link: null,
});

beforeEach(() => {
	vi.clearAllMocks();
	vi.restoreAllMocks();
	api.home.mockResolvedValue({
		home: HOME,
		user: "user",
		maxUploadBytes: 1000,
		places: [],
	});
	api.list.mockImplementation(async ({ path }: { path: string }) => ({
		path,
		entries: [
			entry("docs", "dir"),
			entry("doc.pdf"),
			entry("notes.txt"),
			entry("photo.png"),
		],
		truncated: false,
	}));
	api.stat.mockResolvedValue(entry("doc.pdf"));
	api.read.mockResolvedValue({
		kind: "text",
		content: "hello\n",
		token: "1:6",
		size: 6,
		mtime: 1,
		mode: 0o644,
	});
});

function renderBrowser(
	props: FilesBrowserProps = {},
	target: FilesTarget | null = null,
) {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	const browser = <FilesBrowser {...props} />;
	return render(
		<QueryClientProvider client={queryClient}>
			<ToastProvider>
				<ConfirmProvider>
					<FilesTargetProvider target={target}>{browser}</FilesTargetProvider>
				</ConfirmProvider>
			</ToastProvider>
		</QueryClientProvider>,
	);
}

const row = (name: string) => screen.findByRole("row", { name });
const menuOf = async (
	name: string,
	user: ReturnType<typeof userEvent.setup>,
) => {
	await user.click(
		within(await row(name)).getByRole("button", {
			name: `Actions for ${name}`,
		}),
	);
};

describe("opening by type", () => {
	it("an image opens in the preview, not the editor", async () => {
		const user = userEvent.setup();
		renderBrowser();
		await user.dblClick(await row("photo.png"));
		const dialog = await screen.findByRole("dialog", { name: "photo.png" });
		expect(dialog.querySelector("img")?.getAttribute("src")).toBe(
			"/api/files/preview?path=%2Fhome%2Fuser%2Fphoto.png",
		);
		expect(within(dialog).getByText("1 of 1")).toBeTruthy();
		expect(api.read).not.toHaveBeenCalled();
	});

	it("a text file still opens the editor", async () => {
		const user = userEvent.setup();
		renderBrowser();
		await user.dblClick(await row("notes.txt"));
		await waitFor(() => expect(api.read).toHaveBeenCalled());
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("a PDF opens in a new tab", async () => {
		const user = userEvent.setup();
		renderBrowser();
		await user.dblClick(await row("doc.pdf"));
		expect(openInTab).toHaveBeenCalledWith(
			"/api/files/preview?path=%2Fhome%2Fuser%2Fdoc.pdf",
		);
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(api.stat).not.toHaveBeenCalled();
	});

	it("on iOS a PDF is downloaded instead", async () => {
		vi.spyOn(navigator, "userAgent", "get").mockReturnValue(
			"Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148",
		);
		const hrefs: string[] = [];
		vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
			this: HTMLAnchorElement,
		) {
			hrefs.push(this.getAttribute("href") ?? "");
		});
		const user = userEvent.setup();
		renderBrowser();
		await user.dblClick(await row("doc.pdf"));
		await waitFor(() =>
			expect(hrefs).toEqual([
				"/api/files/download?path=%2Fhome%2Fuser%2Fdoc.pdf",
			]),
		);
		expect(api.stat).toHaveBeenCalledWith({ path: `${HOME}/doc.pdf` });
		expect(openInTab).not.toHaveBeenCalled();
	});

	it("the row menu says Open for what is previewed and Edit for the rest", async () => {
		const user = userEvent.setup();
		renderBrowser();
		await menuOf("photo.png", user);
		expect(await screen.findByRole("menuitem", { name: "Open" })).toBeTruthy();
		await user.keyboard("{Escape}");
		await menuOf("notes.txt", user);
		expect(await screen.findByRole("menuitem", { name: "Edit" })).toBeTruthy();
		expect(screen.queryByRole("menuitem", { name: "Open" })).toBeNull();
	});

	it("a machine's file is previewed from that machine, by its UUID", async () => {
		const user = userEvent.setup();
		renderBrowser(
			{},
			{
				kind: "machine",
				machineId: "1f0e9b2a-4c3d-4e5f-8a9b-0c1d2e3f4a5b",
				machine: "vm-web",
				account: "dev",
			},
		);
		await user.dblClick(await row("photo.png"));
		const dialog = await screen.findByRole("dialog", { name: "photo.png" });
		expect(dialog.querySelector("img")?.getAttribute("src")).toContain(
			"&machine=1f0e9b2a-4c3d-4e5f-8a9b-0c1d2e3f4a5b",
		);
	});

	it.each<[string, FilesBrowserProps]>([
		["a folder's menu has Info", {}],
		["a read-only browser offers Info too", { readOnly: true }],
	])("%s", async (_what, props) => {
		api.info.mockResolvedValue({
			...entry("docs", "dir"),
			uid: 1,
			gid: 1,
			owner: null,
			group: null,
		});
		api.count.mockResolvedValue({
			bytes: 0,
			files: 0,
			folders: 0,
			unreadable: 0,
			complete: true,
		});
		const user = userEvent.setup();
		renderBrowser(props);
		await menuOf("docs", user);
		await user.click(await screen.findByRole("menuitem", { name: "Info" }));
		const dialog = await screen.findByRole("dialog", { name: "Info" });
		expect(within(dialog).getByText(`${HOME}/docs`)).toBeTruthy();
		await within(dialog).findByText("0 B, 0 files, 0 folders");
		expect(api.info).toHaveBeenCalledWith({ path: `${HOME}/docs` });
		expect(api.count).toHaveBeenCalledWith({ path: `${HOME}/docs` });
	});

	it.each<[string, FilesBrowserProps, boolean]>([
		["offers Edit for an SVG and for Markdown", {}, true],
		["has no Edit in a read-only browser", { readOnly: true }, false],
		[
			"has no Edit for a file the page holds read-only",
			{ decorate: () => ({ readOnly: true }) },
			false,
		],
	])("the preview %s", async (_what, props, editable) => {
		api.list.mockResolvedValue({
			path: HOME,
			entries: [entry("logo.svg"), entry("readme.md")],
			truncated: false,
		});
		const user = userEvent.setup();
		renderBrowser(props);
		for (const name of ["logo.svg", "readme.md"]) {
			await user.dblClick(await row(name));
			const dialog = await screen.findByRole("dialog", { name });
			expect(
				within(dialog).queryByRole("button", { name: "Edit" }) !== null,
			).toBe(editable);
			await user.keyboard("{Escape}");
			await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		}
	});

	it("an SVG can still be edited as text", async () => {
		api.list.mockResolvedValue({
			path: HOME,
			entries: [entry("logo.svg")],
			truncated: false,
		});
		const user = userEvent.setup();
		renderBrowser();
		await user.dblClick(await row("logo.svg"));
		await user.click(await screen.findByRole("button", { name: "Edit" }));
		expect(await screen.findByLabelText("Contents of logo.svg")).toBeTruthy();
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("going to another folder closes the preview", async () => {
		const user = userEvent.setup();
		const queryClient = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		const tree = (initialPath: string) => (
			<QueryClientProvider client={queryClient}>
				<ToastProvider>
					<ConfirmProvider>
						<FilesBrowser initialPath={initialPath} followInitialPath />
					</ConfirmProvider>
				</ToastProvider>
			</QueryClientProvider>
		);
		const view = render(tree(HOME));
		await user.dblClick(await row("photo.png"));
		await screen.findByRole("dialog", { name: "photo.png" });
		view.rerender(tree(`${HOME}/docs`));
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
	});
});
