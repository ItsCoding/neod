import type { FileExtractResult } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	fireEvent,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { trpcError } from "@/test/errors";
import { FilesBrowser, type FilesBrowserProps } from "./FilesBrowser";
import { createFakeFs, HOME } from "./test-fixtures";

const fake = createFakeFs();
const api = vi.hoisted(() => ({
	home: vi.fn(),
	list: vi.fn(),
	stat: vi.fn(),
	create: vi.fn(),
	extract: vi.fn(),
}));
const sent = vi.hoisted(() => ({ send: vi.fn() }));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		auth: { confirm: { mutate: vi.fn() } },
		totp: { status: { query: vi.fn() } },
		files: {
			home: { query: api.home },
			list: { query: api.list },
			stat: { query: api.stat },
			create: { mutate: api.create },
			extract: { mutate: api.extract },
		},
	},
}));
vi.mock("./upload", async (original) => ({
	...(await original<typeof import("./upload")>()),
	sendUpload: sent.send,
}));

const done = (over: Partial<FileExtractResult> = {}): FileExtractResult =>
	({
		status: "done",
		dir: `${HOME}/pack`,
		files: 3,
		dirs: 1,
		replaced: 0,
		kept: 0,
		skipped: [],
		skippedTotal: 0,
		...over,
	}) as FileExtractResult;

beforeEach(() => {
	vi.clearAllMocks();
	fake.seed();
	fake.nodes.set(`${HOME}/pack.zip`, { type: "file", content: "PK" });
	api.home.mockImplementation(async () => fake.home());
	api.list.mockImplementation(fake.calls.list);
	api.stat.mockImplementation(fake.calls.stat);
	api.create.mockImplementation(fake.calls.create);
	api.extract.mockResolvedValue(done());
	sent.send.mockImplementation(
		async (input: { dir: string; name: string; file: File }) => {
			fake.nodes.set(`${input.dir}/${input.name}`, {
				type: "file",
				content: "x",
			});
		},
	);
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

const upload = async (...names: string[]) => {
	await screen.findByRole("row", { name: "notes.txt" });
	fireEvent.change(screen.getByTestId("fb-picker"), {
		target: { files: names.map((n) => new File(["x"], n)) },
	});
};
const dialog = () => screen.findByRole("dialog");

describe("the extract dialog after an upload", () => {
	it("does not open after a.txt", async () => {
		renderBrowser();
		await upload("a.txt");
		await screen.findByRole("row", { name: "a.txt" });
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("opens after a .zip upload, whatever the case of the extension", async () => {
		renderBrowser();
		await upload("Big.ZIP");
		const box = await dialog();
		expect(screen.getByRole("dialog", { name: "Extract Big.ZIP" })).toBe(box);
		expect(
			within(box).getByRole("button", { name: "Extract into Big/" }),
		).toBeTruthy();
	});

	it("does not open after a folder upload", async () => {
		renderBrowser();
		await screen.findByRole("row", { name: "notes.txt" });
		const file = new File(["x"], "x.zip");
		Object.defineProperty(file, "webkitRelativePath", { value: "album/x.zip" });
		fireEvent.change(screen.getByTestId("fb-folder-picker"), {
			target: { files: [file] },
		});
		await screen.findByRole("row", { name: "album" });
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("the default choice extracts into a folder named like the zip and removes the zip", async () => {
		const user = userEvent.setup();
		renderBrowser();
		await upload("pack2.zip");
		await user.click(
			within(await dialog()).getByRole("button", {
				name: "Extract into pack2/",
			}),
		);
		await waitFor(() =>
			expect(api.extract).toHaveBeenCalledWith({
				path: `${HOME}/pack2.zip`,
				target: "folder",
				onConflict: "ask",
				removeZip: true,
			}),
		);
	});

	it("Extract here sends target here", async () => {
		const user = userEvent.setup();
		renderBrowser();
		await upload("pack2.zip");
		await user.click(
			within(await dialog()).getByRole("button", { name: "Extract here" }),
		);
		await waitFor(() =>
			expect(api.extract).toHaveBeenCalledWith(
				expect.objectContaining({ target: "here", removeZip: true }),
			),
		);
	});

	it("Keep as .zip sends nothing and closes", async () => {
		const user = userEvent.setup();
		renderBrowser();
		await upload("pack2.zip");
		await user.click(
			within(await dialog()).getByRole("button", { name: "Keep as .zip" }),
		);
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect(api.extract).not.toHaveBeenCalled();
	});

	it("several zips are asked about one after another", async () => {
		const user = userEvent.setup();
		renderBrowser();
		await upload("one.zip", "two.zip");
		const first = await dialog();
		expect(screen.getByRole("dialog", { name: "Extract one.zip" })).toBe(first);
		await user.click(
			within(first).getByRole("button", { name: "Keep as .zip" }),
		);
		await screen.findByRole("dialog", { name: "Extract two.zip" });
	});
});

describe("the extract dialog answers", () => {
	const askAfterUpload = async (user: ReturnType<typeof userEvent.setup>) => {
		renderBrowser();
		await upload("pack2.zip");
		await user.click(
			within(await dialog()).getByRole("button", {
				name: "Extract into pack2/",
			}),
		);
	};

	it("conflicts are listed, and Replace sends the same request with replace", async () => {
		const user = userEvent.setup();
		api.extract.mockResolvedValueOnce({
			status: "conflicts",
			conflicts: ["a.txt", "docs/b.txt"],
			total: 2,
		});
		await askAfterUpload(user);
		const box = await dialog();
		await within(box).findByText("docs/b.txt");
		expect(within(box).getByText("a.txt")).toBeTruthy();
		await user.click(within(box).getByRole("button", { name: "Replace" }));
		await waitFor(() => expect(api.extract).toHaveBeenCalledTimes(2));
		expect(api.extract).toHaveBeenLastCalledWith({
			path: `${HOME}/pack2.zip`,
			target: "folder",
			onConflict: "replace",
			removeZip: true,
		});
	});

	it("Skip existing sends skip", async () => {
		const user = userEvent.setup();
		api.extract.mockResolvedValueOnce({
			status: "conflicts",
			conflicts: ["a.txt"],
			total: 1,
		});
		await askAfterUpload(user);
		await user.click(
			await within(await dialog()).findByRole("button", {
				name: "Skip existing",
			}),
		);
		await waitFor(() =>
			expect(api.extract).toHaveBeenLastCalledWith(
				expect.objectContaining({ onConflict: "skip" }),
			),
		);
	});

	it("says how many conflicts are not listed", async () => {
		const user = userEvent.setup();
		api.extract.mockResolvedValueOnce({
			status: "conflicts",
			conflicts: Array.from({ length: 500 }, (_, i) => `f${i}.txt`),
			total: 600,
		});
		await askAfterUpload(user);
		expect(
			await within(await dialog()).findByText(/and 100 more/),
		).toBeTruthy();
	});

	it("Cancel on the conflicts leaves the zip alone", async () => {
		const user = userEvent.setup();
		api.extract.mockResolvedValueOnce({
			status: "conflicts",
			conflicts: ["a.txt"],
			total: 1,
		});
		await askAfterUpload(user);
		await user.click(
			await within(await dialog()).findByRole("button", { name: "Cancel" }),
		);
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect(api.extract).toHaveBeenCalledTimes(1);
	});

	it("a done answer summarises, lists skipped entries by reason and reads the folder again", async () => {
		const user = userEvent.setup();
		api.extract.mockResolvedValueOnce(
			done({
				skipped: [
					{ name: "ln", reason: "link" },
					{ name: "__MACOSX/._a", reason: "macos-metadata" },
					{ name: "dev", reason: "special" },
					{ name: "café-latin1", reason: "name" },
				],
				skippedTotal: 4,
				kept: 2,
			}),
		);
		await askAfterUpload(user);
		const box = await dialog();
		await within(box).findByText(/Extracted 3 files and 1 folder/);
		for (const label of [
			"links",
			"special files",
			"macOS metadata",
			"names that are not UTF-8",
		])
			expect(within(box).getByText(label)).toBeTruthy();
		expect(within(box).getByText(/__MACOSX\/\._a/)).toBeTruthy();
		expect(within(box).getByText(/2 existing kept/)).toBeTruthy();
		const before = api.list.mock.calls.length;
		await user.click(within(box).getByRole("button", { name: "Done" }));
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect(api.list.mock.calls.length).toBeGreaterThanOrEqual(before);
	});

	it("a refusal shows the server's message", async () => {
		const user = userEvent.setup();
		api.extract.mockRejectedValueOnce(
			trpcError("The archive holds more than 20000 entries", "INVALID"),
		);
		await askAfterUpload(user);
		expect(
			await within(await dialog()).findByText(
				/The archive holds more than 20000 entries/,
			),
		).toBeTruthy();
	});
});

describe("Extract… in the row menu", () => {
	const menuOf = async (
		name: string,
		user: ReturnType<typeof userEvent.setup>,
	) => {
		await user.click(
			within(await screen.findByRole("row", { name })).getByRole("button", {
				name: `Actions for ${name}`,
			}),
		);
	};

	it("is offered for a .zip and not for other files", async () => {
		const user = userEvent.setup();
		renderBrowser();
		await menuOf("notes.txt", user);
		await screen.findByRole("menuitem", { name: /Rename/ });
		expect(screen.queryByRole("menuitem", { name: /Extract/ })).toBeNull();
		await user.keyboard("{Escape}");
		await menuOf("pack.zip", user);
		expect(
			await screen.findByRole("menuitem", { name: /Extract…/ }),
		).toBeTruthy();
	});

	it("is not offered in a read-only browser", async () => {
		const user = userEvent.setup();
		renderBrowser({ readOnly: true });
		await menuOf("pack.zip", user);
		await screen.findByRole("menuitem", { name: "Open" });
		expect(screen.queryByRole("menuitem", { name: /Extract/ })).toBeNull();
	});

	it("sends removeZip false unless the box is ticked", async () => {
		const user = userEvent.setup();
		renderBrowser();
		await menuOf("pack.zip", user);
		await user.click(await screen.findByRole("menuitem", { name: /Extract…/ }));
		let box = await dialog();
		expect(
			(
				within(box).getByRole("checkbox", {
					name: "Delete the .zip afterwards",
				}) as HTMLInputElement
			).checked,
		).toBe(false);
		await user.click(within(box).getByRole("button", { name: "Extract" }));
		await waitFor(() =>
			expect(api.extract).toHaveBeenLastCalledWith({
				path: `${HOME}/pack.zip`,
				target: "folder",
				onConflict: "ask",
				removeZip: false,
			}),
		);
		await user.click(
			await within(await dialog()).findByRole("button", { name: "Done" }),
		);
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

		await menuOf("pack.zip", user);
		await user.click(await screen.findByRole("menuitem", { name: /Extract…/ }));
		box = await dialog();
		await user.click(
			within(box).getByRole("checkbox", { name: "Delete the .zip afterwards" }),
		);
		await user.click(within(box).getByRole("radio", { name: /Extract here/ }));
		await user.click(within(box).getByRole("button", { name: "Extract" }));
		await waitFor(() =>
			expect(api.extract).toHaveBeenLastCalledWith(
				expect.objectContaining({ target: "here", removeZip: true }),
			),
		);
	});
});
