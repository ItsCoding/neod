import {
	type FilesMachineView,
	type Machine,
	refusalMessage,
	type TerminalSession,
} from "@neo/shared";
import {
	focusManager,
	onlineManager,
	QueryClient,
	QueryClientProvider,
} from "@tanstack/react-query";
import {
	act,
	fireEvent,
	renderHook,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { TRPCClientError } from "@trpc/client";
import type { ReactNode } from "react";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	onTestFinished,
	vi,
} from "vitest";
import { axe } from "vitest-axe";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { machinesKey } from "@/features/machines/queries";
import { detailOf, machine } from "@/features/machines/test-fixtures";
import { deviceId } from "@/features/terminal/device";
import { sessionsKey } from "@/features/terminal/queries";
import { matchPage } from "@/pages";
import { trpcError } from "@/test/errors";
import { renderNative } from "@/test/render-native";
import { useFilesApi } from "./client";
import { exportRefusal } from "./machines/MachineDiskPlace";
import { focusRowNext, takeRowFocus } from "./machines/queries";
import { machineQuestion } from "./outside";
import { downloadUrl, previewUrl } from "./paths";
import { type Heard, noteAnswered, noteRefusal } from "./server-heard";
import { FilesTargetProvider } from "./target";
import { registerTerminalCd } from "./terminal-bridge";
import { createFakeFs } from "./test-fixtures";
import { UploadError } from "./upload";

/**
 * Machines and disks in Files: the group in the sidebar, a machine's files opened by its UUID, what stands there while they
 * cannot be shown, what stays when the machine changes under open files, the question before a change outside its home
 * folder, and the page of a disk.
 */

const WEB = "1f0e9b2a-4c3d-4e5f-8a9b-0c1d2e3f4a5b";
const OLD = "2a1f0c3b-5d4e-4f6a-9b0c-1d2e3f4a5b6c";
const SESSION = "k3j2h1a9b0";
const DEV = "/home/dev";

const api = vi.hoisted(() => ({
	// files
	machine: vi.fn(),
	home: vi.fn(),
	list: vi.fn(),
	stat: vi.fn(),
	info: vi.fn(),
	count: vi.fn(),
	read: vi.fn(),
	placeInfo: vi.fn(),
	save: vi.fn(),
	create: vi.fn(),
	rename: vi.fn(),
	copy: vi.fn(),
	remove: vi.fn(),
	extract: vi.fn(),
	archivePrepare: vi.fn(),
	send: vi.fn(),
	share: vi.fn(),
	// machines
	machines: vi.fn(),
	get: vi.fn(),
	power: vi.fn(),
	snapshots: vi.fn(),
	export: vi.fn(),
	exports: vi.fn(),
	access: vi.fn(),
	sessions: vi.fn(),
	boxes: vi.fn(),
	levels: vi.fn(),
}));

vi.mock("@/features/access/useAccess", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/features/access/useAccess")>()),
	useAccess: () => api.levels() ?? null,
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
		machines: {
			list: { query: api.machines },
			watch: { subscribe: () => ({ unsubscribe: vi.fn() }) },
			get: { query: api.get },
			power: { mutate: api.power },
			snapshots: { list: { query: api.snapshots } },
			export: { mutate: api.export },
			exports: { list: { query: api.exports } },
			terminal: { status: { query: api.access } },
		},
		boxes: {
			list: { query: api.boxes },
			watch: { subscribe: () => ({ unsubscribe: vi.fn() }) },
		},
		drop: {
			settings: {
				get: {
					query: async () => ({
						publicHostname: "drop.example.com",
						defaultExpiryDays: 7,
					}),
				},
			},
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
			placeInfo: { mutate: api.placeInfo },
			save: { mutate: api.save },
			create: { mutate: api.create },
			rename: { mutate: api.rename },
			copy: { mutate: api.copy },
			remove: { mutate: api.remove },
			extract: { mutate: api.extract },
			archivePrepare: { mutate: api.archivePrepare },
		},
	},
}));

const FEATURES = [
	"home",
	"terminal",
	"terminal.vms",
	"machines",
	"machines.export",
	"settings",
] as const;

const fake = createFakeFs();
const host = createFakeFs();

const row = (name: string, id: string, more: Partial<Machine> = {}): Machine =>
	machine({ name, id, state: "running", ip: "192.168.1.21", ...more });
const webRow = (more: Partial<Machine> = {}) => row("vm-web", WEB, more);
const oldRow = (more: Partial<Machine> = {}) =>
	row("vm-old", OLD, { state: "stopped", ip: null, ...more });

const view = (more: Partial<FilesMachineView> = {}): FilesMachineView => ({
	id: WEB,
	name: "vm-web",
	box: "local",
	address: "192.168.1.21",
	user: "dev",
	state: "ready",
	text: null,
	...more,
});

const disk = (target: string, more: Record<string, unknown> = {}) => ({
	target,
	capacityBytes: target === "vda" ? 40e9 : 80e9,
	allocationBytes: 12e9,
	format: "qcow2",
	path: `/var/lib/neo/images/vm-web-${target}.qcow2`,
	pool: "neo-vms",
	volume: `vm-web-${target}.qcow2`,
	readonly: false,
	bus: "virtio",
	...more,
});
const detail = (more: Record<string, unknown> = {}, base = webRow()) => ({
	...detailOf(base),
	disks: [disk("vda"), disk("vdb")],
	...more,
});

const session = (
	controller: "here" | "elsewhere" | null = "here",
): TerminalSession => ({
	id: SESSION,
	name: "build",
	target: "vm-web",
	user: "dev",
	cwd: DEV,
	createdAt: 1,
	lastActivityAt: 1,
	paneCommand: null,
	scrollbackLines: 5000,
	state: "running",
	controller: controller
		? {
				device: {
					id: controller === "here" ? deviceId() : "another-device",
					label: "Desktop",
					kind: "desktop",
				},
				attachedAt: 1,
				lastSeenAt: 1,
			}
		: null,
	mirrors: [],
});

type Where = { machine?: string };

beforeEach(() => {
	vi.clearAllMocks();
	localStorage.clear();
	fake.seed();
	host.seed();
	fake.nodes.set(DEV, { type: "dir" });
	fake.nodes.set(`${DEV}/deploy.sh`, { type: "file", content: "echo hi\n" });
	fake.nodes.set(`${DEV}/other.sh`, { type: "file", content: "echo two\n" });
	fake.nodes.set(`${DEV}/logs`, { type: "dir" });
	fake.nodes.set("/etc", { type: "dir" });
	fake.nodes.set("/etc/hosts", { type: "file", content: "x" });
	const fsOf = (where?: Where) => (where?.machine ? fake : host);
	api.levels.mockReturnValue(undefined);
	api.machine.mockResolvedValue(view());
	api.home.mockImplementation(async (where?: Where) =>
		where?.machine
			? {
					home: DEV,
					user: "dev",
					maxUploadBytes: 1_000_000,
					machine: "vm-web",
					places: [
						{
							id: "home",
							label: "Home",
							path: DEV,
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
				}
			: host.home(),
	);
	api.list.mockImplementation((input: { path: string } & Where) =>
		fsOf(input).calls.list(input),
	);
	api.stat.mockImplementation((input: { path: string } & Where) =>
		fsOf(input).calls.stat(input),
	);
	api.read.mockImplementation(async () => ({
		kind: "text",
		content: "echo hi\n",
		token: "1:8",
		size: 8,
		mtime: 1,
		mode: 0o644,
	}));
	api.save.mockResolvedValue({ token: "2:9" });
	api.rename.mockImplementation(fake.calls.rename);
	api.remove.mockImplementation(fake.calls.remove);
	api.machines.mockResolvedValue([webRow(), oldRow()]);
	api.get.mockResolvedValue(detail());
	api.power.mockResolvedValue({ ok: true });
	api.snapshots.mockResolvedValue([]);
	api.exports.mockResolvedValue([]);
	api.access.mockResolvedValue({ enrolled: true, user: "dev", tmux: true });
	api.sessions.mockResolvedValue([session()]);
	api.boxes.mockResolvedValue([{ id: "local", name: "neo-host" }]);
	api.send.mockReturnValue(new Promise(() => {}));
});
afterEach(() => {
	focusManager.setFocused(undefined);
	vi.useRealTimers();
});

const frameOf = () =>
	waitFor(() => {
		const frame = document.querySelector<HTMLElement>(
			'[data-app-frame="files"]',
		);
		if (!frame) throw new Error("no Files frame yet");
		return frame;
	});

const open = async (
	href = "/files?target=vm-web",
	device: "desktop" | "phone" = "desktop",
) => {
	const rendered = renderNative(href, { device, features: FEATURES });
	return { ...rendered, frame: await frameOf() };
};
const openMachine = async (href?: string) => {
	const opened = await open(href);
	await within(opened.frame).findByRole("row", { name: "deploy.sh" });
	return opened;
};
const group = (frame: HTMLElement) =>
	within(frame).findByRole("navigation", { name: "Machines" });
const banner = (frame: HTMLElement) =>
	within(frame).findByRole("region", { name: "Remote files" });
const machineCalls = () => [
	...api.home.mock.calls.filter(([where]) => where !== undefined),
	...api.list.mock.calls.filter(([input]) => (input as Where).machine),
];
const setMachines = (client: QueryClient, list: Machine[]) =>
	act(() => {
		api.machines.mockResolvedValue(list);
		client.setQueryData(machinesKey, list);
	});

describe("every place that copies or decides the target", () => {
	const target = {
		kind: "machine",
		machineId: WEB,
		machine: "vm-web",
		account: "dev",
	} as const;
	const wrapper = ({ children }: { children: ReactNode }) => (
		<QueryClientProvider client={new QueryClient()}>
			<ConfirmProvider>
				<FilesTargetProvider target={target}>{children}</FilesTargetProvider>
			</ConfirmProvider>
		</QueryClientProvider>
	);

	it("every files call names the machine by its UUID and nothing else", async () => {
		const files = renderHook(() => useFilesApi(), { wrapper }).result.current;
		const answered = async () => ({ items: [], users: [] });
		for (const mock of Object.values(api)) mock.mockImplementation(answered);
		const calls = {
			home: [() => files.home(), api.home],
			list: [() => files.list("/a"), api.list],
			stat: [() => files.stat("/a"), api.stat],
			read: [() => files.read("/a"), api.read],
			info: [() => files.info("/a"), api.info],
			count: [() => files.count("/a"), api.count],
			save: [
				() => files.save({ path: "/a", content: "", token: "1:1" }),
				api.save,
			],
			create: [() => files.create("/a", "dir"), api.create],
			rename: [() => files.rename("/a", "/b"), api.rename],
			copy: [() => files.copy("/a", "/b"), api.copy],
			archivePrepare: [
				() => files.archivePrepare("/a", ["b"]),
				api.archivePrepare,
			],
			remove: [() => files.remove("/a", false), api.remove],
			extract: [
				() =>
					files.extract({
						path: "/a.zip",
						target: "here",
						onConflict: "ask",
						removeZip: false,
					}),
				api.extract,
			],
			upload: [
				() =>
					files.upload({
						dir: "/a",
						name: "b",
						overwrite: false,
						file: new Blob(["x"]),
					}),
				api.send,
			],
		} as const;
		for (const [name, [call, mock]] of Object.entries(calls)) {
			await call();
			const input = mock.mock.calls.at(-1)?.[0] as Record<string, unknown>;
			const where = (name === "upload" ? input.where : input) as Record<
				string,
				unknown
			>;
			expect([name, where.machine]).toEqual([name, WEB]);
			for (const other of ["session", "device", "server"])
				expect([name, other in where]).toEqual([name, false]);
		}
		// A call that is added must be listed above. `placeInfo` is about this server's files only and takes no place: the
		// browser does not call it for a machine (the tests of the question before a change).
		const others = [
			"placeInfo",
			"down",
			"refusals",
			"refusedSince",
			"refused",
			"key",
			"listKey",
			"retry",
		];
		expect(
			Object.entries(files)
				.filter(([, value]) => typeof value === "function")
				.map(([name]) => name)
				.filter((name) => !others.includes(name))
				.sort(),
		).toEqual(Object.keys(calls).sort());
		expect(files.homeKey).toEqual(["files", "machine", WEB, "home", "dev"]);
		expect(files.listKey("/a")).toEqual([
			"files",
			"machine",
			WEB,
			"list",
			"dev",
			"/a",
		]);
		expect(files.where).toEqual({ machine: WEB });
	});

	it("a download, a preview and an upload address carry the machine", async () => {
		const where = { machine: WEB };
		expect(downloadUrl("/a b", where)).toBe(
			`/api/files/download?path=%2Fa%20b&machine=${WEB}`,
		);
		expect(previewUrl("/a.png", where)).toContain(`&machine=${WEB}`);
		const urls: string[] = [];
		vi.stubGlobal(
			"XMLHttpRequest",
			class {
				upload = {};
				open(_method: string, url: string) {
					urls.push(url);
				}
				setRequestHeader() {}
				send() {}
			},
		);
		const { sendUpload } =
			await vi.importActual<typeof import("./upload")>("./upload");
		void sendUpload({
			dir: "/a",
			name: "b",
			overwrite: false,
			file: new Blob(["x"]),
			where,
		});
		vi.unstubAllGlobals();
		const query = new URLSearchParams(urls[0]?.split("?")[1]);
		expect(query.get("machine")).toBe(WEB);
		for (const other of ["session", "device", "server"])
			expect(query.has(other)).toBe(false);
	});

	it("a share link names the machine", async () => {
		api.share.mockReturnValue(new Promise(() => {}));
		const user = userEvent.setup();
		const { frame } = await openMachine();
		await user.click(
			within(frame).getByRole("button", { name: "Actions for deploy.sh" }),
		);
		await user.click(screen.getByRole("menuitem", { name: "Share link" }));
		const dialog = await screen.findByRole("dialog", { name: "Share link" });
		await user.click(within(dialog).getByRole("button", { name: "Make link" }));
		await waitFor(() => expect(api.share).toHaveBeenCalled());
		const sent = api.share.mock.calls[0]?.[0];
		expect(sent).toMatchObject({ path: `${DEV}/deploy.sh`, machine: WEB });
		expect(sent.server).toBeUndefined();
		expect(sent.session).toBeUndefined();
	});
});

describe("the group Machines", () => {
	it("lists the machines by name with their state, and asks none of them anything", async () => {
		api.machines.mockResolvedValue([webRow({ color: "#a1b2c3" }), oldRow()]);
		const { frame } = await open("/files");
		const machines = await group(frame);
		const [head, ...buttons] = within(machines).getAllByRole("button");
		expect(head?.getAttribute("aria-expanded")).toBe("true");
		expect(machines.querySelector(".fg-count")?.textContent).toBe("2");
		expect(
			buttons.map((b) => b.getAttribute("aria-label") ?? b.textContent),
		).toEqual(["Disks of vm-old", "vm-oldOff", "Disks of vm-web", "vm-web"]);
		expect(
			buttons[3]
				?.querySelector<HTMLElement>(".bx-dot")
				?.style.getPropertyValue("--c-dark"),
		).toBe("#a1b2c3");
		// nothing was tried, so nothing says a machine does not answer
		expect(within(machines).queryByText("Not responding")).toBeNull();
		expect(api.machine).not.toHaveBeenCalled();
		expect(api.get).not.toHaveBeenCalled();
	});

	it("is not there where machines are hidden or have no terminals, and nothing is asked", async () => {
		api.levels.mockReturnValue({
			levels: { machines: "hidden" },
			network: "internet",
		});
		const { frame } = await open("/files");
		await within(frame).findByRole("row", { name: "notes.txt" });
		expect(
			within(frame).queryByRole("navigation", { name: "Machines" }),
		).toBeNull();
		expect(api.machines).not.toHaveBeenCalled();
	});

	it("is not there without the terminals of machines", async () => {
		renderNative("/files", {
			device: "desktop",
			features: ["home", "machines", "terminal"],
		});
		const frame = await frameOf();
		await within(frame).findByRole("row", { name: "notes.txt" });
		expect(
			within(frame).queryByRole("navigation", { name: "Machines" }),
		).toBeNull();
	});

	it("sits open for ten minutes, is refocused, hovered and folded without one call to a machine", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
		const { frame } = await open("/files");
		const machines = await group(frame);
		await user.hover(within(machines).getByRole("button", { name: "vm-web" }));
		await user.hover(
			within(machines).getByRole("button", { name: "Disks of vm-web" }),
		);
		await act(() => vi.advanceTimersByTimeAsync(10 * 60_000));
		act(() => {
			focusManager.setFocused(false);
			focusManager.setFocused(true);
			onlineManager.setOnline(false);
			onlineManager.setOnline(true);
		});
		const head = () =>
			within(machines).getByRole("button", { name: /^Machines/ });
		await user.click(head());
		await act(() => vi.advanceTimersByTimeAsync(60_000));
		// unfolded again: the choice is kept for the page
		await user.click(head());
		expect(api.machine).not.toHaveBeenCalled();
		expect(api.get).not.toHaveBeenCalled();
		expect(machineCalls()).toEqual([]);
	});

	it("one click is three sign-ins: the state, the home folder and its listing; coming back to the tab is none", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
		const { frame } = await open("/files");
		await user.click(
			within(await group(frame)).getByRole("button", { name: "vm-web" }),
		);
		await within(frame).findByRole("row", { name: "deploy.sh" });
		const signIns = () => [api.machine.mock.calls.length, ...listedPaths()];
		const listedPaths = () =>
			machineCalls().map(([input]) => (input as { path?: string }).path ?? "~");
		expect(signIns()).toEqual([1, "~", DEV]);
		// long enough for every listing to be stale by the clock
		await act(() => vi.advanceTimersByTimeAsync(5 * 60_000));
		await act(async () => {
			focusManager.setFocused(false);
			focusManager.setFocused(true);
			onlineManager.setOnline(false);
			onlineManager.setOnline(true);
			await vi.advanceTimersByTimeAsync(1_000);
		});
		expect(signIns()).toEqual([1, "~", DEV]);
		expect(
			within(await group(frame))
				.getByRole("button", { name: "vm-web" })
				.getAttribute("aria-current"),
		).toBe("true");
		for (const [input] of machineCalls())
			expect(input).toMatchObject({ machine: WEB });
	});

	it("lists a folder of the tree only once the tree is unfolded", async () => {
		const user = userEvent.setup();
		const { frame } = await openMachine();
		const tree = within(frame).getByRole("tree", { name: "Folders" });
		const paths = () =>
			api.list.mock.calls
				.filter(([input]) => (input as Where).machine)
				.map(([input]) => (input as { path: string }).path);
		expect(paths()).toEqual([DEV]);
		await user.click(within(tree).getByRole("button", { name: "Expand /" }));
		await within(tree).findByRole("treeitem", { name: /etc/ });
		// the way to the folder on screen unfolds with it
		await waitFor(() =>
			expect([...new Set(paths())].sort()).toEqual(["/", "/home", DEV]),
		);
		await user.click(within(tree).getByRole("button", { name: "Collapse /" }));
		expect(within(tree).queryByRole("treeitem", { name: /etc/ })).toBeNull();
	});

	it("a restored window signs in only once it is looked at", async () => {
		const hidden = vi
			.spyOn(document, "visibilityState", "get")
			.mockReturnValue("hidden");
		onTestFinished(() => hidden.mockRestore());
		const { frame } = await open();
		await within(frame).findByRole("navigation", { name: "Machines" });
		expect(api.machine).not.toHaveBeenCalled();
		hidden.mockReturnValue("visible");
		act(() => {
			document.dispatchEvent(new Event("visibilitychange"));
		});
		await within(frame).findByRole("row", { name: "deploy.sh" });
		expect(api.machine).toHaveBeenCalledTimes(1);
	});

	it("marks a machine that neod tried and got no answer from", async () => {
		api.machine.mockResolvedValue(view({ state: "unreachable" }));
		const user = userEvent.setup();
		const { frame, queryClient } = await open("/files");
		await user.click(
			within(await group(frame)).getByRole("button", { name: "vm-web" }),
		);
		await within(frame).findByRole("heading", {
			name: "vm-web does not answer",
		});
		const webButton = async () =>
			within(await group(frame)).getByRole("button", { name: /^vm-web/ });
		await waitFor(async () =>
			expect((await webButton()).textContent).toContain("Not responding"),
		);
		// another address is another try's worth: the mark goes
		api.machine.mockReturnValue(new Promise(() => {}));
		setMachines(queryClient, [webRow({ ip: "192.168.1.30" }), oldRow()]);
		await waitFor(async () =>
			expect((await webButton()).textContent).not.toContain("Not responding"),
		);
	});

	it("goes by the keyboard: up and down over the rows, right and left fold the disks", async () => {
		const user = userEvent.setup();
		const { frame } = await open("/files");
		const machines = await group(frame);
		const button = (name: string | RegExp) =>
			within(machines).getByRole("button", { name });
		act(() => button(/^vm-old/).focus());
		await user.keyboard("{ArrowDown}");
		expect(document.activeElement).toBe(button("vm-web"));
		expect(api.get).not.toHaveBeenCalled();
		await user.keyboard("{ArrowRight}");
		expect(button("Disks of vm-web").getAttribute("aria-expanded")).toBe(
			"true",
		);
		await within(machines).findByRole("button", { name: /^vda/ });
		await user.keyboard("{ArrowDown}");
		expect(document.activeElement).toBe(button(/^vda/));
		await user.keyboard("{ArrowLeft}");
		expect(document.activeElement).toBe(button("vm-web"));
		await user.keyboard("{ArrowLeft}");
		expect(button("Disks of vm-web").getAttribute("aria-expanded")).toBe(
			"false",
		);
		const found = await axe(machines, {
			rules: { region: { enabled: false } },
		});
		expect(found.violations).toEqual([]);
	});

	it("is on the phone's list, with the account and the address", async () => {
		const user = userEvent.setup();
		const { frame } = await open("/files", "phone");
		const list = await within(frame).findByRole("list", { name: "Machines" });
		await waitFor(() =>
			expect(
				within(list).getByRole("link", { name: /^vm-web/ }).textContent,
			).toContain("dev@192.168.1.21"),
		);
		expect(
			within(list).getByRole("link", { name: /^vm-old/ }).textContent,
		).toContain("Off");
		expect(api.machine).not.toHaveBeenCalled();
		await user.click(within(list).getByRole("link", { name: /^vm-web/ }));
		// straight into its home folder, as drawn
		await within(frame).findByRole("row", { name: "deploy.sh" });
		expect(within(frame).queryByRole("list", { name: "Places" })).toBeNull();
		expect((await banner(frame)).textContent).toContain("vm-web");
		// Back from there is the machine's places, with "/"
		await user.click(
			screen.getByRole("button", { name: /^Back to (?!your files)/ }),
		);
		const places = await within(frame).findByRole("list", { name: "Places" });
		expect(
			within(places).getByRole("link", { name: /^vm-web \(\/\)/ }),
		).toBeTruthy();
		await user.click(within(places).getByRole("link", { name: /^Home/ }));
		await within(frame).findByRole("row", { name: "deploy.sh" });
		expect(api.machine).toHaveBeenCalledTimes(1);
	});
});

describe("a machine that cannot show its files", () => {
	const page = async (
		state: Partial<FilesMachineView>,
		list: Machine[] = [webRow()],
	) => {
		api.machine.mockResolvedValue(view(state));
		api.machines.mockResolvedValue(list);
		const opened = await open();
		await within(opened.frame).findByRole("heading", { level: 3 });
		return opened;
	};
	const stopped = [webRow({ state: "stopped", ip: null })];

	it.each([
		[
			{ state: "off", text: "vm-web is off" },
			stopped,
			"vm-web is off",
			"Files of a machine can be seen only while it runs.",
			["Start machine", "Its disks"],
		],
		[
			{ state: "setup", user: null },
			undefined,
			"Set up access once",
			"neod cannot sign in to vm-web yet.",
			["Open the machine", "Look again", "Its disks"],
		],
		[
			{ state: "starting", text: null },
			undefined,
			"vm-web has no address yet",
			"neod goes on as soon as the machine has an address.",
			[],
		],
		[
			{ state: "notstarted", text: "ssh is not installed on neo-host." },
			undefined,
			"neod could not open the connection",
			"ssh is not installed on neo-host.",
			["Try again", "Open the machine", "Its disks"],
		],
		[
			{ state: "node" },
			undefined,
			"Node.js is not installed in vm-web",
			"The terminal works without it.",
			["Open terminal", "Look again", "Its disks"],
		],
		[
			{ state: "node", text: "The Node.js in vm-web is too old." },
			undefined,
			"Node.js in vm-web cannot be used",
			"The Node.js in vm-web is too old.",
			["Open terminal", "Look again", "Its disks"],
		],
		[
			{ state: "hostkey", text: "Its host key changed." },
			undefined,
			"vm-web is not the machine neod knows",
			"Its host key changed.",
			["Open the machine", "Look again"],
		],
		[
			{ state: "keyrefused" },
			undefined,
			"vm-web refuses neod's key",
			"does not let dev in with neod's key",
			["Open the machine", "Look again"],
		],
		[
			{ state: "unreachable" },
			undefined,
			"vm-web does not answer",
			"cannot be reached over the network",
			["Try again", "Its disks"],
		],
	] as const)("%o", async (state, list, title, text, buttons) => {
		const { frame } = await page(state, list ? [...list] : undefined);
		const state_ = frame.querySelector<HTMLElement>(".fg-state") as HTMLElement;
		expect(within(state_).getByRole("heading").textContent).toBe(title);
		expect(state_.textContent).toContain(text);
		expect(within(state_).getByRole("status").textContent).toBe(title);
		expect(
			within(state_)
				.queryAllByRole("button")
				.map((b) => b.textContent),
		).toEqual([...buttons]);
		// no path bar and no tree, the sidebar and the banner stay
		expect(
			within(frame).queryByRole("navigation", { name: "Path" }),
		).toBeNull();
		expect(
			within(frame).queryByRole("navigation", { name: "Folder tree" }),
		).toBeNull();
		expect(await group(frame)).toBeTruthy();
		expect((await banner(frame)).textContent).toContain("vm-web");
		expect(machineCalls()).toEqual([]);
	});

	it("a machine of a second server that is away says so and offers only its disks", async () => {
		api.boxes.mockResolvedValue([
			{ id: "local", name: "neo-host" },
			{ id: "box2", name: "neo-two" },
		]);
		const { frame } = await page(
			{ state: "away", box: "box2", text: "neo-two is away" },
			[webRow({ box: "box2", offline: true, ip: null, state: "stopped" })],
		);
		expect(
			within(frame).getByRole("heading", { name: "neo-two is away" }),
		).toBeTruthy();
		expect(frame.querySelector(".fg-state")?.textContent).toContain(
			"Its disks are shown again when neo-two is back.",
		);
		await waitFor(async () =>
			expect((await group(frame)).querySelector(".bx-chip")).not.toBeNull(),
		);
	});

	it("'Start machine' is disabled, with the sentence, where machines may only be looked at", async () => {
		api.levels.mockReturnValue({
			levels: { machines: "view", shells: "full", files: "full" },
			network: "tailscale",
		});
		const { frame } = await page(
			{ state: "off", text: "vm-web is off" },
			stopped,
		);
		const start = within(frame).getByRole("button", { name: "Start machine" });
		expect(
			start.getAttribute("disabled") ?? start.getAttribute("aria-disabled"),
		).not.toBeNull();
		expect(frame.textContent).toContain(
			refusalMessage("machines", "tailscale", "view"),
		);
	});

	it("after 'Start machine' the files open once it has an address, with the focus on the banner", async () => {
		const user = userEvent.setup();
		const { frame, queryClient } = await page(
			{ state: "off", text: "vm-web is off" },
			stopped,
		);
		await user.click(
			within(frame).getByRole("button", { name: "Start machine" }),
		);
		expect(api.power).toHaveBeenCalledWith(
			expect.objectContaining({ name: "vm-web", action: "start" }),
		);
		expect(document.activeElement?.classList.contains("fg-state")).toBe(true);
		api.machine.mockResolvedValue(view());
		setMachines(queryClient, [webRow()]);
		await within(frame).findByRole("row", { name: "deploy.sh" });
		await waitFor(async () =>
			expect(document.activeElement).toBe(await banner(frame)),
		);
	});

	it("tries a machine that was started six times and then stops", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
		const { frame, queryClient } = await page(
			{ state: "off", text: "vm-web is off" },
			stopped,
		);
		await user.click(
			within(frame).getByRole("button", { name: "Start machine" }),
		);
		api.machine.mockResolvedValue(view({ state: "unreachable" }));
		setMachines(queryClient, [webRow()]);
		await within(frame).findByRole("heading", {
			name: "vm-web does not answer",
		});
		await act(() => vi.advanceTimersByTimeAsync(5 * 60_000));
		// the first question (off) and six tries
		expect(api.machine).toHaveBeenCalledTimes(7);
		await act(() => vi.advanceTimersByTimeAsync(5 * 60_000));
		expect(api.machine).toHaveBeenCalledTimes(7);
	});

	it("does not try by itself a machine that was not started here", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		await page({ state: "unreachable" });
		await act(() => vi.advanceTimersByTimeAsync(5 * 60_000));
		expect(api.machine).toHaveBeenCalledTimes(1);
	});

	it("'Look again' asks once more, keeps the focus, and opens the files", async () => {
		const user = userEvent.setup();
		const { frame } = await page({ state: "node" });
		await user.click(within(frame).getByRole("button", { name: "Look again" }));
		await waitFor(() => expect(api.machine).toHaveBeenCalledTimes(2));
		expect(document.activeElement?.classList.contains("fg-state")).toBe(true);
		api.machine.mockResolvedValue(view());
		await user.click(within(frame).getByRole("button", { name: "Look again" }));
		await within(frame).findByRole("row", { name: "deploy.sh" });
		expect(api.machine).toHaveBeenCalledTimes(3);
	});

	it("'Back to your files' goes back to this server's files with the focus on the machine's row", async () => {
		const user = userEvent.setup();
		const { frame } = await page({ state: "setup" });
		await user.click(
			within(frame).getByRole("button", { name: "Back to your files" }),
		);
		await within(frame).findByRole("row", { name: "notes.txt" });
		await waitFor(async () =>
			expect(document.activeElement).toBe(
				within(await group(frame)).getByRole("button", { name: "vm-web" }),
			),
		);
	});
});

/**
 * What happens to unsaved text and running uploads while a machine's files are open (the plan's D7): the files stay
 * open in both panes of a split, whatever happens to the machine, its terminal or its name.
 */
describe("open files stay open", () => {
	const href = `/files?target=vm-web&session=${SESSION}&path=${encodeURIComponent(DEV)}&split=${encodeURIComponent(DEV)}`;

	const work = async () => {
		const user = userEvent.setup();
		// a Terminal window of this device that controls the session offers the cd
		onTestFinished(registerTerminalCd(SESSION, () => {}));
		const opened = await open(href);
		const panes = await waitFor(() => {
			const found = [
				...opened.frame.querySelectorAll<HTMLElement>(".fb-split-pane"),
			];
			expect(found).toHaveLength(2);
			return found as [HTMLElement, HTMLElement];
		});
		for (const [pane, name] of [
			[panes[0], "deploy.sh"],
			[panes[1], "other.sh"],
		] as const) {
			await within(pane).findByRole("row", { name });
			await user.upload(
				within(pane).getByTestId("fb-picker"),
				new File(["x"], `${name}.iso`),
			);
			await user.dblClick(within(pane).getByRole("row", { name }));
			await user.type(
				await within(pane).findByLabelText(`Contents of ${name}`),
				"mine",
			);
		}
		await waitFor(() => expect(api.send).toHaveBeenCalledTimes(2));
		const text = () =>
			[
				["deploy.sh", panes[0]],
				["other.sh", panes[1]],
			].map(
				([name, pane]) =>
					(
						within(pane as HTMLElement).getByLabelText(
							`Contents of ${name}`,
						) as HTMLTextAreaElement
					).value,
			);
		const kept = () => {
			for (const value of text()) expect(value).toContain("mine");
			for (const [input] of api.send.mock.calls) {
				expect(input.signal.aborted).toBe(false);
				expect(input.where).toEqual({ machine: WEB });
			}
		};
		const save = async () => {
			api.save.mockClear();
			for (const pane of panes) {
				await user.click(within(pane).getByRole("button", { name: "Save" }));
			}
			await waitFor(() => expect(api.save).toHaveBeenCalledTimes(2));
			for (const [input] of api.save.mock.calls)
				expect(input).toMatchObject({ machine: WEB });
		};
		return { ...opened, user, panes, kept, save };
	};
	const line = async (frame: HTMLElement) => (await banner(frame)).textContent;

	it("the terminal session ends: 'Open terminal' takes the place of the cd, and calls go on", async () => {
		const { frame, queryClient, kept, save } = await work();
		within(frame).getByRole("button", {
			name: "Open this folder in the terminal",
		});
		api.sessions.mockResolvedValue([]);
		act(() => queryClient.setQueryData(sessionsKey, []));
		await within(frame).findByRole("button", { name: "Open terminal" });
		kept();
		await save();
		kept();
	});

	it("the Terminal page was left: nobody is in control, so it is not view only", async () => {
		api.sessions.mockResolvedValue([session("elsewhere")]);
		const { frame, queryClient } = await openMachine(
			`/files?target=vm-web&session=${SESSION}&path=${encodeURIComponent(DEV)}`,
		);
		const create = () =>
			within(frame).getByRole("button", { name: "New" }) as HTMLButtonElement;
		await waitFor(() => expect(create().disabled).toBe(true));
		act(() => queryClient.setQueryData(sessionsKey, [session(null)]));
		await waitFor(() => expect(create().disabled).toBe(false));
	});

	it("the machine stops: the banner says so, a save and an upload fail with why, and work after the start", async () => {
		const failed: ((error: Error) => void)[] = [];
		api.send.mockImplementation(
			() => new Promise((_resolve, reject) => failed.push(reject)),
		);
		const { frame, queryClient, user, panes, kept, save } = await work();
		setMachines(queryClient, [webRow({ state: "stopped" })]);
		await waitFor(async () =>
			expect(await line(frame)).toContain("vm-web is off"),
		);
		kept();
		const off = () => trpcError("vm-web is not running", "UNAVAILABLE");
		api.save.mockRejectedValue(off());
		await user.click(within(panes[0]).getByRole("button", { name: "Save" }));
		await within(frame).findAllByText(/vm-web is not running/);
		act(() => {
			for (const reject of failed) reject(new Error("vm-web is not running"));
		});
		const again = await waitFor(() => {
			const found = within(frame).getAllByRole("button", {
				name: /^(Try again|Retry)/,
			});
			expect(found.length).toBeGreaterThan(0);
			return found;
		});
		// the text is still there; after the start everything goes on
		api.save.mockResolvedValue({ token: "2:9" });
		setMachines(queryClient, [webRow()]);
		await waitFor(async () =>
			expect(await line(frame)).not.toContain("vm-web is off"),
		);
		api.send.mockReturnValue(Promise.resolve());
		const sent = api.send.mock.calls.length;
		await user.click(again[0] as HTMLElement);
		await waitFor(() =>
			expect(api.send.mock.calls.length).toBeGreaterThan(sent),
		);
		await save();
	});

	it.each([
		[
			"is moved to the other server",
			[webRow({ busy: { op: "move" } as Machine["busy"] })],
			"vm-web is being moved",
		],
		["is deleted", [] as Machine[], "vm-web was deleted"],
	])("the machine %s", async (_what, list, said) => {
		const { frame, queryClient, kept } = await work();
		setMachines(queryClient, list);
		await waitFor(async () => expect(await line(frame)).toContain(said));
		kept();
		expect(api.machine).toHaveBeenCalledTimes(1);
		// a deleted machine has no terminal to open
		if (list.length === 0)
			expect(
				within(frame).queryByRole("button", { name: "Open terminal" }),
			).toBeNull();
	});

	it("access is taken away: the next call says so, the text and a file on its way stay", async () => {
		const { frame, user, panes, kept } = await work();
		api.save.mockRejectedValue(
			trpcError("vm-web has no terminal access set up", "CONFLICT"),
		);
		await user.click(within(panes[0]).getByRole("button", { name: "Save" }));
		await within(frame).findAllByText(/has no terminal access set up/);
		kept();
	});

	it("a new title changes nothing; a new name is taken by the banner", async () => {
		const { frame, queryClient, kept, save } = await work();
		const before = await line(frame);
		setMachines(queryClient, [webRow({ title: "Web server" })]);
		expect(await line(frame)).toBe(before);
		kept();
		setMachines(queryClient, [webRow({ name: "vm-front" })]);
		await waitFor(async () => expect(await line(frame)).toContain("vm-front"));
		kept();
		await save();
		expect(api.machine).toHaveBeenCalledTimes(1);
	});
});

describe("the question before a change outside a machine's home folder", () => {
	const SYSTEM =
		"This is a system folder of vm-web, which is running. A change here can stop the machine from working.";

	it.each([
		["a file in home", [`${DEV}/a`], DEV, undefined],
		["a folder deep in home", [`${DEV}/a/b`], DEV, undefined],
		["home itself", [DEV], DEV, SYSTEM],
		["a folder beside home that starts the same", [`${DEV}x/a`], DEV, SYSTEM],
		["/etc", ["/etc/hosts"], DEV, SYSTEM],
		["a home that is not known yet", [`${DEV}/a`], undefined, SYSTEM],
		[
			"several, one of them outside",
			[`${DEV}/a`, "/etc/hosts"],
			DEV,
			SYSTEM.replace("This is", "These are in"),
		],
	])("%s", (_what, paths, home, said) => {
		expect(machineQuestion(paths, home, "vm-web")).toBe(said);
	});

	const inFolder = async (path: string, name: string) => {
		const user = userEvent.setup();
		const opened = await open(
			`/files?target=vm-web&path=${encodeURIComponent(path)}`,
		);
		await within(opened.frame).findByRole("row", { name });
		const menu = async (item: RegExp) => {
			await user.click(
				within(opened.frame).getByRole("button", {
					name: `Actions for ${name}`,
				}),
			);
			await user.click(screen.getByRole("menuitem", { name: item }));
			return screen.findByRole("dialog");
		};
		return { ...opened, user, menu };
	};

	it.each([/^Rename/, /^Delete/])(
		"%s asks in /etc and not in home, and never asks neod who uses it",
		async (item) => {
			const inside = await inFolder(DEV, "deploy.sh");
			const quiet = await inside.menu(item);
			expect(quiet.textContent).not.toContain("system folder");
			inside.unmount();
			// or the shell opens the window it remembers instead of the address
			localStorage.clear();
			const outside = await inFolder("/etc", "hosts");
			const asked = await outside.menu(item);
			await waitFor(() => expect(asked.textContent).toContain(SYSTEM));
			expect(api.placeInfo).not.toHaveBeenCalled();
		},
	);

	it("asks for the home folder itself", async () => {
		const { menu } = await inFolder("/home", "dev");
		const asked = await menu(/^Delete/);
		await waitFor(() => expect(asked.textContent).toContain(SYSTEM));
	});

	it("asks before several items are deleted from a system folder", async () => {
		const { frame, user } = await inFolder("/etc", "hosts");
		await user.click(
			within(frame).getByRole("checkbox", { name: /Select hosts/ }),
		);
		await user.click(within(frame).getByRole("button", { name: "Delete" }));
		const asked = await screen.findByRole("dialog");
		expect(asked.textContent).toContain("system folder of vm-web");
		expect(api.placeInfo).not.toHaveBeenCalled();
	});
});

describe("the disks of a machine", () => {
	const unfold = async (name = "vm-web") => {
		const user = userEvent.setup();
		const opened = await open("/files");
		const machines = await group(opened.frame);
		await user.click(
			within(machines).getByRole("button", { name: `Disks of ${name}` }),
		);
		return { ...opened, user, machines };
	};

	it("are read only when unfolded, each machine's own", async () => {
		api.get.mockImplementation(async ({ name }: { name: string }) =>
			name === "vm-web" ? detail() : detail({ disks: [disk("sda")] }, oldRow()),
		);
		const { machines, user } = await unfold();
		await within(machines).findByRole("button", { name: /^vdb/ });
		expect(api.get.mock.calls).toEqual([[{ name: "vm-web" }]]);
		await user.click(
			within(machines).getByRole("button", { name: "Disks of vm-old" }),
		);
		await within(machines).findByRole("button", { name: /^sda/ });
		expect(api.get).toHaveBeenCalledTimes(2);
		expect(api.machine).not.toHaveBeenCalled();
	});

	it("say why they cannot be read, and 'Try again' reads them", async () => {
		api.get.mockRejectedValueOnce(
			trpcError("The machine could not be read", "UNAVAILABLE"),
		);
		const { machines, user } = await unfold();
		await within(machines).findByText("The machine could not be read");
		await user.click(
			within(machines).getByRole("button", { name: "Try again" }),
		);
		await within(machines).findByRole("button", { name: /^vda/ });
	});

	const diskPage = async (target = "vdb", device?: "phone") => {
		const opened = await open(`/files?target=vm-web&disk=${target}`, device);
		await within(opened.frame).findByRole("heading", { level: 3 });
		return opened;
	};

	it("open a page of their own, and 'Export disk…' starts with that disk", async () => {
		const user = userEvent.setup();
		const { machines, frame } = await unfold();
		await user.click(
			await within(machines).findByRole("button", { name: /^vdb/ }),
		);
		await within(frame).findByRole("heading", { name: "vm-web · disk vdb" });
		expect(document.querySelector(".wm-title")?.textContent).toBe(
			"Files: vm-web vdb",
		);
		expect(frame.textContent).toContain(
			"80 GB disk, 12 GB used on this server",
		);
		expect(frame.textContent).toContain("vm-web-vdb.qcow2");
		expect(frame.textContent).toContain("also while the machine runs");
		expect(
			within(await group(frame))
				.getByRole("button", { name: /^vdb/ })
				.getAttribute("aria-current"),
		).toBe("true");
		await user.click(
			within(frame).getByRole("button", { name: "Export disk…" }),
		);
		const dialog = await screen.findByRole("dialog", {
			name: "Export / convert disk",
		});
		expect(
			(within(dialog).getByLabelText("Disk") as HTMLSelectElement).value,
		).toBe("vdb");
		// no question reaches the machine, and nothing reads the disk
		expect(api.machine).not.toHaveBeenCalled();
		expect(api.list.mock.calls.filter(([i]) => (i as Where).machine)).toEqual(
			[],
		);
		expect(api.read).not.toHaveBeenCalled();
	});

	it("'Open its files' opens the running machine's files", async () => {
		const user = userEvent.setup();
		const { frame } = await diskPage();
		await user.click(
			within(frame).getByRole("button", { name: "Open its files" }),
		);
		await within(frame).findByRole("row", { name: "deploy.sh" });
		expect(api.machine).toHaveBeenCalledTimes(1);
	});

	it("of a machine that is off can be exported, without its files", async () => {
		api.machines.mockResolvedValue([webRow({ state: "stopped" })]);
		const { frame } = await diskPage();
		expect(frame.textContent).toContain("machine · off");
		expect(
			within(frame).getByRole("button", { name: "Export disk…" }),
		).toBeTruthy();
		expect(
			within(frame).queryByRole("button", { name: "Open its files" }),
		).toBeNull();
		expect(frame.textContent).not.toContain("also while the machine runs");
	});

	it.each([
		[
			"an external snapshot",
			{ snapshotCount: 1 },
			"This disk has an external snapshot.",
		],
		[
			"a disk outside neod's storage",
			{ disks: [disk("vdb", { pool: undefined, volume: undefined })] },
			"Only disks in the neod machine storage can be exported.",
		],
		[
			"a read-only disk",
			{ disks: [disk("vdb", { readonly: true })] },
			"A read-only disk is not exported.",
		],
	])("with %s say why there is no export", async (_what, more, why) => {
		api.get.mockResolvedValue(detail(more));
		api.snapshots.mockResolvedValue([{ name: "s1", kind: "external" }]);
		const { frame } = await diskPage();
		await within(frame).findByText(new RegExp(why.replace(".", "\\.")));
		expect(
			within(frame).queryByRole("button", { name: "Export disk…" }),
		).toBeNull();
	});

	it("that was removed, or of a server that is away, say so", async () => {
		const first = await diskPage("vdz");
		expect(
			within(first.frame).getByRole("heading", {
				name: "vm-web has no disk vdz",
			}),
		).toBeTruthy();
		first.unmount();
		api.get.mockClear();
		api.machines.mockResolvedValue([webRow({ offline: true })]);
		const { frame } = await diskPage();
		await within(frame).findByRole("heading", {
			name: "The other server is away",
		});
		expect(api.get).not.toHaveBeenCalled();
	});

	it("on the phone go back to the list of places", async () => {
		const user = userEvent.setup();
		const { frame } = await open("/files", "phone");
		const list = await within(frame).findByRole("list", { name: "Machines" });
		await user.click(
			within(list).getByRole("button", { name: "Disks of vm-web" }),
		);
		await user.click(await within(list).findByRole("link", { name: /^vdb/ }));
		await within(frame).findByRole("heading", { name: "vm-web · disk vdb" });
		await user.click(
			within(frame).getByRole("button", { name: "Back to your files" }),
		);
		await within(frame).findByRole("list", { name: "Machines" });
	});

	it("asks before unsaved text is left for a disk", async () => {
		const user = userEvent.setup();
		const { frame } = await openMachine();
		await user.dblClick(within(frame).getByRole("row", { name: "deploy.sh" }));
		const box = await within(frame).findByLabelText("Contents of deploy.sh");
		await user.type(box, "mine");
		const machines = await group(frame);
		await user.click(
			within(machines).getByRole("button", { name: "Disks of vm-web" }),
		);
		await user.click(
			await within(machines).findByRole("button", { name: /^vda/ }),
		);
		await screen.findByRole("dialog", { name: "Discard unsaved changes?" });
		expect(box.isConnected).toBe(true);
	});

	it.each([
		[
			"'Virtual machines' is view only",
			() =>
				api.levels.mockReturnValue({
					levels: { machines: "view", shells: "full", files: "full" },
					network: "tailscale",
				}),
			FEATURES,
			refusalMessage("machines", "tailscale", "view"),
		],
		[
			"exporting is switched off",
			() => {},
			FEATURES.filter((f) => f !== "machines.export"),
			"Exporting disks is not switched on here.",
		],
	])("offer no export where %s", async (_what, arrange, features, why) => {
		arrange();
		renderNative("/files?target=vm-web&disk=vdb", {
			device: "desktop",
			features,
		});
		const frame = await frameOf();
		await within(frame).findByRole("heading", { name: "vm-web · disk vdb" });
		await waitFor(() => expect(frame.textContent).toContain(why));
		expect(
			within(frame).queryByRole("button", { name: "Export disk…" }),
		).toBeNull();
	});

	it.each([
		["qcow2", undefined],
		["raw", undefined],
		["vmdk", "A disk in the vmdk format cannot be exported."],
	])("export a %s disk or say why not", (format, why) => {
		expect(
			exportRefusal({
				exporting: true,
				viewOnly: undefined,
				disk: disk("vdb", { format }) as never,
				external: false,
			}),
		).toBe(why);
	});
});

const NEW = "3b2e1d4c-6f5a-4a7b-8c9d-0e1f2a3b4c5e";
const headNamed = (machines: HTMLElement) =>
	within(machines).getByRole("button", { name: /^Machines/ });
const listedOn = (id: string) =>
	api.list.mock.calls.filter(([input]) => (input as Where).machine === id)
		.length;

describe("a name that another machine has now", () => {
	const clickWeb = async (
		user: ReturnType<typeof userEvent.setup>,
		frame: HTMLElement,
	) =>
		user.click(
			within(await group(frame)).getByRole("button", { name: "vm-web" }),
		);
	const made = () => view({ id: NEW });

	it("deleted and made again: a click on the new one asks it, and nothing of the old one stays", async () => {
		const user = userEvent.setup();
		const { frame, queryClient } = await openMachine();
		setMachines(queryClient, []);
		await waitFor(async () =>
			expect((await banner(frame)).textContent).toContain("was deleted"),
		);
		setMachines(queryClient, [webRow({ id: NEW })]);
		api.machine.mockResolvedValue(made());
		await clickWeb(user, frame);
		await waitFor(() => expect(listedOn(NEW)).toBeGreaterThan(0));
		expect(api.machine).toHaveBeenCalledTimes(2);
		expect((await banner(frame)).textContent).not.toContain("was deleted");
	});

	it("renamed, and another machine takes the name: the mark stays with the renamed one, a click asks the new one", async () => {
		const user = userEvent.setup();
		const { frame, queryClient } = await openMachine();
		setMachines(queryClient, [
			webRow({ name: "vm-front" }),
			webRow({ id: NEW }),
		]);
		await waitFor(async () =>
			expect((await banner(frame)).textContent).toContain("vm-front"),
		);
		const rows = within(await group(frame));
		expect(
			rows
				.getByRole("button", { name: "vm-front" })
				.getAttribute("aria-current"),
		).toBe("true");
		expect(
			rows.getByRole("button", { name: "vm-web" }).getAttribute("aria-current"),
		).toBeNull();
		api.machine.mockResolvedValue(made());
		await clickWeb(user, frame);
		await waitFor(() => expect(listedOn(NEW)).toBeGreaterThan(0));
		expect(api.machine).toHaveBeenCalledTimes(2);
		expect((await banner(frame)).textContent).not.toContain("vm-front");
	});

	it("asks about unsaved text first, and 'Keep editing' keeps the old machine", async () => {
		const user = userEvent.setup();
		const { frame, queryClient } = await openMachine();
		await user.dblClick(within(frame).getByRole("row", { name: "deploy.sh" }));
		const box = await within(frame).findByLabelText("Contents of deploy.sh");
		await user.type(box, "mine");
		setMachines(queryClient, [webRow({ id: NEW })]);
		api.machine.mockResolvedValue(made());
		await clickWeb(user, frame);
		await user.click(
			within(
				await screen.findByRole("dialog", { name: "Discard unsaved changes?" }),
			).getByRole("button", { name: "Keep editing" }),
		);
		expect(box.isConnected).toBe(true);
		expect(api.machine).toHaveBeenCalledTimes(1);
		await clickWeb(user, frame);
		await user.click(
			within(
				await screen.findByRole("dialog", { name: "Discard unsaved changes?" }),
			).getByRole("button", { name: "Discard changes" }),
		);
		await waitFor(() => expect(listedOn(NEW)).toBeGreaterThan(0));
		expect(api.machine).toHaveBeenCalledTimes(2);
		expect(box.isConnected).toBe(false);
	});
});

describe("the page of a state goes on once access is set up", () => {
	const KEY = ["machines", "terminal", "vm-web"];
	const has = { enrolled: true, user: "dev", tmux: true };
	const none = { enrolled: false, user: null, tmux: null };
	const stateOf = async (state: FilesMachineView["state"]) => {
		api.machine.mockResolvedValue(view({ state }));
		const opened = await open();
		await within(opened.frame).findByRole("heading", { level: 3 });
		return opened;
	};

	it.each([
		[
			"in this page (the Machines app)",
			(client: QueryClient) =>
				act(() => {
					client.setQueryData(KEY, has);
				}),
		],
		[
			"on another device, seen when the tab is looked at again",
			() =>
				act(() => {
					focusManager.setFocused(false);
					focusManager.setFocused(true);
				}),
		],
	])("set up %s: the files open without a click", async (_what, look) => {
		api.access.mockResolvedValue(none);
		const { frame, queryClient } = await stateOf("setup");
		await waitFor(() => expect(api.access).toHaveBeenCalled());
		expect(api.machine).toHaveBeenCalledTimes(1);
		api.access.mockResolvedValue(has);
		api.machine.mockResolvedValue(view());
		look(queryClient);
		await within(frame).findByRole("row", { name: "deploy.sh" });
		expect(api.machine).toHaveBeenCalledTimes(2);
	});

	it.each(["hostkey", "keyrefused"] as const)(
		"%s: removed and set up again, the files open",
		async (state) => {
			const { frame, queryClient } = await stateOf(state);
			await waitFor(() => expect(api.access).toHaveBeenCalled());
			expect(api.machine).toHaveBeenCalledTimes(1);
			api.machine.mockResolvedValue(view({ state: "setup", user: null }));
			api.access.mockResolvedValue(none);
			act(() => {
				queryClient.setQueryData(KEY, none);
			});
			await within(frame).findByRole("heading", { name: "Set up access once" });
			api.machine.mockResolvedValue(view());
			api.access.mockResolvedValue(has);
			act(() => {
				queryClient.setQueryData(KEY, has);
			});
			await within(frame).findByRole("row", { name: "deploy.sh" });
			expect(api.machine).toHaveBeenCalledTimes(3);
		},
	);

	it("a machine that goes on saying 'no access' is asked once more, not in a loop", async () => {
		await stateOf("setup");
		await waitFor(() => expect(api.machine).toHaveBeenCalledTimes(2));
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(api.machine).toHaveBeenCalledTimes(2);
	});

	it("'Look again' asks once", async () => {
		api.access.mockResolvedValue(none);
		const user = userEvent.setup();
		const { frame } = await stateOf("setup");
		await user.click(within(frame).getByRole("button", { name: "Look again" }));
		await waitFor(() => expect(api.machine).toHaveBeenCalledTimes(2));
	});

	it("'Try again' that neod refuses says so, and the focus stays", async () => {
		const user = userEvent.setup();
		const { frame } = await stateOf("unreachable");
		api.machine.mockRejectedValue(
			trpcError("Machines are not available here.", "FORBIDDEN"),
		);
		await user.click(within(frame).getByRole("button", { name: "Try again" }));
		await within(frame).findByText("Machines are not available here.");
		expect(
			within(frame).getByRole("heading", {
				name: "Cannot open the files of vm-web",
			}),
		).toBeTruthy();
		expect(document.activeElement?.classList.contains("fg-state")).toBe(true);
	});
});

describe("what the review of the screens asked for", () => {
	const unavailable = (neodOwn: boolean) =>
		new TRPCClientError("vm-web cannot be listed now", {
			result: {
				error: {
					message: "vm-web cannot be listed now",
					code: -32603,
					data: { neoCode: "UNAVAILABLE", neodOwn },
				},
			},
		} as never);

	it.each([
		["neod refuses by itself", true, false],
		["does not answer", false, true],
	])("a call that %s: marked silent is %s", async (_what, own, marked) => {
		const user = userEvent.setup();
		const { frame } = await openMachine();
		api.list.mockRejectedValue(unavailable(own));
		await user.dblClick(within(frame).getByRole("row", { name: "logs" }));
		await within(frame).findAllByText(/cannot be listed now/);
		const web = within(await group(frame)).getByRole("button", {
			name: /^vm-web/,
		});
		expect(web.textContent?.includes("Not responding")).toBe(marked);
	});

	it("an upload refused by neod itself holds the queue, and is no silence", () => {
		const heard: Heard = { refusals: 0, message: "", down: false };
		noteRefusal(heard, new UploadError("vault off", 503, "NEOD"), "seen");
		expect([heard.refusals, heard.at]).toEqual([1, undefined]);
		noteRefusal(heard, new UploadError("no answer", 503), "seen");
		expect([heard.refusals, heard.at]).toEqual([2, "seen"]);
		// a silence that was answered since does not come back with neod's next word
		noteAnswered(heard);
		noteRefusal(heard, new UploadError("vault off", 503, "NEOD"), "seen");
		expect(heard.at).toBeUndefined();
	});

	it("a machine neod refuses by itself holds the upload queue: one try for all, and no mark", async () => {
		const user = userEvent.setup();
		const { frame } = await openMachine();
		api.stat.mockRejectedValue(unavailable(true));
		await user.upload(
			within(frame).getByTestId("fb-picker"),
			Array.from({ length: 6 }, (_, i) => new File(["x"], `up-${i}.txt`)),
		);
		const tray = await within(frame).findByRole("region", { name: "Uploads" });
		await waitFor(() =>
			expect(within(tray).getAllByText(/cannot be listed now/)).not.toEqual([]),
		);
		await new Promise((resolve) => setTimeout(resolve, 50));
		// the two that were on their way
		expect(api.stat).toHaveBeenCalledTimes(2);
		expect(
			within(await group(frame)).getByRole("button", { name: /^vm-web/ })
				.textContent,
		).not.toContain("Not responding");
	});

	it("'Refresh' reads the unfolded folders of the tree again too", async () => {
		const user = userEvent.setup();
		const { frame } = await openMachine();
		const tree = within(frame).getByRole("tree", { name: "Folders" });
		await user.click(within(tree).getByRole("button", { name: "Expand /" }));
		await within(tree).findByRole("treeitem", { name: /etc/ });
		const paths = () =>
			[
				...new Set(
					api.list.mock.calls.map(([i]) => (i as { path: string }).path),
				),
			].sort();
		await waitFor(() => expect(paths()).toEqual(["/", "/home", DEV]));
		const list = api.list.getMockImplementation() as NonNullable<
			ReturnType<typeof api.list.getMockImplementation>
		>;
		// a machine takes so many calls at once and refuses the rest: here one
		let running = 0;
		const answered = new Set<string>();
		api.list.mockImplementation(async (input: { path: string } & Where) => {
			if (running > 0)
				throw trpcError("vm-web is busy; try again in a moment", "UNAVAILABLE");
			running += 1;
			await new Promise((resolve) => setTimeout(resolve, 5));
			running -= 1;
			answered.add(input.path);
			return list(input);
		});
		await user.click(within(frame).getByRole("button", { name: "Refresh" }));
		await waitFor(
			() => expect([...answered].sort()).toEqual(["/", "/home", DEV]),
			{ timeout: 4000 },
		);
		expect(within(frame).queryByText(/is busy/)).toBeNull();
	});

	/** A machine's files with the tree unfolded from `/` to the folder on screen. */
	const unfolded = async () => {
		const user = userEvent.setup();
		const opened = await openMachine();
		const tree = within(opened.frame).getByRole("tree", { name: "Folders" });
		await user.click(within(tree).getByRole("button", { name: "Expand /" }));
		await within(tree).findByRole("treeitem", { name: /etc/ });
		await waitFor(() =>
			expect(
				new Set(api.list.mock.calls.map(([i]) => (i as { path: string }).path)),
			).toEqual(new Set(["/", "/home", DEV])),
		);
		api.list.mockClear();
		return { ...opened, user };
	};
	const pause = (ms = 100) => new Promise((resolve) => setTimeout(resolve, ms));

	it("'Refresh' of a machine that refuses asks it once, however many folders are unfolded", async () => {
		const { frame, user } = await unfolded();
		api.list.mockRejectedValue(unavailable(true));
		await user.click(within(frame).getByRole("button", { name: "Refresh" }));
		await waitFor(() => expect(api.list).toHaveBeenCalled());
		await pause();
		expect(api.list).toHaveBeenCalledTimes(1);
	});

	it("a folder neod was too busy to list is not asked again once the machine refused", async () => {
		const { frame, user } = await unfolded();
		const list = api.list.getMockImplementation() as NonNullable<
			ReturnType<typeof api.list.getMockImplementation>
		>;
		api.list.mockImplementation(async (input: { path: string } & Where) => {
			if (input.path === "/")
				throw trpcError("vm-web is busy; try again in a moment", "UNAVAILABLE");
			if (input.path === "/home") {
				await pause(20);
				throw unavailable(true);
			}
			return list(input);
		});
		await user.click(within(frame).getByRole("button", { name: "Refresh" }));
		await pause(1300);
		expect(
			api.list.mock.calls.filter(([i]) => (i as { path: string }).path === "/"),
		).toHaveLength(1);
	});

	it("a folder unfolded while the machine refuses says that it was not read", async () => {
		const user = userEvent.setup();
		const { frame } = await openMachine();
		const tree = within(frame).getByRole("tree", { name: "Folders" });
		api.list.mockRejectedValue(unavailable(true));
		await user.click(within(frame).getByRole("button", { name: "Refresh" }));
		await within(frame).findAllByText(/cannot be listed now/);
		await user.click(within(tree).getByRole("button", { name: "Expand /" }));
		expect(await within(tree).findByText("Not read yet")).toBeTruthy();
	});

	it("'Refresh' goes no further when a busy listing gave up because the machine is down", async () => {
		// with the tree unfolded there are other folders that could be asked
		const { frame, user } = await unfolded();
		// an upload that is refused: the machine is down, the folder on screen is not asked by it
		api.stat.mockRejectedValue(unavailable(true));
		await user.upload(
			within(frame).getByTestId("fb-picker"),
			new File(["x"], "up.txt"),
		);
		await within(frame).findAllByText(/cannot be listed now/);
		api.list.mockClear();
		api.list.mockRejectedValue(
			trpcError("vm-web is busy; try again in a moment", "UNAVAILABLE"),
		);
		await user.click(within(frame).getByRole("button", { name: "Refresh" }));
		// longer than the wait between two tries of a busy call
		await pause(1300);
		expect(
			new Set(api.list.mock.calls.map(([i]) => (i as { path: string }).path)),
		).toEqual(new Set([DEV]));
	});

	it("another account seen when the tab comes back: one folder is asked first", async () => {
		await unfolded();
		api.list.mockRejectedValue(unavailable(true));
		api.access.mockResolvedValue({ enrolled: true, user: "ops", tmux: true });
		act(() => {
			focusManager.setFocused(false);
			focusManager.setFocused(true);
		});
		await waitFor(() => expect(api.list).toHaveBeenCalled());
		await pause();
		expect(api.list).toHaveBeenCalledTimes(1);
	});

	it("another account that is refused, seen with a folder on screen, is one sign-in", async () => {
		const { frame, user } = await unfolded();
		const tree = within(frame).getByRole("tree", { name: "Folders" });
		await user.click(within(tree).getByRole("treeitem", { name: /etc/ }));
		await waitFor(() => expect(api.list).toHaveBeenCalled());
		await pause();
		api.list.mockClear();
		api.home.mockClear();
		api.list.mockRejectedValue(unavailable(true));
		api.home.mockRejectedValue(unavailable(true));
		api.access.mockResolvedValue({ enrolled: true, user: "ops", tmux: true });
		act(() => {
			focusManager.setFocused(false);
			focusManager.setFocused(true);
		});
		await waitFor(() => expect(api.list).toHaveBeenCalled());
		await pause();
		expect([api.list.mock.calls.length, api.home.mock.calls.length]).toEqual([
			1, 0,
		]);
	});

	it("the page of a machine that cannot be reached says what kind of failure it was", async () => {
		api.machine.mockResolvedValue(
			view({
				state: "unreachable",
				text: "Connection refused. Check that its ssh server is on and listens on its ssh port, and that no ban list (such as fail2ban) refuses this server.",
			}),
		);
		const { frame } = await open();
		await within(frame).findByText(/^Connection refused\. Check that/);
	});

	it("access set up anew with another account while files are open: Home is read as that account", async () => {
		const { frame, queryClient } = await openMachine();
		const before = api.home.getMockImplementation() as NonNullable<
			ReturnType<typeof api.home.getMockImplementation>
		>;
		fake.nodes.set("/home/ops", { type: "dir" });
		api.home.mockImplementation(async (where?: Where) => ({
			...(await before(where)),
			home: "/home/ops",
			user: "ops",
		}));
		act(() => {
			queryClient.setQueryData(["machines", "terminal", "vm-web"], {
				enrolled: true,
				user: "ops",
				tmux: true,
			});
		});
		await waitFor(() =>
			expect(
				api.list.mock.calls.map(([i]) => (i as { path: string }).path),
			).toContain("/home/ops"),
		);
		expect((await banner(frame)).textContent).toContain("ops@");
		// the machine was not asked for its state again
		expect(api.machine).toHaveBeenCalledTimes(1);
	});

	it("access set up on another device is seen within the app's 30 s of stale time too", async () => {
		api.access.mockResolvedValue({ enrolled: false, user: null, tmux: null });
		api.machine.mockResolvedValue(view({ state: "setup" }));
		const rendered = renderNative("/files?target=vm-web", {
			device: "desktop",
			features: FEATURES,
		});
		// as the app has it (main.tsx)
		rendered.queryClient.setDefaultOptions({
			queries: { retry: false, staleTime: 30_000 },
		});
		const frame = await frameOf();
		await within(frame).findByRole("heading", { level: 3 });
		await waitFor(() => expect(api.access).toHaveBeenCalled());
		api.access.mockResolvedValue({ enrolled: true, user: "dev", tmux: true });
		api.machine.mockResolvedValue(view());
		act(() => {
			focusManager.setFocused(false);
			focusManager.setFocused(true);
		});
		await within(frame).findByRole("row", { name: "deploy.sh" });
	});

	it("the focus kept for a row is for one window, and dropped where the list is folded", async () => {
		focusRowNext("a", WEB);
		expect(takeRowFocus("b", WEB)).toBe(false);
		expect(takeRowFocus("a", WEB)).toBe(true);
		const user = userEvent.setup();
		api.machine.mockResolvedValue(view({ state: "setup" }));
		const { frame } = await open();
		await within(frame).findByRole("heading", { level: 3 });
		await user.click(headNamed(await group(frame)));
		await user.click(
			within(frame).getByRole("button", { name: "Back to your files" }),
		);
		await within(frame).findByRole("row", { name: "notes.txt" });
		const head = headNamed(await group(frame));
		await user.click(head);
		await within(await group(frame)).findByRole("button", { name: "vm-web" });
		expect(document.activeElement).toBe(head);
	});

	it.each([{ altKey: true }, { metaKey: true }, { ctrlKey: true }])(
		"a row leaves the arrows with %o to the browser",
		async (modifier) => {
			const { frame } = await open("/files");
			const web = within(await group(frame)).getByRole("button", {
				name: "vm-web",
			});
			for (const key of ["ArrowRight", "ArrowLeft", "ArrowDown"])
				expect(fireEvent.keyDown(web, { key, ...modifier })).toBe(true);
			expect(
				within(await group(frame))
					.getByRole("button", { name: "Disks of vm-web" })
					.getAttribute("aria-expanded"),
			).toBe("false");
		},
	);

	it("'Open terminal' of a machine named like a number keeps the name", () => {
		expect(matchPage("/terminal/new?target=2026")?.search).toMatchObject({
			target: "2026",
		});
	});

	it("the banner names the account neod signs in with now", async () => {
		const { frame, queryClient } = await openMachine();
		expect((await banner(frame)).textContent).toContain("dev@192.168.1.21");
		act(() => {
			queryClient.setQueryData(["machines", "terminal", "vm-web"], {
				enrolled: true,
				user: "root",
				tmux: true,
			});
		});
		await waitFor(async () =>
			expect((await banner(frame)).textContent).toContain("root@192.168.1.21"),
		);
	});

	it("the banner takes the focus once, not again where the places draw another one", async () => {
		const user = userEvent.setup();
		api.machine.mockResolvedValueOnce(view({ state: "node" }));
		const { frame } = await open("/files?target=vm-web", "phone");
		await user.click(
			await within(frame).findByRole("button", { name: "Look again" }),
		);
		await within(frame).findByRole("row", { name: "deploy.sh" });
		await waitFor(async () =>
			expect(document.activeElement).toBe(await banner(frame)),
		);
		await user.click(
			screen.getByRole("button", { name: /^Back to (?!your files)/ }),
		);
		await within(frame).findByRole("list", { name: "Places" });
		expect(document.activeElement?.classList.contains("fb-remote")).toBe(false);
	});

	it.each([
		["dragged", true],
		["moved with 'Move to…'", false],
	])(
		"an entry %s out of a system folder is asked about first",
		async (_what, byDrag) => {
			const user = userEvent.setup();
			const { frame } = await open(
				`/files?target=vm-web&path=%2Fetc&split=${encodeURIComponent(DEV)}`,
			);
			const panes = await waitFor(() => {
				const found = [
					...frame.querySelectorAll<HTMLElement>(".fb-split-pane"),
				];
				expect(found).toHaveLength(2);
				return found as [HTMLElement, HTMLElement];
			});
			const source = await within(panes[0]).findByRole("row", {
				name: "hosts",
			});
			if (!byDrag) {
				await user.click(
					within(panes[0]).getByRole("button", { name: "Actions for hosts" }),
				);
				await user.click(screen.getByRole("menuitem", { name: /^Move/ }));
				const picker = await screen.findByRole("dialog");
				await within(picker).findByRole("button", {
					name: /^Move to .* anyway$/,
				});
				expect(picker.textContent).toContain("system folder of vm-web");
				expect(api.rename).not.toHaveBeenCalled();
				return;
			}
			const held = new Map<string, string>();
			const dataTransfer = {
				get types() {
					return [...held.keys()];
				},
				setData: (type: string, value: string) => held.set(type, value),
				getData: (type: string) => held.get(type) ?? "",
				dropEffect: "none",
				effectAllowed: "all",
				items: [],
				files: [],
			};
			const onto = await within(panes[1]).findByRole("row", { name: "logs" });
			fireEvent.dragStart(source, { dataTransfer });
			fireEvent.dragOver(onto, { dataTransfer });
			fireEvent.drop(onto, { dataTransfer });
			const dialog = await screen.findByRole("dialog", {
				name: "Move “hosts”?",
			});
			expect(dialog.textContent).toContain("system folder of vm-web");
			expect(api.rename).not.toHaveBeenCalled();
			await user.click(
				within(dialog).getByRole("button", { name: "Move anyway" }),
			);
			await waitFor(() =>
				expect(api.rename.mock.calls).toEqual([
					[{ from: "/etc/hosts", to: `${DEV}/logs/hosts`, machine: WEB }],
				]),
			);
		},
	);

	it("'Terminals and consoles' view only: the files can be looked at, not changed", async () => {
		api.levels.mockReturnValue({
			levels: { machines: "full", shells: "view", files: "full" },
			network: "tailscale",
		});
		const { frame } = await openMachine();
		for (const name of ["New", "Upload"])
			expect(within(frame).queryByRole("button", { name })).toBeNull();
		expect((await banner(frame)).textContent).toContain(
			refusalMessage("shells", "tailscale", "view"),
		);
	});

	it("offers no 'Open terminal' where terminals are hidden", async () => {
		api.levels.mockReturnValue({
			levels: { machines: "full", shells: "hidden", files: "full" },
			network: "tailscale",
		});
		const { frame } = await openMachine();
		expect(
			within(await banner(frame)).queryByRole("button", {
				name: "Open terminal",
			}),
		).toBeNull();
	});

	it.each([
		["the machine was deleted", "NOT_FOUND", "There is no such machine"],
		["its access was taken back", "CONFLICT", "vm-web has no terminal access"],
	])("the open folder stays when %s", async (_what, code, said) => {
		const user = userEvent.setup();
		const { frame } = await open("/files?target=vm-web&path=%2Fetc");
		await within(frame).findByRole("row", { name: "hosts" });
		api.list.mockRejectedValue(trpcError(said, code));
		await user.click(within(frame).getByRole("button", { name: "Refresh" }));
		await waitFor(() => expect(api.list.mock.calls.length).toBeGreaterThan(1));
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(frame.textContent).not.toContain("Showing your home folder");
		expect(
			machineCalls().map(([i]) => (i as { path?: string }).path),
		).not.toContain(DEV);
	});

	it("a click on the machine whose files are open goes to its home folder, without asking it", async () => {
		const user = userEvent.setup();
		const { frame } = await open("/files?target=vm-web&path=%2Fetc");
		await within(frame).findByRole("row", { name: "hosts" });
		await user.click(
			within(await group(frame)).getByRole("button", { name: "vm-web" }),
		);
		await within(frame).findByRole("row", { name: "deploy.sh" });
		expect(api.machine).toHaveBeenCalledTimes(1);
	});
});
