import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { trpcError } from "@/test/errors";
import { FilesBrowser, type FilesBrowserProps } from "./FilesBrowser";
import { createFakeFs } from "./test-fixtures";

const fake = createFakeFs();
const api = vi.hoisted(() => ({
	home: vi.fn(),
	list: vi.fn(),
	stat: vi.fn(),
	read: vi.fn(),
	save: vi.fn(),
	create: vi.fn(),
	remove: vi.fn(),
	rename: vi.fn(),
	copy: vi.fn(),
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
			save: { mutate: api.save },
			create: { mutate: api.create },
			remove: { mutate: api.remove },
			rename: { mutate: api.rename },
			copy: { mutate: api.copy },
		},
	},
}));

const ROOT = "/srv/stacks/web";

beforeEach(() => {
	vi.clearAllMocks();
	fake.seed();
	for (const dir of [
		"/srv",
		"/srv/stacks",
		ROOT,
		`${ROOT}/app`,
		`${ROOT}/app/deep`,
		`${ROOT}/data`,
	])
		fake.nodes.set(dir, { type: "dir" });
	fake.nodes.set(`${ROOT}/compose.yaml`, {
		type: "file",
		content: "services: {}\n",
	});
	fake.nodes.set(`${ROOT}/Dockerfile`, { type: "file", content: "FROM x\n" });
	fake.nodes.set(`${ROOT}/app/main.txt`, { type: "file", content: "main" });
	fake.nodes.set(`${ROOT}/data/db.bin`, { type: "file", content: "x" });
	api.home.mockImplementation(async () => fake.home());
	api.list.mockImplementation(fake.calls.list);
	api.stat.mockImplementation(fake.calls.stat);
	api.create.mockImplementation(fake.calls.create);
	api.remove.mockImplementation(fake.calls.remove);
	api.rename.mockImplementation(fake.calls.rename);
	api.copy.mockImplementation(fake.calls.copy);
	api.save.mockResolvedValue({
		status: "saved",
		token: "2:9",
		size: 1,
		mtime: 2,
		atomic: true,
	});
	api.read.mockImplementation(async ({ path }: { path: string }) => {
		const node = fake.nodes.get(path);
		if (node?.type !== "file") throw trpcError("Not found", "NOT_FOUND");
		return {
			kind: "text",
			content: node.content,
			token: "1:1",
			size: node.content.length,
			mtime: 1,
			mode: 0o644,
		};
	});
});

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
const crumbNames = () =>
	within(screen.getByRole("navigation", { name: "Path" }))
		.getAllByRole("button")
		.map((b) => b.textContent);

describe("FilesBrowser with a root", () => {
	it("starts in the root: the breadcrumb starts at the root's name and has no parent crumb", async () => {
		renderBrowser({ root: ROOT });
		await row("compose.yaml");
		expect(crumbNames()).toEqual(["web"]);
		expect(
			(
				screen.getByRole("button", {
					name: "Parent folder",
				}) as HTMLButtonElement
			).disabled,
		).toBe(true);
	});

	it("uses rootLabel for the first crumb and the tree", async () => {
		renderBrowser({ root: ROOT, rootLabel: "my-stack" });
		await row("compose.yaml");
		expect(crumbNames()).toEqual(["my-stack"]);
		expect(within(screen.getByRole("tree")).getByText("my-stack")).toBeTruthy();
	});

	it("an initialPath outside the root shows the root", async () => {
		renderBrowser({ root: ROOT, initialPath: "/home/user/docs" });
		await row("compose.yaml");
		expect(api.list).toHaveBeenCalledWith({ path: ROOT });
		expect(api.list).not.toHaveBeenCalledWith({ path: "/home/user/docs" });
	});

	it("an initialPath below the root is kept", async () => {
		renderBrowser({ root: ROOT, initialPath: `${ROOT}/app` });
		await row("main.txt");
		expect(crumbNames()).toEqual(["web", "app"]);
	});

	it("the Parent folder button goes up to the root and no further", async () => {
		const user = userEvent.setup();
		renderBrowser({ root: ROOT, initialPath: `${ROOT}/app/deep` });
		await screen.findByText("This folder is empty");
		await user.click(screen.getByRole("button", { name: "Parent folder" }));
		await row("main.txt");
		await user.click(screen.getByRole("button", { name: "Parent folder" }));
		await row("compose.yaml");
		expect(
			(
				screen.getByRole("button", {
					name: "Parent folder",
				}) as HTMLButtonElement
			).disabled,
		).toBe(true);
	});

	it("a typed path outside the root goes to the root", async () => {
		const user = userEvent.setup();
		renderBrowser({ root: ROOT, initialPath: `${ROOT}/app` });
		await row("main.txt");
		await user.click(screen.getByRole("button", { name: "Go to folder…" }));
		const field = screen.getByLabelText("Go to folder");
		await user.clear(field);
		await user.type(field, "/home/user{Enter}");
		await row("compose.yaml");
		expect(api.list).not.toHaveBeenCalledWith({ path: "/home/user" });
	});

	it("the tree shows only the root's subtree: no Home, no place switcher, no host root", async () => {
		renderBrowser({ root: ROOT });
		await row("compose.yaml");
		expect(screen.queryByRole("button", { name: "Home" })).toBeNull();
		expect(screen.queryByRole("combobox", { name: "Place" })).toBeNull();
		const tree = screen.getByRole("tree");
		const top = within(tree)
			.getAllByRole("treeitem")
			.filter((item) => item.getAttribute("aria-level") === "1");
		expect(top).toHaveLength(1);
		expect(top[0]?.getAttribute("data-path")).toBe(ROOT);
		expect(api.list).not.toHaveBeenCalledWith({ path: "/" });
	});

	it("the move dialog cannot pick a folder above the root", async () => {
		const user = userEvent.setup();
		renderBrowser({ root: ROOT });
		await menuOf("Dockerfile", user);
		await user.click(await screen.findByRole("menuitem", { name: "Move to…" }));
		const dialog = await screen.findByRole("dialog");
		await within(dialog).findByText("app");
		expect(
			(
				within(dialog).getByRole("button", {
					name: "Parent folder",
				}) as HTMLButtonElement
			).disabled,
		).toBe(true);
		expect(
			within(dialog).queryByRole("combobox", { name: "Place" }),
		).toBeNull();
		expect(
			within(dialog).queryByRole("button", { name: "Home folder" }),
		).toBeNull();
		const crumbs = within(
			within(dialog).getByRole("navigation", { name: "Destination path" }),
		).getAllByRole("button");
		expect(crumbs.map((b) => b.textContent)).toEqual(["web"]);
		// Down into a folder, then back up: the parent button stops at the root.
		await user.click(within(dialog).getByRole("button", { name: "app" }));
		await within(dialog).findByText("deep");
		await user.click(
			within(dialog).getByRole("button", { name: "Parent folder" }),
		);
		await within(dialog).findByText("data");
		expect(
			(
				within(dialog).getByRole("button", {
					name: "Parent folder",
				}) as HTMLButtonElement
			).disabled,
		).toBe(true);
	});

	it("shows the banner above the list", async () => {
		renderBrowser({ root: ROOT, banner: <p>3 files changed since r2</p> });
		await row("compose.yaml");
		expect(screen.getByText("3 files changed since r2")).toBeTruthy();
	});

	it("decorate puts a badge in the row", async () => {
		renderBrowser({
			root: ROOT,
			decorate: (path) =>
				path === `${ROOT}/data` ? { badge: "live data, not versioned" } : null,
		});
		const data = await row("data");
		expect(within(data).getByText("live data, not versioned")).toBeTruthy();
		expect(
			within(await row("app")).queryByText("live data, not versioned"),
		).toBeNull();
	});

	it("a file that decorate marks read-only opens with its note and without Save, and cannot be renamed or deleted", async () => {
		const user = userEvent.setup();
		renderBrowser({
			root: ROOT,
			decorate: (path) =>
				path === `${ROOT}/compose.yaml`
					? { readOnly: true, note: <span>Edit it in the Compose tab</span> }
					: null,
		});
		await menuOf("compose.yaml", user);
		for (const name of [/Rename/, /Move to/, /Delete/])
			expect(
				(await screen.findByRole("menuitem", { name })).getAttribute(
					"aria-disabled",
				),
			).toBe("true");
		await user.keyboard("{Escape}");
		await user.dblClick(await row("compose.yaml"));
		await screen.findByText("Edit it in the Compose tab");
		expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
		// Another file in the same folder still has Save.
		await user.click(screen.getByRole("button", { name: "Close the editor" }));
		await user.dblClick(await row("Dockerfile"));
		await screen.findByRole("button", { name: "Save" });
	});

	it("a file that decorate marks read-only does not start a drag (no pane can take it away), another one does", async () => {
		renderBrowser({
			root: ROOT,
			decorate: (path) =>
				path === `${ROOT}/compose.yaml` ? { readOnly: true } : null,
		});
		const types: string[] = [];
		const dataTransfer = {
			types,
			effectAllowed: "",
			setData: (type: string) => void types.push(type),
		};
		const pinned = fireEvent.dragStart(await row("compose.yaml"), {
			dataTransfer,
		});
		// a cancelled drag start (preventDefault) returns false
		expect(pinned).toBe(false);
		expect(types).toEqual([]);
		expect(
			await screen.findByText("compose.yaml cannot be changed here."),
		).toBeTruthy();
		expect(fireEvent.dragStart(await row("Dockerfile"), { dataTransfer })).toBe(
			true,
		);
		expect(types).toEqual(["application/x-neo-files-move"]);
	});
});

describe("FilesBrowser read-only", () => {
	it("hides upload and new, and shows the note", async () => {
		renderBrowser({
			root: ROOT,
			readOnly: true,
			readOnlyNote: "Files come from the repository.",
		});
		await row("compose.yaml");
		expect(screen.queryByRole("button", { name: "Upload" })).toBeNull();
		expect(screen.queryByRole("button", { name: "Upload folder" })).toBeNull();
		expect(screen.queryByRole("button", { name: "New" })).toBeNull();
		expect(screen.getByText("Files come from the repository.")).toBeTruthy();
	});

	it("the row menu of a file has only Open, Download and Info; of a folder Open, Download as zip and Info", async () => {
		const user = userEvent.setup();
		renderBrowser({ root: ROOT, readOnly: true });
		await menuOf("Dockerfile", user);
		expect(
			(await screen.findAllByRole("menuitem")).map((i) => i.textContent),
		).toEqual(["Open", "Download", "Info"]);
		await user.keyboard("{Escape}");
		await menuOf("app", user);
		expect(
			(await screen.findAllByRole("menuitem")).map((i) => i.textContent),
		).toEqual(["Open", "Download as zip", "Info"]);
	});

	it("a file opens read-only: no Save button, and the text cannot be changed", async () => {
		const user = userEvent.setup();
		renderBrowser({ root: ROOT, readOnly: true });
		await user.dblClick(await row("Dockerfile"));
		await screen.findByLabelText("Contents of Dockerfile");
		expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
		expect(
			screen.getByRole("button", { name: "Download this file" }),
		).toBeTruthy();
	});

	it("the bulk bar offers only the download", async () => {
		const user = userEvent.setup();
		renderBrowser({ root: ROOT, readOnly: true });
		await user.click(
			await screen.findByRole("checkbox", { name: "Select Dockerfile" }),
		);
		const bar = await screen.findByRole("toolbar", { name: "Selected items" });
		expect(within(bar).getByRole("button", { name: "Download" })).toBeTruthy();
		expect(within(bar).queryByRole("button", { name: "Delete" })).toBeNull();
		expect(within(bar).queryByRole("button", { name: "Move to…" })).toBeNull();
		expect(within(bar).queryByRole("button", { name: "Copy to…" })).toBeNull();
	});

	it("the Delete key and F2 change nothing", async () => {
		const user = userEvent.setup();
		renderBrowser({ root: ROOT, readOnly: true });
		(await row("Dockerfile")).focus();
		await user.keyboard("{F2}");
		await user.keyboard("{Delete}");
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(api.remove).not.toHaveBeenCalled();
		expect(api.rename).not.toHaveBeenCalled();
	});
});
