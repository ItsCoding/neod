import {
	passwordRefusalText,
	type SshServerView,
	type TerminalSession,
} from "@neo/shared";
import { focusManager } from "@tanstack/react-query";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { deviceId } from "@/features/terminal/device";
import { sessionsKey } from "@/features/terminal/queries";
import { server } from "@/features/terminal/servers/fixtures.test.support";
import { serversKey } from "@/features/terminal/servers/queries";
import { trpcError } from "@/test/errors";
import { renderNative } from "@/test/render-native";
import { createFakeFs, HOME } from "./test-fixtures";
import { UploadError } from "./upload";

/**
 * The files of a saved ssh server: the same browser as for the host and a machine, with the server as its target. What this
 * covers is the app around it: how a server is listed and opened, what it cannot do, and that nothing of it is ever mixed
 * with the host's or a machine's.
 */

const SESSION = "k3j2h1a9b0";
const SRV = "srv-00000001";
const ROOT = "/home/user";
const host = createFakeFs();
const remote = createFakeFs();

const api = vi.hoisted(() => ({
	home: vi.fn(),
	list: vi.fn(),
	stat: vi.fn(),
	info: vi.fn(),
	count: vi.fn(),
	read: vi.fn(),
	save: vi.fn(),
	rename: vi.fn(),
	copy: vi.fn(),
	remove: vi.fn(),
	servers: vi.fn(),
	sessions: vi.fn(),
	share: vi.fn(),
	dropSettings: vi.fn(),
	send: vi.fn(),
	access: vi.fn(),
	machine: vi.fn(),
}));

// what the network of this browser may do (null: the server has not said, and nothing is restricted)
vi.mock("@/features/access/useAccess", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/features/access/useAccess")>()),
	useAccess: () => api.access() ?? null,
}));

vi.mock("./upload", async (importOriginal) => ({
	...(await importOriginal<typeof import("./upload")>()),
	sendUpload: api.send,
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		auth: { confirm: { mutate: vi.fn() } },
		totp: { status: { query: vi.fn() } },
		terminal: {
			sessions: {
				list: { query: api.sessions },
				watch: { subscribe: () => ({ unsubscribe: vi.fn() }) },
			},
		},
		sshServers: { list: { query: api.servers } },
		drop: {
			settings: { get: { query: api.dropSettings } },
			links: { shareFromFiles: { mutate: api.share } },
		},
		files: {
			machine: { query: api.machine },
			home: { query: api.home },
			list: { query: api.list },
			stat: { query: api.stat },
			info: { query: api.info },
			count: { query: api.count },
			read: { query: api.read },
			save: { mutate: api.save },
			rename: { mutate: api.rename },
			copy: { mutate: api.copy },
			remove: { mutate: api.remove },
		},
	},
}));

const FEATURES = ["home", "terminal", "terminal.servers", "settings"] as const;

const WEB = server();
const NAS = server({
	id: "srv-00000002",
	name: "nas-01",
	address: "192.168.1.53",
	colour: "amber",
	signIn: { kind: "password", savedAt: 1 },
	refused: { at: 1, reason: "password", by: "dest" },
});
const DB = server({
	id: "srv-00000003",
	name: "db-01",
	address: "192.168.1.99",
	colour: "red",
	last: {
		at: Date.now() - 60_000,
		ok: false,
		text: "db-01 cannot be reached: connection refused.",
	},
});

const NOTHING = {
	zip: false,
	extract: false,
	copy: false,
	search: false,
	folderSize: false,
};
const ALL = {
	zip: true,
	extract: true,
	copy: true,
	search: true,
	folderSize: true,
};

type Where = { server?: string; session?: string; machine?: string };
const onServer = (where?: Where) =>
	!!(where?.server || where?.session || where?.machine);
const MACHINE = "1f0e9b2a-4c3d-4e5f-8a9b-0c1d2e3f4a5b";

const session = (controller: boolean): TerminalSession => ({
	id: SESSION,
	name: "web-02",
	target: SRV,
	user: "user",
	cwd: ROOT,
	createdAt: 1,
	lastActivityAt: 1,
	paneCommand: null,
	scrollbackLines: 5000,
	state: "running",
	controller: {
		device: {
			id: controller ? deviceId() : "3f2c1b7e-8a4d-4c0e-9b1a-0d5e6f7a8b9c",
			label: "Desktop",
			kind: "desktop",
		},
		attachedAt: 1,
		lastSeenAt: 1,
	},
	mirrors: [],
});

beforeEach(() => {
	vi.clearAllMocks();
	api.access.mockReturnValue(undefined);
	api.machine.mockResolvedValue({
		id: MACHINE,
		name: "web-02",
		box: "local",
		address: "192.168.1.21",
		user: "user",
		state: "ready",
		text: null,
	});
	localStorage.clear();
	host.seed();
	remote.seed();
	remote.nodes.set(`${ROOT}/deploy.sh`, {
		type: "file",
		content: "echo server\n",
	});
	remote.nodes.set(`${ROOT}/app`, { type: "dir" });
	remote.nodes.set(`${ROOT}/release.zip`, { type: "file", content: "PK" });
	api.home.mockImplementation(async (where?: Where) =>
		onServer(where)
			? {
					home: ROOT,
					user: "user",
					maxUploadBytes: 1_000_000,
					machine: "web-02",
					capabilities: NOTHING,
					places: [
						{
							id: "home",
							label: "Home",
							path: ROOT,
							available: true,
							as: "login",
						},
						{
							id: "host",
							label: "web-02 (/)",
							path: "/",
							available: true,
							as: "login",
						},
					],
				}
			: { ...host.home(), capabilities: ALL },
	);
	const fsOf = (where: Where) => (onServer(where) ? remote : host);
	api.list.mockImplementation((input: { path: string } & Where) =>
		fsOf(input).calls.list(input),
	);
	api.stat.mockImplementation((input: { path: string } & Where) =>
		fsOf(input).calls.stat(input),
	);
	api.info.mockImplementation(async (input: { path: string } & Where) => ({
		...(await fsOf(input).calls.stat(input)),
		uid: 1000,
		gid: 1000,
		owner: null,
		group: null,
	}));
	api.read.mockImplementation(async (input: { path: string } & Where) => {
		const node = fsOf(input).nodes.get(input.path);
		const content = node?.type === "file" ? node.content : "";
		return {
			kind: "text",
			content,
			token: "1:8",
			size: content.length,
			mtime: 1,
			mode: 0o644,
		};
	});
	api.servers.mockResolvedValue([WEB, NAS, DB] satisfies SshServerView[]);
	api.sessions.mockResolvedValue([session(true)]);
	api.dropSettings.mockResolvedValue({
		publicHostname: "drop.example.com",
		defaultExpiryDays: 7,
	});
});

const frameOf = () =>
	waitFor(() => {
		const frame = document.querySelector<HTMLElement>(
			'[data-app-frame="files"]',
		);
		if (!frame) throw new Error("no Files frame yet");
		return frame;
	});

const serverHref = (path = ROOT, extra = "") =>
	`/files?server=${SRV}&path=${encodeURIComponent(path)}${extra}`;

const open = async (href: string, device: "desktop" | "phone" = "desktop") => {
	const view = renderNative(href, { device, features: FEATURES });
	return { ...view, frame: await frameOf() };
};

const openServer = async (href = serverHref()) => {
	const view = await open(href);
	await within(view.frame).findByRole("row", { name: "deploy.sh" });
	return view;
};

const nav = (frame: HTMLElement, name: string) =>
	within(frame).findByRole("navigation", { name });

const banner = (frame: HTMLElement) =>
	within(frame).findByRole("region", { name: "Remote files" });

/** The calls a mock got that are about a saved server. */
const serverCalls = (mock: typeof api.list) =>
	mock.mock.calls.filter(([input]) => onServer(input as Where));

const type = async (
	frame: HTMLElement,
	user: ReturnType<typeof userEvent.setup>,
	file: string,
	text: string,
) => {
	await user.dblClick(within(frame).getByRole("row", { name: file }));
	const box = await within(frame).findByLabelText(`Contents of ${file}`);
	await user.type(box, text);
	return box;
};

/** The dot as it is really drawn: marked with `colourMark`, which the colour's CSS reads. web-02 is blue. */
const expectBlueDot = (inside: Element | undefined) => {
	const dot = inside?.querySelector<HTMLElement>(".bx-dot");
	expect(dot?.hasAttribute("data-colour")).toBe(true);
	expect(dot?.style.getPropertyValue("--c-dark")).toBe("#5aa0ff");
	expect(dot?.style.getPropertyValue("--c-light")).toBe("#0b63e5");
};

describe("the Servers group", () => {
	it("is a group of its own between the places and the folders, each server with its colour", async () => {
		const { frame } = await open("/files");
		const servers = await nav(frame, "Servers");
		// the group's head, which folds it, comes first
		const [head, ...buttons] = within(servers).getAllByRole("button");
		expect(head?.getAttribute("aria-expanded")).toBe("true");
		expect(buttons.map((b) => b.textContent?.split(" ")[0])).toEqual([
			"web-02",
			"nas-01",
			"db-01",
		]);
		expectBlueDot(buttons[0]);
		// a server that cannot be used says so; one that answers says nothing
		expect(buttons[0]?.textContent).toBe("web-02");
		expect(buttons[2]?.textContent).toContain("Not reachable");
		expect(buttons[1]?.textContent).toContain("Saved password refused");
		const places = await nav(frame, "Places");
		const folders = within(frame).getByRole("navigation", {
			name: "Folder tree",
		});
		expect(places.compareDocumentPosition(servers)).toBe(
			Node.DOCUMENT_POSITION_FOLLOWING,
		);
		expect(servers.compareDocumentPosition(folders)).toBe(
			Node.DOCUMENT_POSITION_FOLLOWING,
		);
		expect(
			within(places)
				.getByRole("button", { name: "Home" })
				.getAttribute("aria-current"),
		).toBe("true");
	});

	it("is not there when no server is saved, and nothing asks when the feature is off", async () => {
		api.servers.mockResolvedValue([]);
		const { frame } = await open("/files");
		await within(frame).findByRole("row", { name: "docs" });
		await waitFor(() => expect(api.servers).toHaveBeenCalled());
		expect(
			within(frame).queryByRole("navigation", { name: "Servers" }),
		).toBeNull();
	});

	it("is on the phone's list of places too", async () => {
		const user = userEvent.setup();
		const { frame } = await open("/files", "phone");
		const list = await within(frame).findByRole("list", { name: "Servers" });
		expectBlueDot(within(list).getByRole("link", { name: /web-02/ }));
		await user.click(within(list).getByRole("link", { name: /web-02/ }));
		const places = await within(frame).findByRole("list", { name: "Places" });
		expect(
			await within(places).findByRole("link", { name: /web-02 \(\/\)/ }),
		).toBeTruthy();
		expect((await banner(frame)).textContent).toContain(
			"user@192.168.1.50 · over SFTP",
		);
	});
});

describe("a server's files", () => {
	it("opens from the sidebar in the same browser: the calls name the server, the banner says which", async () => {
		const user = userEvent.setup();
		const { frame } = await open("/files");
		await user.click(
			within(await nav(frame, "Servers")).getByRole("button", {
				name: "web-02",
			}),
		);
		expect(
			await within(frame).findByRole("row", { name: "deploy.sh" }),
		).toBeTruthy();
		expect(api.list).toHaveBeenCalledWith({ path: ROOT, server: SRV });
		const strip = await banner(frame);
		expect(strip.textContent).toContain("web-02");
		expect(strip.textContent).toContain("user@192.168.1.50 · over SFTP");
		expectBlueDot(strip);
		// opened from the sidebar: there is no terminal to go to
		expect(
			within(strip)
				.getAllByRole("button")
				.map((b) => b.textContent),
		).toEqual(["Back to your files"]);
		// the own places stay, only the server's row is marked
		const places = await nav(frame, "Places");
		await within(places).findByRole("button", { name: "Shares" });
		expect(within(places).queryByRole("button", { current: true })).toBeNull();
		expect(
			within(await nav(frame, "Servers"))
				.getByRole("button", { name: "web-02" })
				.getAttribute("aria-current"),
		).toBe("true");
	});

	it("opens from a terminal session through that session, and offers to change its folder", async () => {
		const { frame } = await openServer(serverHref(ROOT, `&session=${SESSION}`));
		expect(api.list).toHaveBeenCalledWith({
			path: ROOT,
			session: SESSION,
			device: deviceId(),
		});
		expect(serverCalls(api.list).every(([i]) => !("server" in i))).toBe(true);
		expect(within(frame).queryByText(/View only/)).toBeNull();
	});

	// leaving the Terminal page (the phone has one screen) lets go of the session: there is no one left to watch
	it("goes by the server itself when no device controls the session, and may change", async () => {
		api.sessions.mockResolvedValue([{ ...session(true), controller: null }]);
		const { frame } = await openServer(serverHref(ROOT, `&session=${SESSION}`));
		await waitFor(() =>
			expect(api.list).toHaveBeenLastCalledWith({ path: ROOT, server: SRV }),
		);
		expect(within(frame).queryByText(/View only/)).toBeNull();
		expect(
			within(frame)
				.getByRole("button", { name: "Upload" })
				.getAttribute("aria-disabled"),
		).not.toBe("true");
	});

	it("only looks while another device controls the session", async () => {
		api.sessions.mockResolvedValue([session(false)]);
		const { frame } = await openServer(serverHref(ROOT, `&session=${SESSION}`));
		expect((await banner(frame)).textContent).toContain(
			"View only: take the session over to change files",
		);
		expect(
			within(frame)
				.getByRole("button", { name: "Upload" })
				.getAttribute("aria-disabled"),
		).toBe("true");
	});

	it("keeps the folder and the unsaved text when the session it came from ends", async () => {
		const user = userEvent.setup();
		const view = await openServer(serverHref(ROOT, `&session=${SESSION}`));
		const box = await type(view.frame, user, "deploy.sh", "x");
		act(() => view.queryClient.setQueryData(sessionsKey, []));
		expect(box.isConnected).toBe(true);
		expect((box as HTMLTextAreaElement).value).toContain("x");
		api.save.mockResolvedValue({
			status: "saved",
			token: "2:9",
			size: 13,
			atomic: true,
		});
		await user.click(within(view.frame).getByRole("button", { name: "Save" }));
		await waitFor(() =>
			expect(api.save).toHaveBeenCalledWith(
				expect.objectContaining({ server: SRV }),
			),
		);
		expect(api.save.mock.calls[0]?.[0]).not.toHaveProperty("session");
	});

	it("shows why a server that neod does not sign in to cannot be opened, and asks it for nothing", async () => {
		const { frame } = await open(`/files?server=${NAS.id}`);
		expect(
			await within(frame).findByText(
				passwordRefusalText("password", "nas-01", "user"),
			),
		).toBeTruthy();
		expect(
			within(frame).getByText("Cannot open the files of nas-01"),
		).toBeTruthy();
		expect(serverCalls(api.home)).toEqual([]);
		expect(serverCalls(api.list)).toEqual([]);
		// the sidebar stays: the own places and the other servers are one click away
		await within(await nav(frame, "Places")).findByRole("button", {
			name: "Shares",
		});
		await nav(frame, "Servers");
	});

	it("keeps the unsaved text when the server stops signing in while the files are open", async () => {
		const user = userEvent.setup();
		const view = await openServer();
		const box = await type(view.frame, user, "deploy.sh", "x");
		act(() =>
			view.queryClient.setQueryData(serversKey, [
				{ ...WEB, refused: { at: 2, reason: "password", by: "dest" } },
			]),
		);
		expect(box.isConnected).toBe(true);
		expect(
			await within(view.frame).findByText(/Saved password refused/),
		).toBeTruthy();
		act(() => view.queryClient.setQueryData(serversKey, []));
		expect(box.isConnected).toBe(true);
		expect((box as HTMLTextAreaElement).value).toContain("x");
	});

	it("changes nothing from a network that may only look at terminals", async () => {
		api.access.mockReturnValue({
			network: "tailscale",
			levels: { shells: "view", files: "full" },
		});
		const { frame } = await openServer();
		expect((await banner(frame)).textContent).toContain(
			"Terminals and consoles is view only from Tailscale. Changes need your LAN.",
		);
		for (const name of ["Upload", "New"])
			expect(within(frame).queryByRole("button", { name })).toBeNull();
	});

	it("says how many names of a folder cannot be shown", async () => {
		api.list.mockImplementation(async (input: { path: string } & Where) => ({
			...(await remote.calls.list(input)),
			skipped: 2,
		}));
		const { frame } = await openServer();
		expect(
			within(frame).getByText("2 items have names that cannot be shown here."),
		).toBeTruthy();
	});

	it("asks again for the folder when the server's address was changed, and keeps the text", async () => {
		const user = userEvent.setup();
		const view = await openServer();
		const box = await type(view.frame, user, "deploy.sh", "x");
		const homes = serverCalls(api.home).length;
		const reads = api.read.mock.calls.length;
		act(() =>
			view.queryClient.setQueryData(serversKey, [
				{ ...WEB, address: "192.168.1.60" },
			]),
		);
		await waitFor(() =>
			expect(serverCalls(api.home).length).toBeGreaterThan(homes),
		);
		expect(api.read.mock.calls.length).toBe(reads);
		expect((box as HTMLTextAreaElement).value).toContain("x");
		expect((await banner(view.frame)).textContent).toContain("192.168.1.60");
	});

	it("says that there is no such server for an id that is not saved", async () => {
		const { frame } = await open("/files?server=srv-0000ffff");
		expect(
			await within(frame).findByText("There is no such server"),
		).toBeTruthy();
		expect(serverCalls(api.home)).toEqual([]);
	});

	it("names the server where the editor says where the file is, and keeps the text of a reload that fails", async () => {
		const user = userEvent.setup();
		const { frame } = await openServer();
		const box = await type(frame, user, "deploy.sh", "x");
		api.save.mockResolvedValue({
			status: "conflict",
			reason: "modified",
			token: "3:1",
		});
		await user.click(within(frame).getByRole("button", { name: "Save" }));
		expect(
			await within(frame).findByText("This file changed on web-02"),
		).toBeTruthy();
		api.read.mockRejectedValue(
			trpcError("The connection to web-02 is closed", "UNAVAILABLE"),
		);
		await user.click(within(frame).getByRole("button", { name: "Reload" }));
		expect(
			await within(frame).findByText("The connection to web-02 is closed"),
		).toBeTruthy();
		expect(box.isConnected).toBe(true);
		expect((box as HTMLTextAreaElement).value).toContain("x");
	});

	it("does not jump to Home when a folder cannot be read because the connection dropped", async () => {
		const { frame, queryClient } = await open(serverHref(`${ROOT}/docs`));
		await within(frame).findByRole("row", { name: "a.txt" });
		api.list.mockRejectedValue(
			trpcError("The connection to web-02 is closed", "UNAVAILABLE"),
		);
		await act(() => queryClient.refetchQueries({ queryKey: ["files"] }));
		expect(
			await within(frame).findByText("Cannot show this folder"),
		).toBeTruthy();
		expect(within(frame).queryByText(/Showing your home folder/)).toBeNull();
	});
});

describe("what a server cannot do is not offered", () => {
	const items = () =>
		screen.getAllByRole("menuitem").map((i) => i.textContent?.trim());

	it("in the menu of a row: no zip, no copy, no extract, no link for a folder", async () => {
		const user = userEvent.setup();
		const { frame } = await openServer();
		await user.click(
			within(frame).getByRole("button", { name: "Actions for app" }),
		);
		expect(items()).toEqual([
			"Open",
			"Info",
			"Move to…",
			"RenameF2",
			"Copy path",
			"DeleteDel",
		]);
		await user.keyboard("{Escape}");
		await user.click(
			within(frame).getByRole("button", { name: "Actions for release.zip" }),
		);
		expect(items()).not.toContain("Extract…");
		expect(items()).toContain("Share link");
	});

	it("in the bar of ticked items: no copy and no zip", async () => {
		const user = userEvent.setup();
		const { frame } = await openServer();
		await user.click(
			within(frame).getByRole("checkbox", { name: "Select app" }),
		);
		await user.click(
			within(frame).getByRole("checkbox", { name: "Select deploy.sh" }),
		);
		const bar = within(frame).getByRole("toolbar", { name: "Selected items" });
		expect(within(bar).queryByRole("button", { name: /Download/ })).toBeNull();
		expect(within(bar).queryByRole("button", { name: /Copy/ })).toBeNull();
		expect(within(bar).getByRole("button", { name: /Move/ })).toBeTruthy();
		await user.click(
			within(frame).getByRole("checkbox", { name: "Select app" }),
		);
		expect(within(bar).getByRole("button", { name: "Download" })).toBeTruthy();
	});

	it("in Info: a folder has no size, and none is counted", async () => {
		const user = userEvent.setup();
		const { frame } = await openServer();
		await user.click(
			within(frame).getByRole("button", { name: "Actions for app" }),
		);
		await user.click(screen.getByRole("menuitem", { name: "Info" }));
		const dialog = await screen.findByRole("dialog", { name: "Info" });
		await within(dialog).findByText("Permissions");
		expect(within(dialog).queryByText("Size")).toBeNull();
		expect(api.count).not.toHaveBeenCalled();
	});

	it("after an upload: a zip is not asked to be extracted", async () => {
		api.send.mockResolvedValue(undefined);
		const user = userEvent.setup();
		const { frame } = await openServer();
		await user.upload(
			within(frame).getByTestId("fb-picker"),
			new File(["PK"], "new.zip"),
		);
		await waitFor(() => expect(api.send).toHaveBeenCalled());
		expect(api.send.mock.calls[0]?.[0].where).toEqual({ server: SRV });
		await within(frame).findByRole("region", { name: "Uploads" });
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("a download and a share link name the server", async () => {
		const hrefs: string[] = [];
		const click = vi
			.spyOn(HTMLAnchorElement.prototype, "click")
			.mockImplementation(function (this: HTMLAnchorElement) {
				hrefs.push(this.getAttribute("href") ?? "");
			});
		api.share.mockReturnValue(new Promise(() => {}));
		const user = userEvent.setup();
		const { frame } = await openServer();
		await user.click(
			within(frame).getByRole("button", { name: "Actions for deploy.sh" }),
		);
		await user.click(screen.getByRole("menuitem", { name: "Download" }));
		await waitFor(() =>
			expect(hrefs).toContain(
				`/api/files/download?path=%2Fhome%2Fuser%2Fdeploy.sh&server=${SRV}`,
			),
		);
		click.mockRestore();
		await user.click(
			within(frame).getByRole("button", { name: "Actions for deploy.sh" }),
		);
		await user.click(screen.getByRole("menuitem", { name: "Share link" }));
		const dialog = await screen.findByRole("dialog", { name: "Share link" });
		await user.click(within(dialog).getByRole("button", { name: "Make link" }));
		await waitFor(() =>
			expect(api.share).toHaveBeenCalledWith(
				expect.objectContaining({
					path: `${ROOT}/deploy.sh`,
					server: SRV,
				}),
			),
		);
	});
});

describe("switching to another place", () => {
	it("asks first over unsaved text on the host, and only then opens the server", async () => {
		const user = userEvent.setup();
		const { frame } = await open("/files");
		await within(frame).findByRole("row", { name: "notes.txt" });
		const box = await type(frame, user, "notes.txt", "x");
		const row = () =>
			within(
				within(frame).getByRole("navigation", { name: "Servers" }),
			).getByRole("button", { name: "web-02" });
		await nav(frame, "Servers");
		await user.click(row());
		await user.click(await screen.findByRole("button", { name: /Keep/ }));
		expect(box.isConnected).toBe(true);
		await user.click(row());
		await user.click(
			await screen.findByRole("button", { name: "Discard changes" }),
		);
		expect(
			await within(frame).findByRole("row", { name: "deploy.sh" }),
		).toBeTruthy();
	});

	it("does not leave a server while an upload runs", async () => {
		api.send.mockReturnValue(new Promise(() => {}));
		const user = userEvent.setup();
		const { frame } = await openServer();
		await user.upload(
			within(frame).getByTestId("fb-picker"),
			new File(["x"], "big.iso"),
		);
		await within(frame).findByRole("region", { name: "Uploads" });
		await user.click(
			within(await nav(frame, "Servers")).getByRole("button", {
				name: /db-01/,
			}),
		);
		expect(
			await screen.findByText(
				"An upload is still running. Wait until it is done.",
			),
		).toBeTruthy();
		expect((await banner(frame)).textContent).toContain("web-02");
	});
});

/** An upload that never ends, and the signal that would say something ended it. */
const runningUpload = async (
	frame: HTMLElement,
	user: ReturnType<typeof userEvent.setup>,
) => {
	api.send.mockReturnValue(new Promise(() => {}));
	await user.upload(
		within(frame).getByTestId("fb-picker"),
		new File(["x"], "big.iso"),
	);
	await waitFor(() => expect(api.send).toHaveBeenCalled());
	const signal: AbortSignal = api.send.mock.calls[0]?.[0].signal;
	return signal;
};

const BUSY = "An upload is still running. Wait until it is done.";
const back = () => screen.findByRole("button", { name: "Back to Files" });
const dock = async (name: string) =>
	within(await screen.findByRole("navigation", { name: "Dock" })).getByRole(
		"button",
		{ name },
	);

describe("every way out of a place asks first", () => {
	it("the phone's Back keeps an upload to a server running, each time it is tapped", async () => {
		const user = userEvent.setup();
		const { frame } = await open(serverHref(), "phone");
		await within(frame).findByRole("row", { name: "deploy.sh" });
		const signal = await runningUpload(frame, user);
		// to the server's places: the same place
		await user.click(await back());
		await within(frame).findByRole("list", { name: "Places" });
		expect(screen.queryByText(BUSY)).toBeNull();
		for (let tap = 0; tap < 2; tap++) {
			// to the own files: another place
			await user.click(await back());
			await waitFor(() =>
				expect(screen.queryAllByText(BUSY).length).toBeGreaterThan(tap),
			);
			expect(signal.aborted).toBe(false);
			expect((await banner(frame)).textContent).toContain("web-02");
		}
	});

	it("the Files button of the Servers page asks before it drops unsaved text, also the second time", async () => {
		const user = userEvent.setup();
		renderNative("/terminal/servers", { device: "phone", features: FEATURES });
		await screen.findByRole("navigation", { name: "Dock" });
		await user.click(await dock("Files"));
		const frame = await frameOf();
		const places = await within(frame).findByRole("list", { name: "Places" });
		await user.click(
			await within(places).findByRole("link", { name: /^Home/ }),
		);
		await within(frame).findByRole("row", { name: "notes.txt" });
		const box = await type(frame, user, "notes.txt", "x");
		const serversFiles = async () => {
			await user.click(await dock("Terminal"));
			const terminal = await waitFor(() => {
				const found = document.querySelector<HTMLElement>(
					'[data-app-frame="terminal"]',
				);
				if (!found) throw new Error("no Terminal yet");
				return found;
			});
			const card = await waitFor(() => {
				const found = [...terminal.querySelectorAll<HTMLElement>(".srv-item")]
					.filter((item) => item.textContent?.includes("web-02"))
					.at(0);
				if (!found) throw new Error("no card of web-02 yet");
				return found;
			});
			await user.click(within(card).getByRole("button", { name: "Files" }));
		};
		for (let time = 0; time < 2; time++) {
			await serversFiles();
			await user.click(await screen.findByRole("button", { name: /Keep/ }));
			expect(box.isConnected).toBe(true);
			expect((box as HTMLTextAreaElement).value).toContain("x");
			expect(
				within(frame).queryByRole("region", { name: "Remote files" }),
			).toBeNull();
		}
		await serversFiles();
		await user.click(
			await screen.findByRole("button", { name: "Discard changes" }),
		);
		expect((await banner(frame)).textContent).toContain("web-02");
	});

	it("the phone's Files item keeps a running upload, to a server and to the host", async () => {
		const user = userEvent.setup();
		const { frame } = await open(serverHref(), "phone");
		await within(frame).findByRole("row", { name: "deploy.sh" });
		const signal = await runningUpload(frame, user);
		// the root is another place: the page holds back and says so
		await user.click(await dock("Files"));
		expect(await screen.findByText(BUSY)).toBeTruthy();
		expect(signal.aborted).toBe(false);
		expect((await banner(frame)).textContent).toContain("web-02");
	});

	// the host's places are the same browser: the upload runs on behind them, and nothing needs to be asked
	it("the phone's Files item leaves the host's files for the places while an upload runs on", async () => {
		const user = userEvent.setup();
		const { frame } = await open("/files", "phone");
		const home = async () =>
			within(
				await within(frame).findByRole("list", { name: "Places" }),
			).findByRole("link", { name: /^Home/ });
		await user.click(await home());
		await within(frame).findByRole("row", { name: "notes.txt" });
		const signal = await runningUpload(frame, user);
		await user.click(await dock("Files"));
		await user.click(await home());
		await waitFor(() => expect(frame.textContent).toContain("1 uploading"));
		expect(signal.aborted).toBe(false);
	});

	// the same place: the browser itself asks, as its editor closes on the way to the places
	it("the phone's Files item and Back ask before they drop unsaved text of the host's file", async () => {
		const user = userEvent.setup();
		const { frame } = await open("/files", "phone");
		const places = await within(frame).findByRole("list", { name: "Places" });
		await user.click(
			await within(places).findByRole("link", { name: /^Home/ }),
		);
		await within(frame).findByRole("row", { name: "notes.txt" });
		const box = await type(frame, user, "notes.txt", "x");
		for (const leave of [
			() => dock("Files"),
			() => screen.findByRole("button", { name: /^Back to / }),
		]) {
			await user.click(await leave());
			await user.click(await screen.findByRole("button", { name: /Keep/ }));
			expect(box.isConnected).toBe(true);
			expect((box as HTMLTextAreaElement).value).toContain("x");
		}
		await user.click(await dock("Files"));
		await user.click(
			await screen.findByRole("button", { name: "Discard changes" }),
		);
		await waitFor(() => expect(box.isConnected).toBe(false));
	});

	it("the phone's Files item asks before it drops unsaved text of a server's file", async () => {
		const user = userEvent.setup();
		const { frame } = await open(serverHref(), "phone");
		await within(frame).findByRole("row", { name: "deploy.sh" });
		const box = await type(frame, user, "deploy.sh", "x");
		await user.click(await dock("Files"));
		await user.click(await screen.findByRole("button", { name: /Keep/ }));
		expect(box.isConnected).toBe(true);
		await user.click(await dock("Files"));
		await user.click(
			await screen.findByRole("button", { name: "Discard changes" }),
		);
		expect(
			await within(frame).findByRole("list", { name: "Servers" }),
		).toBeTruthy();
		expect(
			within(frame).queryByRole("region", { name: "Remote files" }),
		).toBeNull();
	});
});

describe("a saved server that was changed", () => {
	it("shows nothing of the old computer when its files are opened again", async () => {
		const user = userEvent.setup();
		const { frame, queryClient } = await openServer();
		await user.click(
			within(await banner(frame)).getByRole("button", {
				name: "Back to your files",
			}),
		);
		await within(frame).findByRole("row", { name: "notes.txt" });
		act(() =>
			queryClient.setQueryData(serversKey, [
				{ ...WEB, user: "deploy", address: "192.168.1.60" },
			]),
		);
		// the list as the server would say it now, however often it is asked
		api.servers.mockResolvedValue([
			{ ...WEB, user: "deploy", address: "192.168.1.60" },
		]);
		const homes = serverCalls(api.home).length;
		// the new computer has not answered yet
		api.list.mockReturnValue(new Promise(() => {}));
		await user.click(
			within(await nav(frame, "Servers")).getByRole("button", {
				name: "web-02",
			}),
		);
		expect((await banner(frame)).textContent).toContain("deploy@192.168.1.60");
		await waitFor(() =>
			expect(serverCalls(api.home).length).toBeGreaterThan(homes),
		);
		expect(within(frame).queryByRole("row", { name: "deploy.sh" })).toBeNull();
	});
});

describe("a server's places", () => {
	it("link to the server they are of, and to its session", async () => {
		for (const extra of ["", `&session=${SESSION}`]) {
			const view = await open(`/files?server=${SRV}${extra}`, "phone");
			const places = await within(view.frame).findByRole("list", {
				name: "Places",
			});
			const link = await within(places).findByRole("link", {
				name: /web-02 \(\/\)/,
			});
			expect(link.getAttribute("href")).toBe(
				`/files?server=${SRV}&path=%2F${extra}`,
			);
			view.unmount();
		}
	});
});

describe("small truths", () => {
	it("a folder whose names cannot be shown does not call itself empty", async () => {
		api.list.mockImplementation(async (input: { path: string } & Where) => ({
			...(await remote.calls.list(input)),
			entries: [],
			skipped: 2,
		}));
		const { frame } = await open(serverHref());
		expect(
			await within(frame).findByText(
				"2 items have names that cannot be shown here.",
			),
		).toBeTruthy();
		expect(within(frame).queryByText("This folder is empty")).toBeNull();
	});

	it("tells a watching device that the files are on the server, not in a machine", async () => {
		api.sessions.mockResolvedValue([session(false)]);
		const { frame } = await openServer(serverHref(ROOT, `&session=${SESSION}`));
		const note = within(await banner(frame)).getByRole("status");
		expect(note.getAttribute("title")).toContain("on the server");
	});

	it("goes on by the server itself for what still runs when the session ends", async () => {
		const user = userEvent.setup();
		const view = await openServer(serverHref(ROOT, `&session=${SESSION}`));
		let done = () => {};
		const held = new Promise<void>((resolve) => {
			done = resolve;
		});
		api.remove.mockImplementation(() => held);
		for (let n = 1; n <= 8; n++)
			remote.nodes.set(`${ROOT}/log${n}`, { type: "file", content: "x" });
		await act(() => view.queryClient.refetchQueries({ queryKey: ["files"] }));
		for (let n = 1; n <= 8; n++)
			await user.click(
				await within(view.frame).findByRole("checkbox", {
					name: `Select log${n}`,
				}),
			);
		await user.click(
			within(
				within(view.frame).getByRole("toolbar", { name: "Selected items" }),
			).getByRole("button", { name: /Delete/ }),
		);
		await user.click(
			within(await screen.findByRole("dialog")).getByRole("button", {
				name: /^Delete/,
			}),
		);
		await waitFor(() => expect(api.remove).toHaveBeenCalled());
		const before = api.remove.mock.calls.length;
		expect(before).toBeLessThan(8);
		const strip = await banner(view.frame);
		act(() => view.queryClient.setQueryData(sessionsKey, []));
		// opened from no session any more: nothing is left to go to
		await waitFor(() =>
			expect(within(strip).getAllByRole("button")).toHaveLength(1),
		);
		done();
		await waitFor(() => expect(api.remove).toHaveBeenCalledTimes(8));
		for (const [input] of api.remove.mock.calls.slice(before)) {
			expect(input).toHaveProperty("server", SRV);
			expect(input).not.toHaveProperty("session");
		}
	});

	it("'Try again' also asks for the home folder that failed with the listing", async () => {
		const gone = () => trpcError("web-02 cannot be reached", "UNAVAILABLE");
		const answer = api.home.getMockImplementation();
		api.home.mockRejectedValue(gone());
		api.list.mockRejectedValue(gone());
		const user = userEvent.setup();
		const { frame } = await open(serverHref());
		await within(frame).findByText("Cannot show this folder");
		api.home.mockImplementation(answer as NonNullable<typeof answer>);
		api.list.mockImplementation((input: { path: string } & Where) =>
			remote.calls.list(input),
		);
		const homes = serverCalls(api.home).length;
		await user.click(within(frame).getByRole("button", { name: "Try again" }));
		await within(frame).findByRole("row", { name: "deploy.sh" });
		expect(serverCalls(api.home).length).toBe(homes + 1);
	});

	const refocus = () =>
		act(async () => {
			focusManager.setFocused(false);
			focusManager.setFocused(true);
			await new Promise((resolve) => setTimeout(resolve, 20));
			focusManager.setFocused(undefined);
		});

	it("never asks a server by itself when the tab gets the focus; 'Refresh' reads again", async () => {
		const user = userEvent.setup();
		const { frame } = await openServer();
		const lists = () => serverCalls(api.list).length;
		const before = lists();
		const homes = serverCalls(api.home).length;
		await refocus();
		expect(lists()).toBe(before);
		expect(serverCalls(api.home).length).toBe(homes);
		await user.click(within(frame).getByRole("button", { name: "Refresh" }));
		await waitFor(() => expect(lists()).toBeGreaterThan(before));
	});

	it("'Refresh' asks again for a home folder that failed alone", async () => {
		api.home.mockRejectedValue(
			trpcError("The connection to web-02 is closed", "UNAVAILABLE"),
		);
		const user = userEvent.setup();
		const { frame } = await openServer();
		await waitFor(() => expect(serverCalls(api.home)).not.toEqual([]));
		const homes = serverCalls(api.home).length;
		await user.click(within(frame).getByRole("button", { name: "Refresh" }));
		await waitFor(() =>
			expect(serverCalls(api.home).length).toBeGreaterThan(homes),
		);
	});

	it("opened at a folder, a server that refuses is signed in to once: the home folder waits for the folder", async () => {
		const refused = () => trpcError("web-02 refused neod's key", "UNAVAILABLE");
		api.home.mockRejectedValue(refused());
		api.list.mockRejectedValue(refused());
		const { frame } = await open(serverHref());
		await within(frame).findAllByText(/web-02 refused neod's key/);
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect([
			serverCalls(api.list).length,
			serverCalls(api.home).length,
		]).toEqual([1, 0]);
	});

	it.each([
		"web-02 did not answer in time",
		"web-02 sent an answer neod does not accept",
	])(
		"a folder on screen that fails by itself (%s) does not fail the home folder",
		async (sentence) => {
			api.list.mockRejectedValue(trpcError(sentence, "UNAVAILABLE"));
			const { frame } = await open(serverHref());
			await within(frame).findAllByText(new RegExp(sentence));
			await waitFor(() => expect(serverCalls(api.home)).not.toEqual([]));
		},
	);

	it("the home folder is read once the folder on screen has answered", async () => {
		let answer: () => void = () => {};
		const listing = api.list.getMockImplementation() as NonNullable<
			ReturnType<typeof api.list.getMockImplementation>
		>;
		api.list.mockImplementationOnce(
			(input: unknown) =>
				new Promise((resolve) => {
					answer = () => resolve(listing(input as never));
				}),
		);
		const { frame } = await open(serverHref());
		await waitFor(() => expect(serverCalls(api.list)).toHaveLength(1));
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(serverCalls(api.home)).toEqual([]);
		answer();
		await within(frame).findByRole("row", { name: "deploy.sh" });
		await waitFor(() => expect(serverCalls(api.home)).not.toEqual([]));
	});

	it("a click on a server lists its home folder alone: the tree waits to be unfolded", async () => {
		const user = userEvent.setup();
		const { frame } = await openServer();
		const paths = () => [
			...new Set(
				serverCalls(api.list).map(([i]) => (i as { path: string }).path),
			),
		];
		expect(paths()).toEqual([ROOT]);
		const tree = within(frame).getByRole("tree", { name: "Folders" });
		await user.click(within(tree).getByRole("button", { name: "Expand /" }));
		await waitFor(() => expect(paths().sort()).toEqual(["/", "/home", ROOT]));
	});

	it("a restored server window signs in only once it is looked at", async () => {
		const hidden = vi
			.spyOn(document, "visibilityState", "get")
			.mockReturnValue("hidden");
		onTestFinished(() => hidden.mockRestore());
		const { frame } = await open(serverHref());
		await waitFor(() => expect(api.servers).toHaveBeenCalled());
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(serverCalls(api.home)).toEqual([]);
		expect(serverCalls(api.list)).toEqual([]);
		hidden.mockReturnValue("visible");
		act(() => {
			document.dispatchEvent(new Event("visibilitychange"));
		});
		await within(frame).findByRole("row", { name: "deploy.sh" });
	});

	it("'Try again' of a server that still refuses asks for the folder alone", async () => {
		const gone = () => trpcError("web-02 refused neod's key", "UNAVAILABLE");
		api.home.mockRejectedValue(gone());
		api.list.mockRejectedValue(gone());
		const user = userEvent.setup();
		const { frame } = await open(serverHref());
		await within(frame).findByText("Cannot show this folder");
		const homes = serverCalls(api.home).length;
		const lists = serverCalls(api.list).length;
		await user.click(within(frame).getByRole("button", { name: "Try again" }));
		await waitFor(() => expect(serverCalls(api.list).length).toBe(lists + 1));
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(serverCalls(api.home).length).toBe(homes);
	});

	it("showing the tree of a server that refuses by now asks for one folder", async () => {
		const user = userEvent.setup();
		const { frame } = await open(serverHref(), "phone");
		const showTree = async () => {
			await user.click(
				await within(frame).findByRole("button", { name: "More actions" }),
			);
			await user.click(
				await screen.findByRole("button", { name: "Folder tree" }),
			);
			const sheet = await screen.findByRole("dialog", { name: "Folder tree" });
			return within(sheet).findByRole("tree", { name: "Folders" });
		};
		const tree = await showTree();
		await within(tree).findByRole("treeitem", { name: /^user/ });
		await user.keyboard("{Escape}");
		await waitFor(() =>
			expect(screen.queryByRole("dialog", { name: "Folder tree" })).toBeNull(),
		);
		api.list.mockClear();
		api.list.mockRejectedValue(
			trpcError("web-02 refused neod's key", "UNAVAILABLE"),
		);
		await showTree();
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(serverCalls(api.list)).toHaveLength(1);
	});

	it("this server's tree, shown again on the phone, keeps what was folded", async () => {
		const user = userEvent.setup();
		const { frame } = await open(
			`/files?path=${encodeURIComponent(`${ROOT}/docs`)}`,
			"phone",
		);
		const showTree = async () => {
			await user.click(
				await within(frame).findByRole("button", { name: "More actions" }),
			);
			await user.click(
				await screen.findByRole("button", { name: "Folder tree" }),
			);
			const sheet = await screen.findByRole("dialog", { name: "Folder tree" });
			return within(sheet).findByRole("tree", { name: "Folders" });
		};
		let tree = await showTree();
		await user.click(
			await within(tree).findByRole("button", { name: "Collapse home" }),
		);
		await user.keyboard("{Escape}");
		await waitFor(() =>
			expect(screen.queryByRole("dialog", { name: "Folder tree" })).toBeNull(),
		);
		tree = await showTree();
		expect(
			within(tree).getByRole("button", { name: "Expand home" }),
		).toBeTruthy();
	});

	const refusedKey = () =>
		trpcError("web-02 refused neod's key", "UNAVAILABLE");

	it("asks nothing again on focus after a file that was opened met a refused key", async () => {
		const user = userEvent.setup();
		const { frame } = await openServer();
		api.read.mockRejectedValue(refusedKey());
		await user.dblClick(within(frame).getByRole("row", { name: "deploy.sh" }));
		await within(frame).findByText("Cannot open this file");
		await user.click(
			within(frame).getByRole("button", { name: "Close the editor" }),
		);
		await within(frame).findByRole("row", { name: "deploy.sh" });
		const lists = serverCalls(api.list).length;
		const homes = serverCalls(api.home).length;
		await refocus();
		expect(serverCalls(api.list).length).toBe(lists);
		expect(serverCalls(api.home).length).toBe(homes);
	});

	it("asks nothing again on focus after a change met a refused key", async () => {
		const user = userEvent.setup();
		const { frame } = await openServer();
		api.rename.mockRejectedValue(refusedKey());
		await user.click(
			within(frame).getByRole("button", { name: "Actions for deploy.sh" }),
		);
		await user.click(await screen.findByRole("menuitem", { name: /Rename/ }));
		const dialog = await screen.findByRole("dialog", { name: "Rename" });
		await user.type(within(dialog).getByLabelText("New name"), "x");
		await user.click(within(dialog).getByRole("button", { name: "Rename" }));
		await within(dialog).findByText("web-02 refused neod's key");
		await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
		const lists = serverCalls(api.list).length;
		await refocus();
		expect(serverCalls(api.list).length).toBe(lists);
	});
});

describe("a refused key stops what is queued", () => {
	const eight = () =>
		Array.from(
			{ length: 8 },
			(_, i) => new File(["x"], `up-${i}.txt`, { type: "text/plain" }),
		);
	const refused = () => trpcError("web-02 refused neod's key", "UNAVAILABLE");
	const notThere = () => trpcError("Not found", "NOT_FOUND");
	const uploads = (frame: HTMLElement) =>
		within(frame).findByRole("region", { name: "Uploads" });

	it("tries no more than the two uploads on their way, says it once, and 'Try again' sends all", async () => {
		const user = userEvent.setup();
		const { frame } = await openServer();
		api.stat.mockRejectedValue(refused());
		await user.upload(within(frame).getByTestId("fb-picker"), eight());
		const tray = await uploads(frame);
		await within(tray).findByRole("button", { name: "Try again" });
		await waitFor(() =>
			expect(within(tray).getAllByText("Not uploaded")).toHaveLength(8),
		);
		expect(api.stat.mock.calls.length).toBeLessThanOrEqual(2);
		expect(within(tray).getAllByText("web-02 refused neod's key")).toHaveLength(
			1,
		);
		expect(
			within(tray).getAllByRole("button", { name: "Try again" }),
		).toHaveLength(1);
		expect(api.send).not.toHaveBeenCalled();

		api.stat.mockRejectedValue(notThere());
		api.send.mockResolvedValue(undefined);
		await user.click(within(tray).getByRole("button", { name: "Try again" }));
		await waitFor(() => expect(api.send).toHaveBeenCalledTimes(8));
	});

	it("stops the queue when the upload itself is refused", async () => {
		const user = userEvent.setup();
		const { frame } = await openServer();
		api.stat.mockRejectedValue(notThere());
		api.send.mockRejectedValue(
			new UploadError("web-02 refused neod's key", 503),
		);
		await user.upload(within(frame).getByTestId("fb-picker"), eight());
		const tray = await uploads(frame);
		await waitFor(() =>
			expect(within(tray).getAllByText("Not uploaded")).toHaveLength(8),
		);
		expect(api.send.mock.calls.length).toBeLessThanOrEqual(2);
	});

	it("goes on when neod is only busy", async () => {
		const user = userEvent.setup();
		const { frame } = await openServer();
		api.stat.mockRejectedValue(
			trpcError("web-02 is busy; try again in a moment", "UNAVAILABLE"),
		);
		await user.upload(within(frame).getByTestId("fb-picker"), eight());
		await waitFor(() => expect(api.stat).toHaveBeenCalledTimes(8));
	});

	it("stops a batch delete at once and offers the rest again", async () => {
		const names = ["one", "two", "three", "four", "five", "six"];
		for (const name of names)
			remote.nodes.set(`${ROOT}/${name}`, { type: "file", content: name });
		const user = userEvent.setup();
		const { frame } = await openServer();
		api.remove.mockRejectedValue(refused());
		for (const name of names)
			await user.click(
				within(frame).getByRole("checkbox", { name: `Select ${name}` }),
			);
		await user.click(within(frame).getByRole("button", { name: "Delete" }));
		const dialog = await screen.findByRole("dialog", {
			name: "Delete 6 items?",
		});
		await user.click(
			within(dialog).getByRole("button", { name: "Delete 6 items" }),
		);
		await within(dialog).findByRole("button", { name: "Try again" });
		// a paragraph holds text only, no list, box or other paragraph
		expect(dialog.querySelectorAll("p p, p ul, p div")).toHaveLength(0);
		// the three on their way at once share one sign-in
		expect(api.remove.mock.calls.length).toBeLessThanOrEqual(3);
		expect(
			within(dialog).getAllByText(/web-02 refused neod's key/),
		).toHaveLength(1);

		api.remove.mockImplementation(
			(input: { path: string; recursive: boolean }) =>
				remote.calls.remove(input),
		);
		await user.click(within(dialog).getByRole("button", { name: "Try again" }));
		await waitFor(() =>
			expect(names.some((n) => remote.nodes.has(`${ROOT}/${n}`))).toBe(false),
		);
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
	});
});

describe("a machine and a server of the same name", () => {
	it("do not share a listing, a file's text or a cache entry with each other or the host", async () => {
		api.sessions.mockResolvedValue([
			{ ...session(true), target: "web-02", name: "web-02" },
		]);
		const user = userEvent.setup();
		const { queryClient, frame } = await open(
			`/files?target=web-02&session=${SESSION}&path=${encodeURIComponent(ROOT)}`,
		);
		await within(frame).findByRole("row", { name: "deploy.sh" });
		await user.click(
			within(await nav(frame, "Servers")).getByRole("button", {
				name: "web-02",
			}),
		);
		await waitFor(async () =>
			expect((await banner(frame)).textContent).toContain("over SFTP"),
		);
		await within(frame).findByRole("row", { name: "deploy.sh" });
		await type(frame, user, "deploy.sh", "x");
		const keys = queryClient
			.getQueryCache()
			.findAll({ queryKey: ["files"] })
			.map((q) => JSON.stringify(q.queryKey));
		const account = "user@192.168.1.50:22";
		expect(keys).toContain(
			JSON.stringify(["files", "machine", MACHINE, "list", "user", ROOT]),
		);
		expect(keys).toContain(
			JSON.stringify(["files", "server", SRV, "list", account, ROOT]),
		);
		expect(keys).toContain(
			JSON.stringify(["files", "server", SRV, "read", `${ROOT}/deploy.sh`]),
		);
		// nothing of either sits where the host's answers are kept
		expect(keys).not.toContain(JSON.stringify(["files", "list", ROOT]));
		expect(keys).not.toContain(
			JSON.stringify(["files", "read", `${ROOT}/deploy.sh`]),
		);
		expect(HOME).toBe(ROOT);
	});
});
