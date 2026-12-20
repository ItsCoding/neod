import type { FileEntry } from "@neo/shared";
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
import { axe } from "vitest-axe";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { trpcError } from "@/test/errors";
import { FilesBrowser } from "./FilesBrowser";
import { type FilesTarget, FilesTargetProvider } from "./target";

const api = vi.hoisted(() => ({
	send: vi.fn(),
	home: vi.fn(),
	list: vi.fn(),
	stat: vi.fn(),
	read: vi.fn(),
	save: vi.fn(),
	create: vi.fn(),
	rename: vi.fn(),
	remove: vi.fn(),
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
			rename: { mutate: api.rename },
			remove: { mutate: api.remove },
		},
	},
}));
vi.mock("./upload", async (importOriginal) => ({
	...(await importOriginal<typeof import("./upload")>()),
	sendUpload: api.send,
}));

const SESSION = "abcde12345";
const DEVICE = "3f2c1b7e-8a4d-4c0e-9b1a-0d5e6f7a8b9c";
const VM: FilesTarget = {
	sessionId: SESSION,
	device: DEVICE,
	machine: "vm-web",
};
const WHERE = { session: SESSION, device: DEVICE };

const file = (name: string): FileEntry => ({
	name,
	type: "file",
	size: 5,
	mtime: 1_700_000_000_000,
	mode: 0o644,
	link: null,
});

const vmHome = {
	home: "/home/dev",
	user: "dev",
	maxUploadBytes: 1000,
	machine: "vm-web",
	places: [
		{
			id: "home",
			label: "Home",
			path: "/home/dev",
			available: true,
			as: "login",
		},
		{
			id: "host",
			label: "vm-web (/)",
			path: "/",
			available: true,
			as: "login",
		},
	],
};
const hostHome = {
	home: "/home/user",
	user: "user",
	maxUploadBytes: 1000,
	places: [
		{
			id: "home",
			label: "Home",
			path: "/home/user",
			available: true,
			as: "login",
		},
		{ id: "host", label: "Host (/)", path: "/", available: true, as: "login" },
	],
};

beforeEach(() => {
	vi.clearAllMocks();
	api.home.mockResolvedValue(vmHome);
	api.list.mockImplementation(async ({ path }: { path: string }) => ({
		path,
		entries: [file("notes.txt")],
		truncated: false,
	}));
	api.stat.mockResolvedValue(file("notes.txt"));
	api.read.mockResolvedValue({
		kind: "text",
		content: "hello",
		token: "1:5",
		size: 5,
		mtime: 1,
		mode: 0o644,
	});
	api.save.mockResolvedValue({
		status: "saved",
		token: "2:9",
		size: 5,
		mtime: 2,
		atomic: true,
	});
	api.create.mockResolvedValue({ ok: true });
	api.rename.mockResolvedValue({ ok: true });
	api.remove.mockResolvedValue({ ok: true });
	api.send.mockResolvedValue(undefined);
});

function renderIn(
	target: FilesTarget | null,
	client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	}),
	props: { initialPath?: string } = {},
) {
	return render(
		<QueryClientProvider client={client}>
			<ToastProvider>
				<ConfirmProvider>
					<FilesTargetProvider target={target}>
						<FilesBrowser {...props} />
					</FilesTargetProvider>
				</ConfirmProvider>
			</ToastProvider>
		</QueryClientProvider>,
	);
}

const row = (name: string) => screen.findByRole("row", { name });
const menuOf = async (name: string, user: ReturnType<typeof userEvent.setup>) =>
	user.click(
		within(await row(name)).getByRole("button", {
			name: `Actions for ${name}`,
		}),
	);

describe("the file browser beside a session in a machine", () => {
	it("says which machine it is on and as which user, with the machine's own places", async () => {
		renderIn(VM);
		await row("notes.txt");
		const status = screen.getByRole("status");
		expect(status.textContent).toContain("Files in the machine vm-web");
		expect(status.textContent).toContain("as dev");
		const place = screen.getByRole("combobox", { name: "Place" });
		expect(
			within(place)
				.getAllByRole("option")
				.map((o) => o.textContent),
		).toEqual(["Home", "vm-web (/)"]);
		// the machine's file system starts at the machine's home
		expect(api.list).toHaveBeenCalledWith({ path: "/home/dev", ...WHERE });
	});

	it("the host's browser has no machine strip and calls the server as it always did", async () => {
		api.home.mockResolvedValue(hostHome);
		renderIn(null);
		await row("notes.txt");
		expect(screen.queryByRole("status")).toBeNull();
		expect(api.home).toHaveBeenCalledWith();
		expect(api.list).toHaveBeenCalledWith({ path: "/home/user" });
	});

	it("every call carries the session and this device, and nothing names a machine", async () => {
		const user = userEvent.setup();
		renderIn(VM);
		await user.dblClick(await row("notes.txt"));
		await screen.findByLabelText("Contents of notes.txt");
		expect(api.home).toHaveBeenCalledWith(WHERE);
		expect(api.read).toHaveBeenCalledWith({
			path: "/home/dev/notes.txt",
			...WHERE,
		});
		await user.type(screen.getByLabelText("Contents of notes.txt"), "!");
		await user.click(screen.getByRole("button", { name: /^Save/ }));
		await waitFor(() => expect(api.save).toHaveBeenCalled());
		expect(api.save.mock.calls[0]?.[0]).toMatchObject({
			path: "/home/dev/notes.txt",
			...WHERE,
		});
		for (const mock of [api.home, api.list, api.read, api.save]) {
			for (const call of mock.mock.calls) {
				expect(JSON.stringify(call)).not.toMatch(/host|address|machine|vm-web/);
			}
		}
	});

	it("create, rename and delete carry them too", async () => {
		const user = userEvent.setup();
		renderIn(VM);
		await row("notes.txt");
		await user.click(screen.getByRole("button", { name: "New" }));
		await user.click(
			await screen.findByRole("menuitem", { name: /New folder/ }),
		);
		await user.type(await screen.findByLabelText("Name"), "sub");
		await user.click(screen.getByRole("button", { name: "Create" }));
		await waitFor(() => expect(api.create).toHaveBeenCalled());
		expect(api.create).toHaveBeenCalledWith({
			path: "/home/dev/sub",
			kind: "dir",
			...WHERE,
		});
		await menuOf("notes.txt", user);
		await user.click(await screen.findByRole("menuitem", { name: /Rename/ }));
		const name = await screen.findByLabelText("New name");
		await user.clear(name);
		await user.type(name, "renamed.txt");
		await user.click(screen.getByRole("button", { name: "Rename" }));
		await waitFor(() => expect(api.rename).toHaveBeenCalled());
		expect(api.rename).toHaveBeenCalledWith({
			from: "/home/dev/notes.txt",
			to: "/home/dev/renamed.txt",
			...WHERE,
		});
		await menuOf("notes.txt", user);
		await user.click(await screen.findByRole("menuitem", { name: /Delete/ }));
		await user.click(
			await screen.findByRole("button", { name: "Delete file" }),
		);
		await waitFor(() => expect(api.remove).toHaveBeenCalled());
		expect(api.remove).toHaveBeenCalledWith({
			path: "/home/dev/notes.txt",
			recursive: false,
			...WHERE,
		});
	});

	it("uploads and downloads go to the machine of the session", async () => {
		const user = userEvent.setup();
		const click = vi
			.spyOn(HTMLAnchorElement.prototype, "click")
			.mockImplementation(function (this: HTMLAnchorElement) {
				seen.push(this.getAttribute("href") ?? "");
			});
		const seen: string[] = [];
		api.stat.mockRejectedValueOnce(trpcError("Not found", "NOT_FOUND"));
		renderIn(VM);
		await row("notes.txt");
		fireEvent.change(screen.getByTestId("fb-picker"), {
			target: { files: [new File(["hello"], "new.txt")] },
		});
		await waitFor(() => expect(api.send).toHaveBeenCalled());
		expect(api.send.mock.calls[0]?.[0]).toMatchObject({
			dir: "/home/dev",
			name: "new.txt",
			where: WHERE,
		});
		await menuOf("notes.txt", user);
		await user.click(await screen.findByRole("menuitem", { name: /Download/ }));
		await waitFor(() => expect(click).toHaveBeenCalled());
		expect(seen[0]).toBe(
			`/api/files/download?path=${encodeURIComponent("/home/dev/notes.txt")}&session=${SESSION}`,
		);
		click.mockRestore();
	});

	it("its folders are kept apart from the host's in one cache", async () => {
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		api.home.mockResolvedValueOnce(hostHome);
		const first = renderIn(null, client, { initialPath: "/home/user" });
		await row("notes.txt");
		first.unmount();
		api.home.mockResolvedValue(vmHome);
		api.list.mockImplementation(async ({ path }: { path: string }) => ({
			path,
			entries: [file("vm-only.txt")],
			truncated: false,
		}));
		renderIn(VM, client, { initialPath: "/home/user" });
		// the same path in the machine is another folder: not the host's listing from the cache
		await row("vm-only.txt");
		expect(screen.queryByRole("row", { name: "notes.txt" })).toBeNull();
	});

	it("a machine without Node.js says what to install, and can be tried again", async () => {
		const user = userEvent.setup();
		api.home.mockRejectedValueOnce(
			trpcError(
				'Node.js is not installed in vm-web. The Files panel needs it there: install it in the machine (for example "sudo apt install nodejs")',
				"INTERNAL_SERVER_ERROR",
			),
		);
		const { container } = renderIn(VM);
		expect(
			await screen.findByText("Cannot open the files of vm-web"),
		).toBeTruthy();
		expect(screen.getByText(/sudo apt install nodejs/)).toBeTruthy();
		expect((await axe(container)).violations).toEqual([]);
		await user.click(screen.getByRole("button", { name: "Try again" }));
		await row("notes.txt");
	});

	it("an error of the start folder is shown with the machine's own message", async () => {
		api.list.mockRejectedValue(
			trpcError("vm-web did not answer in time", "SERVICE_UNAVAILABLE"),
		);
		renderIn(VM);
		expect(await screen.findByText("Cannot show this folder")).toBeTruthy();
		expect(
			screen.getAllByText("vm-web did not answer in time").length,
		).toBeGreaterThan(0);
	});

	it("has no accessibility violations", async () => {
		const { container } = renderIn(VM);
		await row("notes.txt");
		expect((await axe(container)).violations).toEqual([]);
	});
});

describe("when this device only watches the session", () => {
	const WATCHER: FilesTarget = { ...VM, readOnly: true };

	it("may look, but New, Upload, Rename and Delete are off and say why", async () => {
		const user = userEvent.setup();
		renderIn(WATCHER);
		await row("notes.txt");
		expect(screen.getByRole("status").textContent).toContain("View only");
		expect(
			(screen.getByRole("button", { name: "New" }) as HTMLButtonElement)
				.disabled,
		).toBe(true);
		// Upload says why instead of going dark
		expect(
			screen
				.getByRole("button", { name: "Upload" })
				.getAttribute("aria-disabled"),
		).toBe("true");
		expect(
			screen.getAllByText(/Take the session over to upload/).length,
		).toBeGreaterThan(0);
		await menuOf("notes.txt", user);
		expect(
			(await screen.findByRole("menuitem", { name: /Rename/ })).getAttribute(
				"aria-disabled",
			),
		).toBe("true");
		expect(
			screen
				.getByRole("menuitem", { name: /Delete/ })
				.getAttribute("aria-disabled"),
		).toBe("true");
		// reading still works
		expect(screen.getByRole("menuitem", { name: /Download/ })).toBeTruthy();
	});

	it("a drop of files is declined with the reason, and nothing is sent", async () => {
		renderIn(WATCHER);
		await row("notes.txt");
		const pane = screen.getByRole("region", { name: "Files" });
		const dropped = new File(["x"], "x.txt");
		fireEvent.drop(pane, {
			dataTransfer: {
				types: ["Files"],
				files: [dropped],
				items: [
					{
						kind: "file",
						webkitGetAsEntry: () => ({ isDirectory: false }),
						getAsFile: () => dropped,
					},
				],
			},
		});
		expect(
			await screen.findByText(/only watches the terminal session/),
		).toBeTruthy();
		expect(api.send).not.toHaveBeenCalled();
	});

	it("has no accessibility violations", async () => {
		const { container } = renderIn(WATCHER);
		await row("notes.txt");
		expect((await axe(container)).violations).toEqual([]);
	});
});
