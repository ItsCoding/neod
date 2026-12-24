import type { FileEntry } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	act,
	fireEvent,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { trpcError } from "@/test/errors";
import { FilesBrowser, type FilesBrowserProps } from "./FilesBrowser";
import { baseName, parentOf } from "./paths";
import { nobodyUses } from "./test-fixtures";
import { UploadError } from "./upload";

type Node = { type: "dir" } | { type: "file"; content: string; token: string };

const host = vi.hoisted(() => ({
	nodes: new Map<string, unknown>(),
	home: "/home/user",
	send: vi.fn(),
	me: vi.fn(),
	files: {
		home: vi.fn(),
		list: vi.fn(),
		stat: vi.fn(),
		read: vi.fn(),
		save: vi.fn(),
		create: vi.fn(),
		rename: vi.fn(),
		remove: vi.fn(),
	},
}));
const nodes = host.nodes as Map<string, Node>;

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		auth: { confirm: { mutate: vi.fn() } },
		totp: { status: { query: vi.fn() } },
		files: {
			home: { query: host.files.home },
			list: { query: host.files.list },
			stat: { query: host.files.stat },
			read: { query: host.files.read },
			save: { mutate: host.files.save },
			create: { mutate: host.files.create },
			rename: { mutate: host.files.rename },
			placeInfo: {
				mutate: (input: { paths: string[] }) => nobodyUses(input),
			},
			remove: { mutate: host.files.remove },
		},
	},
}));
vi.mock("./upload", async (importOriginal) => ({
	...(await importOriginal<typeof import("./upload")>()),
	sendUpload: host.send,
}));

const entryOf = (path: string, node: Node): FileEntry => ({
	name: baseName(path),
	type: node.type,
	size: node.type === "file" ? node.content.length : 4096,
	mtime: 1_700_000_000_000,
	mode: node.type === "dir" ? 0o755 : 0o644,
	link: null,
});

function seed() {
	nodes.clear();
	nodes.set("/", { type: "dir" });
	nodes.set("/home", { type: "dir" });
	nodes.set("/home/user", { type: "dir" });
	nodes.set("/home/user/docs", { type: "dir" });
	nodes.set("/home/user/docs/a.txt", {
		type: "file",
		content: "inside",
		token: "1:6",
	});
	nodes.set("/home/user/empty", { type: "dir" });
	nodes.set("/home/user/notes.txt", {
		type: "file",
		content: "line one\nline two\n",
		token: "1:18",
	});
	nodes.set("/home/user/.profile", {
		type: "file",
		content: "# hi\n",
		token: "1:5",
	});
	nodes.set("/home/user/photo.bin", {
		type: "file",
		content: "\u0000",
		token: "1:1",
	});
}

function wire() {
	host.files.home.mockResolvedValue({
		home: host.home,
		user: "user",
		maxUploadBytes: 1000,
		places: [
			{
				id: "home",
				label: "Home",
				path: host.home,
				available: true,
				as: "login",
			},
			{
				id: "host",
				label: "Host (/)",
				path: "/",
				available: true,
				as: "login",
			},
			{
				id: "shares",
				label: "Shares",
				path: "/mnt/neo",
				available: true,
				as: "neo",
			},
			{
				id: "stacks",
				label: "Stacks",
				path: "/srv/stacks",
				available: true,
				as: "neo",
			},
			{
				id: "images",
				label: "Images",
				path: "/var/lib/libvirt/images",
				available: false,
				as: "neo",
			},
		],
	});
	host.files.list.mockImplementation(async ({ path }: { path: string }) => {
		const node = nodes.get(path);
		if (!node) throw trpcError("Not found", "NOT_FOUND");
		if (node.type !== "dir") throw trpcError("That is not a folder", "INVALID");
		if (path === "/secret")
			throw trpcError("Permission denied for user", "FORBIDDEN");
		const entries = [...nodes]
			.filter(([p]) => p !== "/" && parentOf(p) === path)
			.map(([p, n]) => entryOf(p, n));
		return { path, entries, truncated: false };
	});
	host.files.stat.mockImplementation(async ({ path }: { path: string }) => {
		const node = nodes.get(path);
		if (!node) throw trpcError("Not found", "NOT_FOUND");
		return entryOf(path, node);
	});
	host.files.read.mockImplementation(async ({ path }: { path: string }) => {
		const node = nodes.get(path);
		if (!node) throw trpcError("Not found", "NOT_FOUND");
		if (node.type !== "file") throw trpcError("That is a folder", "INVALID");
		if (node.content.includes("\u0000"))
			return { kind: "binary", size: node.content.length };
		return {
			kind: "text",
			content: node.content,
			token: node.token,
			size: node.content.length,
			mtime: 1,
			mode: 0o644,
		};
	});
	host.files.save.mockImplementation(
		async (input: { path: string; content: string }) => {
			const node = nodes.get(input.path);
			if (node?.type === "file") node.content = input.content;
			return {
				status: "saved",
				token: "2:9",
				size: input.content.length,
				mtime: 2,
				atomic: true,
			};
		},
	);
	host.files.create.mockImplementation(
		async ({ path, kind }: { path: string; kind: "file" | "dir" }) => {
			if (nodes.has(path)) throw trpcError("Already exists", "CONFLICT");
			nodes.set(
				path,
				kind === "dir"
					? { type: "dir" }
					: { type: "file", content: "", token: "3:0" },
			);
			return { ok: true };
		},
	);
	host.files.rename.mockImplementation(
		async ({ from, to }: { from: string; to: string }) => {
			const node = nodes.get(from);
			if (!node) throw trpcError("Not found", "NOT_FOUND");
			nodes.delete(from);
			nodes.set(to, node);
			return { ok: true };
		},
	);
	host.files.remove.mockImplementation(async ({ path }: { path: string }) => {
		for (const key of [...nodes.keys()])
			if (key === path || key.startsWith(`${path}/`)) nodes.delete(key);
		return { ok: true };
	});
	host.send.mockResolvedValue(undefined);
}

function renderBrowser(props: FilesBrowserProps = {}) {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	return render(
		<QueryClientProvider client={queryClient}>
			<ToastProvider>
				<ConfirmProvider>
					<FilesBrowser {...props} />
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

beforeEach(() => {
	vi.clearAllMocks();
	seed();
	wire();
});

describe("FilesBrowser", () => {
	it("starts in the home folder, folders first, hidden files off", async () => {
		renderBrowser();
		await row("notes.txt");
		const names = screen
			.getAllByRole("row")
			.slice(1)
			.map((r) => r.getAttribute("aria-label"));
		expect(names).toEqual(["docs", "empty", "notes.txt", "photo.bin"]);
		expect(screen.queryByRole("row", { name: ".profile" })).toBeNull();
		await userEvent.click(
			screen.getByRole("button", { name: "Show hidden files" }),
		);
		expect(await row(".profile")).toBeTruthy();
		expect(localStorage.getItem("neo.files.hidden")).toBe("1");
	});

	it("a place switcher goes to home, the host, shares, stacks and images; one that is missing cannot be chosen", async () => {
		const user = userEvent.setup();
		nodes.set("/mnt", { type: "dir" });
		nodes.set("/mnt/neo", { type: "dir" });
		nodes.set("/mnt/neo/nas", { type: "dir" });
		renderBrowser();
		await row("notes.txt");
		const place = screen.getByRole("combobox", { name: "Place" });
		expect((place as HTMLSelectElement).value).toBe("home");
		expect(
			(screen.getByRole("option", { name: "Images" }) as HTMLOptionElement)
				.disabled,
		).toBe(true);
		await user.selectOptions(place, "shares");
		await row("nas");
		expect(host.files.list).toHaveBeenCalledWith({ path: "/mnt/neo" });
		expect((place as HTMLSelectElement).value).toBe("shares");
		await user.selectOptions(place, "host");
		await row("home");
		expect((place as HTMLSelectElement).value).toBe("host");
	});

	it("starts at initialPath and shows breadcrumbs; a click on a crumb goes there", async () => {
		const user = userEvent.setup();
		renderBrowser({ initialPath: "/home/user/docs" });
		await row("a.txt");
		const crumbs = screen.getByRole("navigation", { name: "Path" });
		expect(
			within(crumbs)
				.getByRole("button", { name: "docs" })
				.getAttribute("aria-current"),
		).toBe("page");
		await user.click(within(crumbs).getByRole("button", { name: "user" }));
		await row("notes.txt");
		expect(host.files.list).toHaveBeenCalledWith({ path: "/home/user" });
	});

	it("a Files window (followInitialPath): a different initialPath from the host moves the browser (a folder opened onto this window); the address it reports itself does not", async () => {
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
		const view = render(tree("/home/user/docs"));
		await row("a.txt");
		// the person goes up by hand; the page then hands the browser the address it reported
		await user.click(
			within(screen.getByRole("navigation", { name: "Path" })).getByRole(
				"button",
				{ name: "user" },
			),
		);
		await row("notes.txt");
		view.rerender(tree("/home/user"));
		await row("notes.txt");
		// somebody opens another folder onto this window: the listing follows the title
		view.rerender(tree("/home/user/docs"));
		await row("a.txt");
		expect(screen.queryByRole("row", { name: "notes.txt" })).toBeNull();
	});

	it("the terminal panel (no followInitialPath): the shell's folder changing after a cd does not move the browser", async () => {
		const user = userEvent.setup();
		const queryClient = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		const tree = (initialPath: string) => (
			<QueryClientProvider client={queryClient}>
				<ToastProvider>
					<ConfirmProvider>
						<FilesBrowser initialPath={initialPath} />
					</ConfirmProvider>
				</ToastProvider>
			</QueryClientProvider>
		);
		const view = render(tree("/home/user/docs"));
		await row("a.txt");
		// the person browses elsewhere in the panel
		await user.click(
			within(screen.getByRole("navigation", { name: "Path" })).getByRole(
				"button",
				{ name: "user" },
			),
		);
		await row("notes.txt");
		host.files.list.mockClear();
		// the shell does a cd; the session's folder reaches the panel as a new initialPath
		view.rerender(tree("/home/user/empty"));
		await new Promise((r) => setTimeout(r, 50));
		expect(screen.getByRole("row", { name: "notes.txt" })).toBeTruthy();
		expect(host.files.list).not.toHaveBeenCalled();
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("falls back to home, with a notice, when the start folder is gone", async () => {
		renderBrowser({ initialPath: "/gone/away" });
		expect(await screen.findByText(/could not be opened/)).toBeTruthy();
		await row("notes.txt");
	});

	it("opens a folder with Enter or a double click, and goes up", async () => {
		const user = userEvent.setup();
		renderBrowser();
		const docs = await row("docs");
		docs.focus();
		await user.keyboard("{Enter}");
		await row("a.txt");
		await user.click(screen.getByRole("button", { name: "Parent folder" }));
		await row("docs");
		fireEvent.doubleClick(await row("docs"));
		await row("a.txt");
	});

	it("moves the selection with the arrow keys", async () => {
		const user = userEvent.setup();
		renderBrowser();
		const first = await row("docs");
		first.focus();
		await user.keyboard("{ArrowDown}{ArrowDown}");
		expect((await row("notes.txt")).getAttribute("aria-selected")).toBe("true");
		expect(document.activeElement).toBe(await row("notes.txt"));
	});

	it("says what is wrong when a folder cannot be shown", async () => {
		const user = userEvent.setup();
		nodes.set("/secret", { type: "dir" });
		renderBrowser({ initialPath: "/secret" });
		// the start folder failed: home is shown with a notice; going there by hand shows the error
		await row("notes.txt");
		await user.click(screen.getByRole("button", { name: "Go to folder…" }));
		await user.clear(screen.getByLabelText("Go to folder"));
		await user.type(screen.getByLabelText("Go to folder"), "/secret{Enter}");
		expect(await screen.findByText("No access")).toBeTruthy();
		expect(
			screen.getAllByText("Permission denied for user").length,
		).toBeGreaterThan(0);
		await user.click(screen.getByRole("button", { name: "Home" }));
		await row("notes.txt");
	});

	it("shows an empty folder, and says when hidden files are the only content", async () => {
		const user = userEvent.setup();
		nodes.set("/home/user/empty/.hidden", {
			type: "file",
			content: "",
			token: "1:0",
		});
		renderBrowser({ initialPath: "/home/user/empty" });
		expect(await screen.findByText("This folder is empty")).toBeTruthy();
		expect(screen.getByText(/1 hidden item is not shown/)).toBeTruthy();
		await user.click(
			screen
				.getAllByRole("button", { name: "Show hidden files" })
				.at(-1) as HTMLElement,
		);
		await row(".hidden");
	});

	it("shows the folder tree and opens a folder from it", async () => {
		const user = userEvent.setup();
		renderBrowser();
		await row("notes.txt");
		const tree = screen.getByRole("tree", { name: "Folders" });
		// the ancestors of the current folder are open
		const item = await within(tree).findByRole("treeitem", { name: /docs/ });
		await user.click(item);
		await row("a.txt");
		expect(
			within(tree)
				.getByRole("treeitem", { name: /docs/ })
				.getAttribute("aria-selected"),
		).toBe("true");
		// arrow keys move in the tree
		item.focus();
		await user.keyboard("{ArrowUp}");
		expect(document.activeElement?.getAttribute("role")).toBe("treeitem");
	});

	it("creates a file and opens it in the editor", async () => {
		const user = userEvent.setup();
		renderBrowser();
		await row("notes.txt");
		await user.click(screen.getByRole("button", { name: "New" }));
		await user.click(await screen.findByRole("menuitem", { name: /New file/ }));
		const dialog = await screen.findByRole("dialog", { name: "New file" });
		await user.type(within(dialog).getByLabelText("Name"), "todo.md");
		await user.click(within(dialog).getByRole("button", { name: "Create" }));
		await waitFor(() =>
			expect(host.files.create).toHaveBeenCalledWith({
				path: "/home/user/todo.md",
				kind: "file",
			}),
		);
		expect(await screen.findByLabelText("Contents of todo.md")).toBeTruthy();
	});

	it("refuses a bad or taken name before asking the host, and shows the host's refusal", async () => {
		const user = userEvent.setup();
		renderBrowser();
		await row("notes.txt");
		await user.click(screen.getByRole("button", { name: "New" }));
		await user.click(
			await screen.findByRole("menuitem", { name: /New folder/ }),
		);
		const dialog = await screen.findByRole("dialog", { name: "New folder" });
		const input = within(dialog).getByLabelText("Name");
		await user.type(input, "a/b");
		expect(within(dialog).getByText("A name cannot contain /")).toBeTruthy();
		expect(
			within(dialog)
				.getByRole("button", { name: "Create" })
				.hasAttribute("disabled"),
		).toBe(true);
		await user.clear(input);
		await user.type(input, "docs");
		expect(
			within(dialog).getByText("That name is already used here"),
		).toBeTruthy();
		await user.clear(input);
		await user.type(input, "fresh");
		nodes.set("/home/user/fresh", { type: "dir" });
		await user.click(within(dialog).getByRole("button", { name: "Create" }));
		expect(await within(dialog).findByText("Already exists")).toBeTruthy();
		expect(host.files.create).toHaveBeenCalledTimes(1);
	});

	it("renames from the menu", async () => {
		const user = userEvent.setup();
		renderBrowser();
		await menuOf("notes.txt", user);
		await user.click(await screen.findByRole("menuitem", { name: /Rename/ }));
		const dialog = await screen.findByRole("dialog", { name: "Rename" });
		const input = within(dialog).getByLabelText("New name");
		await user.clear(input);
		await user.type(input, "ideas.txt");
		await user.click(within(dialog).getByRole("button", { name: "Rename" }));
		await waitFor(() =>
			expect(host.files.rename).toHaveBeenCalledWith({
				from: "/home/user/notes.txt",
				to: "/home/user/ideas.txt",
			}),
		);
		await row("ideas.txt");
		expect(screen.queryByRole("row", { name: "notes.txt" })).toBeNull();
	});

	it("deletes a file after a confirmation", async () => {
		const user = userEvent.setup();
		renderBrowser();
		const target = await row("notes.txt");
		target.focus();
		await user.keyboard("{Delete}");
		const dialog = await screen.findByRole("dialog", {
			name: "Delete this file?",
		});
		await user.click(
			within(dialog).getByRole("button", { name: "Delete file" }),
		);
		await waitFor(() =>
			expect(host.files.remove).toHaveBeenCalledWith({
				path: "/home/user/notes.txt",
				recursive: false,
			}),
		);
		await waitFor(() =>
			expect(screen.queryByRole("row", { name: "notes.txt" })).toBeNull(),
		);
		// and the result is said once, by name
		expect(await screen.findByText("Deleted notes.txt")).toBeTruthy();
	});

	it("says what a delete will do in the future tense, and that a folder goes with its content", async () => {
		const user = userEvent.setup();
		renderBrowser();
		await menuOf("docs", user);
		await user.click(await screen.findByRole("menuitem", { name: /Delete/ }));
		const dialog = await screen.findByRole("dialog", {
			name: "Delete this folder?",
		});
		await waitFor(() =>
			expect(dialog.textContent).toContain(
				"“docs” and everything in it will be deleted for good.",
			),
		);
		expect(
			within(dialog).getByRole("button", { name: "Delete folder" }),
		).toBeTruthy();
	});

	it("deletes an empty folder with one click, a folder with content only when its name is typed", async () => {
		const user = userEvent.setup();
		renderBrowser();
		await menuOf("empty", user);
		await user.click(await screen.findByRole("menuitem", { name: /Delete/ }));
		let dialog = await screen.findByRole("dialog", {
			name: "Delete this folder?",
		});
		const confirm = () =>
			within(dialog).getByRole("button", { name: "Delete folder" });
		await waitFor(() =>
			expect(confirm().getAttribute("aria-disabled")).toBeNull(),
		);
		await user.click(confirm());
		await waitFor(() =>
			expect(host.files.remove).toHaveBeenCalledWith({
				path: "/home/user/empty",
				recursive: false,
			}),
		);

		await menuOf("docs", user);
		await user.click(await screen.findByRole("menuitem", { name: /Delete/ }));
		dialog = await screen.findByRole("dialog", { name: "Delete this folder?" });
		await waitFor(() =>
			expect(
				within(dialog).getByLabelText("Type docs to confirm"),
			).toBeTruthy(),
		);
		// not natively disabled: it says why
		expect(confirm().getAttribute("aria-disabled")).toBe("true");
		expect(within(dialog).getByText(/Type docs below to confirm/)).toBeTruthy();
		await user.type(
			within(dialog).getByLabelText("Type docs to confirm"),
			"doc",
		);
		expect(confirm().getAttribute("aria-disabled")).toBe("true");
		await user.type(within(dialog).getByLabelText("Type docs to confirm"), "s");
		await user.click(confirm());
		await waitFor(() =>
			expect(host.files.remove).toHaveBeenLastCalledWith({
				path: "/home/user/docs",
				recursive: true,
			}),
		);
	});

	it("copies a path", async () => {
		const user = userEvent.setup();
		const writeText = vi.fn().mockResolvedValue(undefined);
		Object.defineProperty(navigator, "clipboard", {
			value: { writeText },
			configurable: true,
		});
		renderBrowser();
		await menuOf("notes.txt", user);
		await user.click(
			await screen.findByRole("menuitem", { name: /Copy path/ }),
		);
		await waitFor(() =>
			expect(writeText).toHaveBeenCalledWith("/home/user/notes.txt"),
		);
	});

	it("offers Open in terminal for folders when the host page can do it", async () => {
		const user = userEvent.setup();
		const onOpenInTerminal = vi.fn();
		renderBrowser({ onOpenInTerminal });
		await menuOf("docs", user);
		await user.click(
			await screen.findByRole("menuitem", { name: /Open in terminal/ }),
		);
		expect(onOpenInTerminal).toHaveBeenCalledWith("/home/user/docs");
	});

	it("does not offer Open in terminal without a handler", async () => {
		const user = userEvent.setup();
		renderBrowser();
		await menuOf("docs", user);
		await screen.findByRole("menuitem", { name: /Rename/ });
		expect(
			screen.queryByRole("menuitem", { name: /Open in terminal/ }),
		).toBeNull();
	});

	it("offers Share link for a file and a folder when the page can make links, and not for a frozen browser", async () => {
		const user = userEvent.setup();
		const onShareLink = vi.fn();
		const view = renderBrowser({ onShareLink });
		await menuOf("docs", user);
		await user.click(
			await screen.findByRole("menuitem", { name: /Share link/ }),
		);
		expect(onShareLink).toHaveBeenCalledWith(
			"/home/user/docs",
			expect.objectContaining({ name: "docs", type: "dir" }),
		);
		view.unmount();
		const frozen = vi.fn();
		renderBrowser({ onShareLink: frozen, readOnly: true });
		await menuOf("notes.txt", user);
		await screen.findByRole("menuitem", { name: /Open/ });
		expect(screen.queryByRole("menuitem", { name: /Share link/ })).toBeNull();
	});

	it("has no Share link without a handler", async () => {
		const user = userEvent.setup();
		renderBrowser();
		await menuOf("notes.txt", user);
		await screen.findByRole("menuitem", { name: /Copy path/ });
		expect(screen.queryByRole("menuitem", { name: /Share link/ })).toBeNull();
	});

	it("downloads through the gate: looks at the file, then lets the browser fetch it", async () => {
		const user = userEvent.setup();
		const click = vi
			.spyOn(HTMLAnchorElement.prototype, "click")
			.mockImplementation(() => {});
		renderBrowser();
		await menuOf("notes.txt", user);
		await user.click(await screen.findByRole("menuitem", { name: /Download/ }));
		await waitFor(() => expect(click).toHaveBeenCalled());
		expect(host.files.stat).toHaveBeenCalledWith({
			path: "/home/user/notes.txt",
		});
		click.mockRestore();
	});

	it("has no accessibility violations", async () => {
		const { container } = renderBrowser();
		await row("notes.txt");
		expect((await axe(container)).violations).toEqual([]);
	});
});

describe("uploads", () => {
	const pick = (files: File[]) => {
		const input = screen.getByTestId("fb-picker") as HTMLInputElement;
		fireEvent.change(input, { target: { files } });
	};

	it("checks the name, sends the file to the folder and lists the folder again", async () => {
		renderBrowser();
		await row("notes.txt");
		pick([new File(["hello"], "new.txt")]);
		await waitFor(() => expect(host.send).toHaveBeenCalled());
		expect(host.send.mock.calls[0]?.[0]).toMatchObject({
			dir: "/home/user",
			name: "new.txt",
			overwrite: false,
		});
		expect(await screen.findByText("Uploaded")).toBeTruthy();
		// the folder was listed again after the upload
		await waitFor(() =>
			expect(
				host.files.list.mock.calls.filter((c) => c[0].path === "/home/user")
					.length,
			).toBeGreaterThan(1),
		);
	});

	it("tells its window while an upload is in flight", async () => {
		const onUploadingChange = vi.fn();
		let release: (() => void) | undefined;
		host.send.mockImplementationOnce(
			() =>
				new Promise<void>((resolve) => {
					release = () => resolve();
				}),
		);
		renderBrowser({ onUploadingChange });
		await row("notes.txt");
		pick([new File(["hello"], "slow.txt")]);
		await waitFor(() =>
			expect(onUploadingChange).toHaveBeenLastCalledWith(true),
		);
		await act(async () => release?.());
		await waitFor(() =>
			expect(onUploadingChange).toHaveBeenLastCalledWith(false),
		);
	});

	it("asks before replacing, and sends with overwrite on Replace", async () => {
		const user = userEvent.setup();
		renderBrowser();
		await row("notes.txt");
		pick([new File(["x"], "notes.txt")]);
		expect(await screen.findByText("Already exists")).toBeTruthy();
		expect(host.send).not.toHaveBeenCalled();
		await user.click(screen.getByRole("button", { name: "Replace" }));
		await waitFor(() => expect(host.send).toHaveBeenCalled());
		expect(host.send.mock.calls[0]?.[0]).toMatchObject({
			name: "notes.txt",
			overwrite: true,
		});
	});

	it("Skip drops the file", async () => {
		const user = userEvent.setup();
		renderBrowser();
		await row("notes.txt");
		pick([new File(["x"], "notes.txt")]);
		await user.click(await screen.findByRole("button", { name: "Skip" }));
		expect(await screen.findByText("Cancelled")).toBeTruthy();
		expect(host.send).not.toHaveBeenCalled();
	});

	it("a name taken in between (409) asks too", async () => {
		renderBrowser();
		await row("notes.txt");
		host.send.mockRejectedValueOnce(
			new UploadError("Already exists", 409, "EXISTS"),
		);
		pick([new File(["x"], "race.txt")]);
		expect(await screen.findByText("Already exists")).toBeTruthy();
	});

	it("shows progress, and a failure with Retry", async () => {
		const user = userEvent.setup();
		renderBrowser();
		await row("notes.txt");
		host.send.mockImplementationOnce(
			async ({ onProgress }: { onProgress: (n: number) => void }) => {
				onProgress(2);
				throw new UploadError("No space left on the device", 507, "NO_SPACE");
			},
		);
		pick([new File(["abcd"], "big.dat")]);
		expect(await screen.findByText("No space left on the device")).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Try again" }));
		expect(await screen.findByText("Uploaded")).toBeTruthy();
	});

	it("refuses a file over the limit without sending it", async () => {
		renderBrowser();
		await row("notes.txt");
		pick([new File([new Uint8Array(2000)], "huge.bin")]);
		expect(
			await screen.findByText(/Larger than the upload limit \(1 kB\)/),
		).toBeTruthy();
		expect(host.send).not.toHaveBeenCalled();
	});

	it("takes dropped files and dropped folders", async () => {
		renderBrowser();
		await row("notes.txt");
		const pane = screen.getByRole("region", { name: "Files" });
		const file = new File(["dropped"], "dropped.txt");
		const dataTransfer = {
			types: ["Files"],
			files: [file],
			items: [
				{
					kind: "file",
					webkitGetAsEntry: () => ({
						isDirectory: true,
						isFile: false,
						name: "pics",
						createReader: () => ({
							readEntries: (ok: (e: unknown[]) => void) => ok([]),
						}),
					}),
					getAsFile: () => null,
				},
				{
					kind: "file",
					webkitGetAsEntry: () => ({ isDirectory: false }),
					getAsFile: () => file,
				},
			],
		};
		fireEvent.dragEnter(pane, { dataTransfer });
		expect(screen.getByText(/Drop files or folders to upload to/)).toBeTruthy();
		fireEvent.drop(pane, { dataTransfer });
		await waitFor(() => expect(host.send).toHaveBeenCalledTimes(1));
		expect(host.send.mock.calls[0]?.[0]).toMatchObject({ name: "dropped.txt" });
		const tray = await screen.findByRole("region", { name: "Uploads" });
		expect(await within(tray).findByText("pics")).toBeTruthy();
		expect(screen.queryByText(/Folders cannot be uploaded/)).toBeNull();
	});
});

describe("the editor", () => {
	const open = async (name: string) => {
		const user = userEvent.setup();
		renderBrowser();
		const target = await row(name);
		await user.dblClick(target);
		return user;
	};

	it("opens a text file, marks unsaved changes and saves with the token on Ctrl+S", async () => {
		const user = await open("notes.txt");
		const editor = await screen.findByLabelText("Contents of notes.txt");
		expect((editor as HTMLTextAreaElement).value).toBe("line one\nline two\n");
		expect(screen.queryByRole("img", { name: "Unsaved changes" })).toBeNull();
		await user.type(editor, "more");
		expect(screen.getByRole("img", { name: "Unsaved changes" })).toBeTruthy();
		await user.keyboard("{Control>}s{/Control}");
		await waitFor(() =>
			expect(host.files.save).toHaveBeenCalledWith({
				path: "/home/user/notes.txt",
				content: "line one\nline two\nmore",
				token: "1:18",
				force: false,
			}),
		);
		await waitFor(() =>
			expect(screen.queryByRole("img", { name: "Unsaved changes" })).toBeNull(),
		);
		// the next save starts from the token the host gave back
		await user.type(editor, "!");
		await user.keyboard("{Meta>}s{/Meta}");
		await waitFor(() => expect(host.files.save).toHaveBeenCalledTimes(2));
		expect(host.files.save.mock.calls[1]?.[0]).toMatchObject({ token: "2:9" });
	});

	it("shows Saving… on the button and then the time of the save next to the name", async () => {
		let finish: (value: unknown) => void = () => {};
		host.files.save.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					finish = resolve;
				}),
		);
		const user = await open("notes.txt");
		const editor = await screen.findByLabelText("Contents of notes.txt");
		expect(screen.queryByText(/Saved /)).toBeNull();
		await user.type(editor, "more");
		await user.click(screen.getByRole("button", { name: "Save" }));
		expect(await screen.findByRole("button", { name: "Saving…" })).toBeTruthy();
		act(() => finish({ status: "saved", token: "2:9", size: 9, atomic: true }));
		expect(await screen.findByText(/· Saved \d/)).toBeTruthy();
		expect(screen.getByRole("button", { name: "Save" })).toBeTruthy();
	});

	it("keeps the folder's toolbar away while a file is open (New, Select, Upload)", async () => {
		const user = await open("notes.txt");
		await screen.findByLabelText("Contents of notes.txt");
		expect(screen.queryByRole("button", { name: "New" })).toBeNull();
		expect(screen.queryByRole("button", { name: "Upload" })).toBeNull();
		expect(screen.queryByRole("button", { name: "Select" })).toBeNull();
		// the way back to the folder is still there, with its toolbar
		await user.click(screen.getByRole("button", { name: "Close the editor" }));
		expect(await screen.findByRole("button", { name: "New" })).toBeTruthy();
	});

	it("keeps CRLF line endings", async () => {
		nodes.set("/home/user/win.txt", {
			type: "file",
			content: "a\r\nb\r\n",
			token: "1:6",
		});
		const user = await open("win.txt");
		const editor = await screen.findByLabelText("Contents of win.txt");
		expect((editor as HTMLTextAreaElement).value).toBe("a\nb\n");
		expect(screen.getByText(/CRLF/)).toBeTruthy();
		await user.type(editor, "c");
		await user.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() =>
			expect(host.files.save.mock.calls[0]?.[0].content).toBe("a\r\nb\r\nc"),
		);
	});

	it("a conflict offers Overwrite and Reload; Overwrite saves with force", async () => {
		host.files.save.mockResolvedValueOnce({
			status: "conflict",
			reason: "modified",
			token: "9:9",
		});
		const user = await open("notes.txt");
		const editor = await screen.findByLabelText("Contents of notes.txt");
		await user.type(editor, "x");
		await user.click(screen.getByRole("button", { name: "Save" }));
		expect(
			await screen.findByText("This file changed on the host"),
		).toBeTruthy();
		expect(screen.getByRole("img", { name: "Unsaved changes" })).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Overwrite" }));
		await waitFor(() => expect(host.files.save).toHaveBeenCalledTimes(2));
		expect(host.files.save.mock.calls[1]?.[0]).toMatchObject({ force: true });
		await waitFor(() =>
			expect(screen.queryByText("This file changed on the host")).toBeNull(),
		);
	});

	it("Reload brings the host's version back and drops the edit", async () => {
		host.files.save.mockResolvedValueOnce({
			status: "conflict",
			reason: "modified",
			token: "9:9",
		});
		const user = await open("notes.txt");
		const editor = (await screen.findByLabelText(
			"Contents of notes.txt",
		)) as HTMLTextAreaElement;
		await user.type(editor, "x");
		await user.click(screen.getByRole("button", { name: "Save" }));
		await screen.findByText("This file changed on the host");
		const node = nodes.get("/home/user/notes.txt") as {
			content: string;
			token: string;
		};
		node.content = "changed elsewhere";
		node.token = "7:17";
		await user.click(screen.getByRole("button", { name: "Reload" }));
		await waitFor(() => expect(editor.value).toBe("changed elsewhere"));
		expect(screen.queryByRole("img", { name: "Unsaved changes" })).toBeNull();
	});

	it("a deleted file offers Save anyway", async () => {
		host.files.save.mockResolvedValueOnce({
			status: "conflict",
			reason: "deleted",
			token: null,
		});
		const user = await open("notes.txt");
		await user.type(await screen.findByLabelText("Contents of notes.txt"), "x");
		await user.click(screen.getByRole("button", { name: "Save" }));
		expect(
			await screen.findByText("This file was deleted on the host"),
		).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Save anyway" }));
		await waitFor(() =>
			expect(host.files.save.mock.calls[1]?.[0]).toMatchObject({ force: true }),
		);
	});

	it("a save the host refuses shows its message and keeps the text", async () => {
		host.files.save.mockRejectedValueOnce(
			trpcError("Permission denied for user", "FORBIDDEN"),
		);
		const user = await open("notes.txt");
		await user.type(await screen.findByLabelText("Contents of notes.txt"), "x");
		await user.click(screen.getByRole("button", { name: "Save" }));
		expect(await screen.findByText("Permission denied for user")).toBeTruthy();
		expect(screen.getByRole("img", { name: "Unsaved changes" })).toBeTruthy();
	});

	it("asks before closing with unsaved changes", async () => {
		const user = await open("notes.txt");
		await user.type(await screen.findByLabelText("Contents of notes.txt"), "x");
		await user.click(screen.getByRole("button", { name: "Close the editor" }));
		const dialog = await screen.findByRole("dialog", {
			name: "Discard unsaved changes?",
		});
		await user.click(
			within(dialog).getByRole("button", { name: "Keep editing" }),
		);
		expect(screen.getByLabelText("Contents of notes.txt")).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Close the editor" }));
		await user.click(
			await screen.findByRole("button", { name: "Discard changes" }),
		);
		await row("notes.txt");
		expect(screen.queryByLabelText("Contents of notes.txt")).toBeNull();
	});

	it("closes at once when nothing changed", async () => {
		const user = await open("notes.txt");
		await screen.findByLabelText("Contents of notes.txt");
		await user.click(screen.getByRole("button", { name: "Close the editor" }));
		await row("notes.txt");
	});

	it("asks before leaving the file for another folder, and tells the host about unsaved text", async () => {
		const onDirtyChange = vi.fn();
		const user = userEvent.setup();
		renderBrowser({ onDirtyChange });
		await user.dblClick(await row("notes.txt"));
		await user.type(await screen.findByLabelText("Contents of notes.txt"), "x");
		await waitFor(() => expect(onDirtyChange).toHaveBeenLastCalledWith(true));
		await user.click(screen.getByRole("button", { name: "Parent folder" }));
		const dialog = await screen.findByRole("dialog", {
			name: "Discard unsaved changes?",
		});
		await user.click(
			within(dialog).getByRole("button", { name: "Discard changes" }),
		);
		await row("user");
		expect(onDirtyChange).toHaveBeenLastCalledWith(false);
	});

	it("tells a host that keeps the open file in its address when the editor opens and closes", async () => {
		const onFileChange = vi.fn();
		const user = userEvent.setup();
		renderBrowser({ onFileChange });
		await waitFor(() => expect(onFileChange).toHaveBeenLastCalledWith(null));
		await user.dblClick(await row("notes.txt"));
		await screen.findByLabelText("Contents of notes.txt");
		expect(onFileChange).toHaveBeenLastCalledWith("/home/user/notes.txt");
		await user.click(screen.getByRole("button", { name: "Close the editor" }));
		await row("notes.txt");
		expect(onFileChange).toHaveBeenLastCalledWith(null);
	});

	it("opens the file the host gives first, and follows the host when it sets another or none", async () => {
		const onFileChange = vi.fn();
		const view = renderBrowser({
			initialPath: "/home/user",
			file: "/home/user/notes.txt",
			onFileChange,
		});
		expect(await screen.findByLabelText("Contents of notes.txt")).toBeTruthy();
		const rerender = (file: string | undefined) =>
			view.rerender(
				<QueryClientProvider client={new QueryClient()}>
					<ToastProvider>
						<ConfirmProvider>
							<FilesBrowser
								initialPath="/home/user"
								file={file}
								onFileChange={onFileChange}
							/>
						</ConfirmProvider>
					</ToastProvider>
				</QueryClientProvider>,
			);
		rerender(undefined);
		await row("notes.txt");
		expect(screen.queryByLabelText("Contents of notes.txt")).toBeNull();
		rerender("/home/user/.profile");
		expect(await screen.findByLabelText("Contents of .profile")).toBeTruthy();
	});

	it("does not take the editor away from a host that does not listen to it", async () => {
		const user = userEvent.setup();
		renderBrowser({ file: undefined });
		await user.dblClick(await row("notes.txt"));
		expect(await screen.findByLabelText("Contents of notes.txt")).toBeTruthy();
	});

	it("when the host moves the address off a file with unsaved text, asks first; keeping the file tells the host again", async () => {
		const onFileChange = vi.fn();
		const props = {
			initialPath: "/home/user",
			onFileChange,
		};
		const view = renderBrowser({ ...props, file: "/home/user/notes.txt" });
		const user = userEvent.setup();
		await user.type(await screen.findByLabelText("Contents of notes.txt"), "x");
		onFileChange.mockClear();
		view.rerender(
			<QueryClientProvider client={new QueryClient()}>
				<ToastProvider>
					<ConfirmProvider>
						<FilesBrowser {...props} file={undefined} />
					</ConfirmProvider>
				</ToastProvider>
			</QueryClientProvider>,
		);
		const dialog = await screen.findByRole("dialog", {
			name: "Discard unsaved changes?",
		});
		await user.click(
			within(dialog).getByRole("button", { name: "Keep editing" }),
		);
		expect(screen.getByLabelText("Contents of notes.txt")).toBeTruthy();
		expect(onFileChange).toHaveBeenLastCalledWith("/home/user/notes.txt");
	});

	it("draws the places and the folder tree into the sidebar slot of its host, not inside itself", async () => {
		const slot = document.createElement("aside");
		document.body.append(slot);
		const user = userEvent.setup();
		renderBrowser({ sidebarSlot: slot });
		await row("notes.txt");
		expect(screen.queryByRole("combobox", { name: "Place" })).toBeNull();
		expect(
			within(slot).getByRole("navigation", { name: "Folder tree" }),
		).toBeTruthy();
		const places = within(slot).getByRole("navigation", { name: "Places" });
		expect(
			within(places)
				.getByRole("button", { name: "Home" })
				.getAttribute("aria-current"),
		).toBe("true");
		expect(
			(
				within(places).getByRole("button", {
					name: "Images",
				}) as HTMLButtonElement
			).disabled,
		).toBe(true);
		await user.click(within(places).getByRole("button", { name: "Host (/)" }));
		await row("home");
		slot.remove();
	});

	it("draws neither while the host's sidebar slot is not there yet", async () => {
		renderBrowser({ sidebarSlot: null });
		await row("notes.txt");
		expect(screen.queryByRole("combobox", { name: "Place" })).toBeNull();
		expect(
			screen.queryByRole("navigation", { name: "Folder tree" }),
		).toBeNull();
	});

	it("opens no editor for a binary file and offers the download", async () => {
		await open("photo.bin");
		expect(await screen.findByText("Not editable here")).toBeTruthy();
		expect(screen.getByText(/looks like a binary file/)).toBeTruthy();
		expect(
			screen.getAllByRole("button", { name: /Download/ }).length,
		).toBeGreaterThan(0);
		expect(screen.queryByLabelText("Contents of photo.bin")).toBeNull();
	});

	it("says why a file is too large or not UTF-8", async () => {
		host.files.read.mockResolvedValueOnce({
			kind: "toolarge",
			size: 3 * 1024 * 1024,
		});
		await open("notes.txt");
		expect(
			await screen.findByText(
				/This file is 3\.1 MB\. The editor opens files up to 2\.1 MB/,
			),
		).toBeTruthy();
	});

	it("shows why a file cannot be opened and lets the person try again", async () => {
		host.files.read.mockRejectedValueOnce(
			trpcError("Permission denied for user", "FORBIDDEN"),
		);
		const user = await open("notes.txt");
		expect(await screen.findByText("Cannot open this file")).toBeTruthy();
		expect(
			screen.getAllByText("Permission denied for user").length,
		).toBeGreaterThan(0);
		await user.click(screen.getByRole("button", { name: "Try again" }));
		expect(await screen.findByLabelText("Contents of notes.txt")).toBeTruthy();
	});
});
