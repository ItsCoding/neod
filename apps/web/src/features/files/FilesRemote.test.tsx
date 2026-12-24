import type { TerminalSession } from "@neo/shared";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { deviceId } from "@/features/terminal/device";
import { sessionsKey } from "@/features/terminal/queries";
import { trpcError } from "@/test/errors";
import { renderNative } from "@/test/render-native";
import { createFakeFs, HOME } from "./test-fixtures";

/**
 * The remote view: the Files app showing the files of a machine, here opened from the terminal session its Files button came
 * from. What the browser does with a machine's files is tested in FilesBrowser.machine.test.tsx and the machines in the
 * sidebar in FilesMachines.test.tsx; this is the app around it.
 */

const SESSION = "k3j2h1a9b0";
const UUID = "1f0e9b2a-4c3d-4e5f-8a9b-0c1d2e3f4a5b";
const DEV = "/home/dev";
const fake = createFakeFs();
const api = vi.hoisted(() => ({
	home: vi.fn(),
	list: vi.fn(),
	sessions: vi.fn(),
	machines: vi.fn(),
	machine: vi.fn(),
	read: vi.fn(),
	send: vi.fn(),
	stat: vi.fn(),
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
			terminal: { status: { query: vi.fn() } },
		},
		files: {
			machine: { query: api.machine },
			home: { query: api.home },
			list: { query: api.list },
			stat: { query: api.stat },
			read: { query: api.read },
		},
	},
}));

const FEATURES = [
	"home",
	"terminal",
	"terminal.vms",
	"machines",
	"settings",
] as const;

const machineRow = (more: Record<string, unknown> = {}) => ({
	id: UUID,
	name: "vm-web",
	box: "local",
	state: "running",
	ip: "192.168.1.21",
	offline: false,
	busy: null,
	...more,
});

const sessionOf = (
	controller: boolean,
	target = "vm-web",
): TerminalSession => ({
	id: SESSION,
	name: "build",
	target,
	user: "dev",
	cwd: DEV,
	createdAt: 1,
	lastActivityAt: 1,
	paneCommand: null,
	scrollbackLines: 5000,
	state: "running",
	controller: {
		device: {
			id: controller ? deviceId() : "another-device",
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
	localStorage.clear();
	fake.seed();
	// the files of the machine are the fake's tree under /home/dev; the host answers the same calls without a session
	fake.nodes.set(DEV, { type: "dir" });
	fake.nodes.set(`${DEV}/deploy.sh`, {
		type: "file",
		content: "x",
	});
	api.home.mockImplementation(async (where?: { machine?: string }) => ({
		...fake.home(),
		home: where?.machine ? DEV : HOME,
		machine: where?.machine ? "vm-web" : undefined,
		user: where?.machine ? "dev" : "user",
		places: where?.machine
			? [
					{
						id: "home",
						label: "Home",
						path: DEV,
						available: true,
						as: "login",
					},
				]
			: fake.home().places,
	}));
	api.list.mockImplementation(async (input: { path: string }) => {
		const result = await fake.calls.list(input);
		return result;
	});
	api.sessions.mockResolvedValue([sessionOf(true)]);
	// no name is taken
	api.stat.mockRejectedValue(trpcError("Not found", "NOT_FOUND"));
	api.machines.mockResolvedValue([machineRow()]);
	api.machine.mockResolvedValue({
		id: UUID,
		name: "vm-web",
		box: "local",
		address: "192.168.1.21",
		user: "dev",
		state: "ready",
		text: null,
	});
	api.read.mockResolvedValue({
		kind: "text",
		content: "echo hi\n",
		token: "1:8",
		size: 8,
		mtime: 1,
		mode: 0o644,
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

const remoteHref = (extra = "") =>
	`/files?target=vm-web&path=${encodeURIComponent(DEV)}&session=${SESSION}${extra}`;

describe("the remote view", () => {
	it("shows the machine's files under one banner that names the machine, the user and the address", async () => {
		renderNative(remoteHref(), { device: "desktop", features: FEATURES });
		const frame = await frameOf();
		const banner = await within(frame).findByRole("region", {
			name: "Remote files",
		});
		expect(banner.textContent).toContain("vm-web");
		await waitFor(() =>
			expect(banner.textContent).toContain("dev@192.168.1.21 · machine"),
		);
		expect(
			await within(frame).findByRole("row", { name: "deploy.sh" }),
		).toBeTruthy();
		// every call names the machine by its UUID, and by nothing else
		expect(api.list).toHaveBeenCalledWith({ path: DEV, machine: UUID });
		// one strip, not two
		expect(within(frame).queryByText(/Files in the machine/)).toBeNull();
		expect(within(frame).queryByText(/View only/)).toBeNull();
	});

	describe("the sidebar beside a machine's files", () => {
		const places = async () => {
			const frame = await frameOf();
			await within(frame).findByRole("row", { name: "deploy.sh" });
			const nav = await within(frame).findByRole("navigation", {
				name: "Places",
			});
			return { frame, nav };
		};

		it("keeps this server's own places, with the machine marked as the open one", async () => {
			renderNative(remoteHref(), { device: "desktop", features: FEATURES });
			const { frame, nav } = await places();
			// the host's places, asked for without the session
			await within(nav).findByRole("button", { name: "Shares" });
			expect(api.home).toHaveBeenCalledWith();
			const machine = await within(
				await within(frame).findByRole("navigation", { name: "Machines" }),
			).findByRole("button", { name: "vm-web" });
			expect(machine.getAttribute("aria-current")).toBe("true");
			for (const name of ["Home", "Host (/)", "Shares"])
				expect(
					within(nav)
						.getByRole("button", { name })
						.getAttribute("aria-current"),
				).toBeNull();
		});

		it("draws the open machine in the colour that was picked for it", async () => {
			api.machines.mockResolvedValue([machineRow({ color: "#a1b2c3" })]);
			renderNative(remoteHref(), { device: "desktop", features: FEATURES });
			const { frame } = await places();
			const machine = await within(
				await within(frame).findByRole("navigation", { name: "Machines" }),
			).findByRole("button", { name: "vm-web" });
			await waitFor(() =>
				expect(
					machine
						.querySelector<HTMLElement>(".bx-dot")
						?.style.getPropertyValue("--c-dark"),
				).toBe("#a1b2c3"),
			);
		});

		it("an own place leaves for that folder of this server's files", async () => {
			const user = userEvent.setup();
			renderNative(remoteHref(), { device: "desktop", features: FEATURES });
			const { frame, nav } = await places();
			await user.click(
				await within(nav).findByRole("button", { name: "Shares" }),
			);
			expect(
				await within(frame).findByRole("row", { name: "nas" }),
			).toBeTruthy();
			expect(
				within(frame).queryByRole("region", { name: "Remote files" }),
			).toBeNull();
		});

		it("asks first over unsaved text, and then goes to the place that was chosen", async () => {
			const user = userEvent.setup();
			renderNative(remoteHref(), { device: "desktop", features: FEATURES });
			const { frame, nav } = await places();
			await user.dblClick(
				within(frame).getByRole("row", { name: "deploy.sh" }),
			);
			await user.type(
				await within(frame).findByLabelText("Contents of deploy.sh"),
				"x",
			);
			await user.click(
				await within(nav).findByRole("button", { name: "Shares" }),
			);
			await user.click(
				await screen.findByRole("button", { name: "Discard changes" }),
			);
			expect(
				await within(frame).findByRole("row", { name: "nas" }),
			).toBeTruthy();
		});

		it("does not leave while an upload is running: it would end it", async () => {
			api.send.mockReturnValue(new Promise(() => {}));
			const user = userEvent.setup();
			renderNative(remoteHref(), { device: "desktop", features: FEATURES });
			const { frame, nav } = await places();
			await user.upload(
				within(frame).getByTestId("fb-picker"),
				new File(["x"], "big.iso"),
			);
			await within(frame).findByRole("region", { name: "Uploads" });
			await user.click(
				await within(nav).findByRole("button", { name: "Shares" }),
			);
			expect(
				await screen.findByText(
					"An upload is still running. Wait until it is done.",
				),
			).toBeTruthy();
			expect(
				within(frame).getByRole("region", { name: "Remote files" }),
			).toBeTruthy();
		});

		it("'Back to your files' waits for a running upload too, without asking about text first", async () => {
			api.send.mockReturnValue(new Promise(() => {}));
			const user = userEvent.setup();
			renderNative(remoteHref(), { device: "desktop", features: FEATURES });
			const { frame } = await places();
			await user.upload(
				within(frame).getByTestId("fb-picker"),
				new File(["x"], "big.iso"),
			);
			await within(frame).findByRole("region", { name: "Uploads" });
			await user.dblClick(
				within(frame).getByRole("row", { name: "deploy.sh" }),
			);
			await user.type(
				await within(frame).findByLabelText("Contents of deploy.sh"),
				"x",
			);
			await user.click(
				within(frame).getByRole("button", { name: "Back to your files" }),
			);
			expect(
				await screen.findByText(
					"An upload is still running. Wait until it is done.",
				),
			).toBeTruthy();
			// "Discard changes" would have ended the upload as well
			expect(
				screen.queryByRole("dialog", { name: "Discard unsaved changes?" }),
			).toBeNull();
			expect(
				within(frame).getByRole("region", { name: "Remote files" }),
			).toBeTruthy();
			expect(within(frame).getByText("big.iso")).toBeTruthy();
		});
	});

	describe("the discard question names the files with unsaved text", () => {
		const inSplit = async () => {
			fake.nodes.set(`${DEV}/other.sh`, { type: "file", content: "y" });
			renderNative(remoteHref(`&split=${encodeURIComponent(DEV)}`), {
				device: "desktop",
				features: FEATURES,
			});
			const frame = await frameOf();
			const panes = await waitFor(() => {
				const found = within(frame).getAllByRole("region", {
					name: /^Files, (left|right) pane$/,
				});
				expect(found).toHaveLength(2);
				return found as [HTMLElement, HTMLElement];
			});
			return { frame, panes };
		};
		const edit = async (
			user: ReturnType<typeof userEvent.setup>,
			pane: HTMLElement,
			name: string,
		) => {
			await user.dblClick(await within(pane).findByRole("row", { name }));
			await user.type(
				await within(pane).findByLabelText(`Contents of ${name}`),
				"x",
			);
		};
		const asked = async (
			user: ReturnType<typeof userEvent.setup>,
			frame: HTMLElement,
		) => {
			await user.click(
				within(frame).getByRole("button", { name: "Back to your files" }),
			);
			return screen.findByRole("dialog", { name: "Discard unsaved changes?" });
		};

		it("the right pane's, when only that one has any", async () => {
			const user = userEvent.setup();
			const { frame, panes } = await inSplit();
			await edit(user, panes[1], "other.sh");
			const dialog = await asked(user, frame);
			expect(within(dialog).getByText("other.sh")).toBeTruthy();
		});

		it("both panes', when both have", async () => {
			const user = userEvent.setup();
			const { frame, panes } = await inSplit();
			await edit(user, panes[0], "deploy.sh");
			await edit(user, panes[1], "other.sh");
			const dialog = await asked(user, frame);
			expect(within(dialog).getByText("deploy.sh and other.sh")).toBeTruthy();
		});
	});

	it("this device controls the session: files can be changed", async () => {
		renderNative(remoteHref(), { device: "desktop", features: FEATURES });
		const frame = await frameOf();
		await within(frame).findByRole("row", { name: "deploy.sh" });
		expect(
			(within(frame).getByRole("button", { name: "New" }) as HTMLButtonElement)
				.disabled,
		).toBe(false);
	});

	it("a device that only watches the session may look but not change", async () => {
		api.sessions.mockResolvedValue([sessionOf(false)]);
		renderNative(remoteHref(), { device: "desktop", features: FEATURES });
		const frame = await frameOf();
		await within(frame).findByRole("row", { name: "deploy.sh" });
		await waitFor(() =>
			expect(
				(
					within(frame).getByRole("button", {
						name: "New",
					}) as HTMLButtonElement
				).disabled,
			).toBe(true),
		);
		expect(within(frame).getByText(/View only/)).toBeTruthy();
	});

	it("'Back to your files' asks first over unsaved text in the machine's editor, and Keep editing stays", async () => {
		const user = userEvent.setup();
		renderNative(remoteHref(), { device: "desktop", features: FEATURES });
		const frame = await frameOf();
		await user.dblClick(
			await within(frame).findByRole("row", { name: "deploy.sh" }),
		);
		await user.type(
			await within(frame).findByLabelText("Contents of deploy.sh"),
			"x",
		);
		await user.click(
			within(frame).getByRole("button", { name: "Back to your files" }),
		);
		const dialog = await screen.findByRole("dialog", {
			name: "Discard unsaved changes?",
		});
		await user.click(
			within(dialog).getByRole("button", { name: "Keep editing" }),
		);
		expect(within(frame).getByLabelText("Contents of deploy.sh")).toBeTruthy();
		expect(
			within(frame).getByRole("region", { name: "Remote files" }),
		).toBeTruthy();
		await user.click(
			within(frame).getByRole("button", { name: "Back to your files" }),
		);
		await user.click(
			await screen.findByRole("button", { name: "Discard changes" }),
		);
		expect(
			await within(frame).findByRole("row", { name: "notes.txt" }),
		).toBeTruthy();
		expect(
			within(frame).queryByRole("region", { name: "Remote files" }),
		).toBeNull();
	});

	it("the phone's Files item asks before it drops unsaved text of a machine's file", async () => {
		const user = userEvent.setup();
		renderNative(remoteHref(), { device: "phone", features: FEATURES });
		const frame = await frameOf();
		await user.dblClick(
			await within(frame).findByRole("row", { name: "deploy.sh" }),
		);
		await user.type(
			await within(frame).findByLabelText("Contents of deploy.sh"),
			"x",
		);
		const files = () =>
			within(screen.getByRole("navigation", { name: "Dock" })).getByRole(
				"button",
				{ name: "Files" },
			);
		await user.click(files());
		await user.click(
			await screen.findByRole("button", { name: "Keep editing" }),
		);
		expect(within(frame).getByLabelText("Contents of deploy.sh")).toBeTruthy();
		await user.click(files());
		await user.click(
			await screen.findByRole("button", { name: "Discard changes" }),
		);
		await waitFor(() =>
			expect(
				within(frame).queryByRole("region", { name: "Remote files" }),
			).toBeNull(),
		);
	});

	it("stays open when the session ends: the files do not need it, and a running upload goes on", async () => {
		api.send.mockReturnValue(new Promise(() => {}));
		const user = userEvent.setup();
		const { queryClient } = renderNative(remoteHref(), {
			device: "desktop",
			features: FEATURES,
		});
		const frame = await frameOf();
		await within(frame).findByRole("row", { name: "deploy.sh" });
		await user.upload(
			within(frame).getByTestId("fb-picker"),
			new File(["x"], "big.iso"),
		);
		await within(frame).findByRole("region", { name: "Uploads" });
		api.sessions.mockResolvedValue([]);
		act(() => queryClient.setQueryData(sessionsKey, []));
		expect(
			await within(frame).findByRole("button", { name: "Open terminal" }),
		).toBeTruthy();
		expect(within(frame).getByRole("row", { name: "deploy.sh" })).toBeTruthy();
		expect(within(frame).getByText("big.iso")).toBeTruthy();
		expect(api.send).toHaveBeenCalledTimes(1);
	});

	it("'Back to your files' leaves the remote view for the host's files", async () => {
		const user = userEvent.setup();
		renderNative(remoteHref(), { device: "desktop", features: FEATURES });
		const frame = await frameOf();
		await within(frame).findByRole("row", { name: "deploy.sh" });
		await user.click(
			within(frame).getByRole("button", { name: "Back to your files" }),
		);
		expect(
			await within(frame).findByRole("row", { name: "notes.txt" }),
		).toBeTruthy();
		expect(
			within(frame).queryByRole("region", { name: "Remote files" }),
		).toBeNull();
		expect(within(frame).queryByRole("row", { name: "deploy.sh" })).toBeNull();
	});

	it("opens a machine without a terminal session, by the UUID its name stands for", async () => {
		api.sessions.mockResolvedValue([]);
		renderNative("/files?target=vm-web", {
			device: "desktop",
			features: FEATURES,
		});
		const frame = await frameOf();
		await within(frame).findByRole("row", { name: "deploy.sh" });
		expect(api.machine).toHaveBeenCalledWith(
			{ name: "vm-web" },
			expect.anything(),
		);
		expect(api.list).toHaveBeenCalledWith({ path: DEV, machine: UUID });
		expect(
			within(frame).getByRole("button", { name: "Open terminal" }),
		).toBeTruthy();
	});

	it("shows the 'cannot open' state with the server's reason when neod has no such machine", async () => {
		api.machine.mockRejectedValue(
			trpcError("There is no machine called vm-web", "NOT_FOUND"),
		);
		renderNative("/files?target=vm-web", {
			device: "desktop",
			features: FEATURES,
		});
		const frame = await frameOf();
		expect(
			await within(frame).findByText("Cannot open the files of vm-web"),
		).toBeTruthy();
		expect(
			within(frame).getByText("There is no machine called vm-web"),
		).toBeTruthy();
		// nothing of the machine; the sidebar beside it has this server's own places
		expect(
			api.home.mock.calls.filter(([where]) => where !== undefined),
		).toEqual([]);
		expect(api.list).not.toHaveBeenCalled();
		expect(
			within(frame).queryByRole("button", { name: "Try again" }),
		).toBeNull();
	});

	describe("a session in the address that is not this machine's is not gone through", () => {
		const filesCalls = () => [
			...api.home.mock.calls.filter(([where]) => where !== undefined),
			...api.list.mock.calls,
		];
		const byItself = async () => {
			const frame = await frameOf();
			await within(frame).findByRole("row", { name: "deploy.sh" });
			// the machine's files, never this server's under the machine's name
			expect(
				within(frame).queryByRole("row", { name: "notes.txt" }),
			).toBeNull();
			for (const [input] of filesCalls()) {
				expect(input).toHaveProperty("machine", UUID);
				expect(input).not.toHaveProperty("session");
			}
			// no one watches it: files can be changed, and there is a way to a terminal of its own
			expect(
				(
					within(frame).getByRole("button", {
						name: "New",
					}) as HTMLButtonElement
				).disabled,
			).toBe(false);
			expect(
				within(frame).getByRole("button", { name: "Open terminal" }),
			).toBeTruthy();
		};

		it.each([
			["a host session", [sessionOf(false, "host")]],
			["a session of another machine", [sessionOf(false, "vm-db")]],
			["a session that is not in the list", []],
		])("%s", async (_what, list) => {
			api.sessions.mockResolvedValue(list);
			renderNative(remoteHref(), { device: "desktop", features: FEATURES });
			await byItself();
		});

		it("asks nothing of the machine until the session list says who controls the session", async () => {
			api.sessions.mockReturnValue(new Promise(() => {}));
			renderNative(remoteHref(), { device: "desktop", features: FEATURES });
			const frame = await frameOf();
			await waitFor(() => expect(api.sessions).toHaveBeenCalled());
			expect(
				within(frame).queryByRole("region", { name: "Remote files" }),
			).toBeNull();
			expect(api.machine).not.toHaveBeenCalled();
			expect(filesCalls()).toEqual([]);
		});

		it("the window title names the machine only once neod says which machine it is", async () => {
			api.machine.mockReturnValue(new Promise(() => {}));
			renderNative(remoteHref(), { device: "desktop", features: FEATURES });
			await frameOf();
			await waitFor(() => expect(api.machine).toHaveBeenCalled());
			expect(document.querySelector(".wm-title")?.textContent).toBe("Files");
		});

		it("the title of a remote view names the machine", async () => {
			renderNative(remoteHref(), { device: "desktop", features: FEATURES });
			const frame = await frameOf();
			await within(frame).findByRole("row", { name: "deploy.sh" });
			await waitFor(() =>
				expect(document.querySelector(".wm-title")?.textContent).toMatch(
					/^Files on vm-web/,
				),
			);
		});
	});

	it("on the phone the remote view is the app's screen, with the same banner", async () => {
		renderNative(remoteHref(), { device: "phone", features: FEATURES });
		const frame = await frameOf();
		expect(
			await within(frame).findByRole("region", { name: "Remote files" }),
		).toBeTruthy();
		expect(
			await within(frame).findByRole("row", { name: "deploy.sh" }),
		).toBeTruthy();
		expect(screen.queryByRole("list", { name: "Places" })).toBeNull();
	});
});
