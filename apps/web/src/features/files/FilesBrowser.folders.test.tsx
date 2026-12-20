import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	fireEvent,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { FilesBrowser } from "./FilesBrowser";
import { FilesTargetProvider } from "./target";
import { createFakeFs, HOME } from "./test-fixtures";

const fake = createFakeFs();
const api = vi.hoisted(() => ({
	home: vi.fn(),
	list: vi.fn(),
	stat: vi.fn(),
	create: vi.fn(),
	remove: vi.fn(),
	rename: vi.fn(),
}));
const sent = vi.hoisted(() => ({
	send: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		auth: { confirm: { mutate: vi.fn() } },
		totp: { status: { query: vi.fn() } },
		files: {
			home: { query: api.home },
			list: { query: api.list },
			stat: { query: api.stat },
			create: { mutate: api.create },
			remove: { mutate: api.remove },
			rename: { mutate: api.rename },
		},
	},
}));
vi.mock("./upload", async (original) => ({
	...(await original<typeof import("./upload")>()),
	sendUpload: sent.send,
}));

beforeEach(() => {
	vi.clearAllMocks();
	fake.seed();
	api.home.mockImplementation(async () => fake.home());
	api.list.mockImplementation(fake.calls.list);
	api.stat.mockImplementation(fake.calls.stat);
	api.create.mockImplementation(fake.calls.create);
	api.remove.mockImplementation(fake.calls.remove);
	api.rename.mockImplementation(fake.calls.rename);
	// An upload puts the file into the fake file system.
	sent.send.mockImplementation(
		async (input: {
			dir: string;
			name: string;
			overwrite: boolean;
			file: File;
		}) => {
			const path = `${input.dir === "/" ? "" : input.dir}/${input.name}`;
			if (fake.nodes.has(path) && !input.overwrite)
				throw new Error("Already exists");
			fake.nodes.set(path, { type: "file", content: "x" });
		},
	);
});
afterEach(() => vi.restoreAllMocks());

function renderBrowser(onUploadingChange?: (busy: boolean) => void) {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	return render(
		<QueryClientProvider client={queryClient}>
			<ToastProvider>
				<ConfirmProvider>
					<FilesTargetProvider target={null}>
						<FilesBrowser onUploadingChange={onUploadingChange} />
					</FilesTargetProvider>
				</ConfirmProvider>
			</ToastProvider>
		</QueryClientProvider>,
	);
}

function picked(path: string, content = "x"): File {
	const file = new File([content], path.split("/").pop() ?? "");
	Object.defineProperty(file, "webkitRelativePath", { value: path });
	return file;
}

const pickFolder = async (files: File[]) => {
	await screen.findByRole("row", { name: "notes.txt" });
	const input = screen.getByTestId("fb-folder-picker") as HTMLInputElement;
	fireEvent.change(input, { target: { files } });
};
const tray = () => screen.findByRole("region", { name: "Uploads" });

describe("uploading a folder with the picker", () => {
	it("has an Upload folder button next to Upload, and its input is a directory picker", async () => {
		renderBrowser();
		await screen.findByRole("row", { name: "notes.txt" });
		expect(screen.getByRole("button", { name: "Upload folder" })).toBeTruthy();
		const input = screen.getByTestId("fb-folder-picker");
		expect(input.hasAttribute("webkitdirectory")).toBe(true);
	});

	it("makes the folders, sends the files, shows it as done, and the new folder appears in the list", async () => {
		renderBrowser();
		await pickFolder([
			picked("album/a.jpg"),
			picked("album/2026/b.jpg"),
			picked("album/empty-ish.txt", ""),
		]);
		const region = await tray();
		await within(region).findByText(/3 files/);
		expect(fake.nodes.has(`${HOME}/album`)).toBe(true);
		expect(fake.nodes.has(`${HOME}/album/2026`)).toBe(true);
		expect(fake.nodes.has(`${HOME}/album/2026/b.jpg`)).toBe(true);
		expect(await screen.findByRole("row", { name: "album" })).toBeTruthy();
	});

	it("asks Replace all or Skip existing once for the whole folder, and Skip leaves the old files alone", async () => {
		const user = userEvent.setup();
		fake.nodes.set(`${HOME}/album`, { type: "dir" });
		fake.nodes.set(`${HOME}/album/a.jpg`, { type: "file", content: "old" });
		fake.nodes.set(`${HOME}/album/b.jpg`, { type: "file", content: "old" });
		renderBrowser();
		await pickFolder([
			picked("album/a.jpg"),
			picked("album/b.jpg"),
			picked("album/c.jpg"),
		]);
		const region = await tray();
		await within(region).findByText(/2 files already exist in album/);
		expect(sent.send).not.toHaveBeenCalled();
		await user.click(
			within(region).getByRole("button", { name: "Skip existing" }),
		);
		await within(region).findByText(/3 files, 2 left alone/);
		expect(sent.send).toHaveBeenCalledTimes(1);
		expect(fake.nodes.get(`${HOME}/album/a.jpg`)).toEqual({
			type: "file",
			content: "old",
		});
		expect(fake.nodes.has(`${HOME}/album/c.jpg`)).toBe(true);
	});

	it("Replace all sends every file with overwrite where the name is taken", async () => {
		const user = userEvent.setup();
		fake.nodes.set(`${HOME}/album`, { type: "dir" });
		fake.nodes.set(`${HOME}/album/a.jpg`, { type: "file", content: "old" });
		renderBrowser();
		await pickFolder([picked("album/a.jpg"), picked("album/b.jpg")]);
		const region = await tray();
		await user.click(
			await within(region).findByRole("button", { name: "Replace all" }),
		);
		await within(region).findByText(/2 files/);
		const calls = sent.send.mock.calls.map(
			(c) => [c[0].name, c[0].overwrite] as const,
		);
		expect(calls.sort()).toEqual([
			["a.jpg", true],
			["b.jpg", false],
		]);
	});

	it("refuses a folder with a hostile name inside, in words, and sends nothing", async () => {
		renderBrowser();
		await pickFolder([picked("bad/fine.txt"), picked("bad/../escape.txt")]);
		const region = await tray();
		await within(region).findByText(/cannot be used/);
		expect(sent.send).not.toHaveBeenCalled();
		expect(api.create).not.toHaveBeenCalled();
	});

	it("when a file fails, stops, and offers to remove what was made; removing takes away only new items", async () => {
		const user = userEvent.setup();
		fake.nodes.set(`${HOME}/album`, { type: "dir" });
		sent.send.mockImplementation(async (input: { name: string }) => {
			if (input.name === "boom.txt") throw new Error("The disk is full");
			fake.nodes.set(`${HOME}/album/${input.name}`, {
				type: "file",
				content: "x",
			});
		});
		renderBrowser();
		await pickFolder([picked("album/ok.txt"), picked("album/boom.txt")]);
		const region = await tray();
		await within(region).findByText("The disk is full");
		await user.click(
			within(region).getByRole("button", { name: "Remove what was uploaded" }),
		);
		await within(region).findByText(/removed again/);
		expect(fake.nodes.has(`${HOME}/album`)).toBe(true);
		expect(fake.nodes.has(`${HOME}/album/ok.txt`)).toBe(false);
	});

	it("cancelling a folder on its way removes what it made", async () => {
		const user = userEvent.setup();
		let release: (() => void) | undefined;
		sent.send.mockImplementation(
			(input: { name: string; signal: AbortSignal }) =>
				new Promise<void>((resolve, reject) => {
					input.signal.addEventListener("abort", () =>
						reject(new Error("Cancelled")),
					);
					release = resolve;
				}),
		);
		renderBrowser();
		await pickFolder([picked("album/a.txt"), picked("album/sub/b.txt")]);
		const region = await tray();
		await waitFor(() => expect(sent.send).toHaveBeenCalled());
		expect(fake.nodes.has(`${HOME}/album/sub`)).toBe(true);
		await user.click(
			within(region).getByRole("button", {
				name: "Cancel upload of the folder album",
			}),
		);
		await within(region).findByText(/Cancelled; 2 items removed again/);
		expect(fake.nodes.has(`${HOME}/album`)).toBe(false);
		release?.();
	});

	it("tells the page that an upload is on its way while a folder goes up", async () => {
		const states: boolean[] = [];
		renderBrowser((busy) => states.push(busy));
		await pickFolder([picked("album/a.txt")]);
		const region = await tray();
		await within(region).findByText(/1 file\b/);
		expect(states).toContain(true);
		expect(states[states.length - 1]).toBe(false);
	});

	it("has no accessibility violations with a finished folder in the tray", async () => {
		const { container } = renderBrowser();
		await pickFolder([picked("album/a.txt")]);
		const region = await tray();
		await within(region).findByText(/1 file\b/);
		expect((await axe(container)).violations).toEqual([]);
	});
});

describe("dropping a folder on the list", () => {
	const entry = (name: string, children?: FileSystemEntry[]) =>
		children
			? ({
					name,
					isFile: false,
					isDirectory: true,
					createReader: () => {
						let done = false;
						return {
							readEntries: (ok: (e: FileSystemEntry[]) => void) => {
								const batch = done ? [] : children;
								done = true;
								ok(batch);
							},
						};
					},
				} as unknown as FileSystemEntry)
			: ({
					name,
					isFile: true,
					isDirectory: false,
					file: (ok: (f: File) => void) => ok(new File(["x"], name)),
				} as unknown as FileSystemEntry);

	it("takes the entries from the drop and uploads the folder, where it used to say that folders cannot be uploaded", async () => {
		renderBrowser();
		await screen.findByRole("row", { name: "notes.txt" });
		const dropped = entry("site", [
			entry("index.html"),
			entry("css", [entry("a.css")]),
		]);
		const pane = screen.getByRole("region", { name: "Files" });
		fireEvent.drop(pane, {
			dataTransfer: {
				types: ["Files"],
				files: [],
				items: [
					{
						kind: "file",
						webkitGetAsEntry: () => dropped,
						getAsFile: () => null,
					},
				],
			},
		});
		const region = await tray();
		await within(region).findByText(/2 files/);
		expect(fake.nodes.has(`${HOME}/site/css/a.css`)).toBe(true);
		expect(screen.queryByText(/Folders cannot be uploaded/)).toBeNull();
	});
});
