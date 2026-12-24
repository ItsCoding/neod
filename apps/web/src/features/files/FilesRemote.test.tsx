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
 * The remote view: the Files app showing the files of a machine, reached through the terminal session its Files button came
 * from. What the browser does with a machine's files is tested in FilesBrowser.machine.test.tsx; this is the app around it.
 */

const SESSION = "k3j2h1a9b0";
const DEV = "/home/dev";
const fake = createFakeFs();
const api = vi.hoisted(() => ({
	home: vi.fn(),
	list: vi.fn(),
	sessions: vi.fn(),
	machines: vi.fn(),
	read: vi.fn(),
	send: vi.fn(),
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
		machines: { list: { query: api.machines } },
		files: {
			home: { query: api.home },
			list: { query: api.list },
			stat: { query: vi.fn() },
			read: { query: api.read },
		},
	},
}));

const FEATURES = ["home", "terminal", "machines", "settings"] as const;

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
	controller: controller
		? {
				device: { id: deviceId(), label: "Desktop", kind: "desktop" },
				attachedAt: 1,
				lastSeenAt: 1,
			}
		: null,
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
	api.home.mockImplementation(async (where?: { session?: string }) => ({
		...fake.home(),
		home: where?.session ? DEV : HOME,
		machine: where?.session ? "vm-web" : undefined,
		user: where?.session ? "dev" : "user",
		places: where?.session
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
	api.list.mockImplementation(
		async (input: { path: string; session?: string }) => {
			const result = await fake.calls.list(input);
			return result;
		},
	);
	api.sessions.mockResolvedValue([sessionOf(true)]);
	api.machines.mockResolvedValue([{ name: "vm-web", ip: "192.168.1.21" }]);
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
		// every call carries the session, which is how the server finds the machine
		expect(api.list).toHaveBeenCalledWith(
			expect.objectContaining({ path: DEV, session: SESSION }),
		);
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
			const { nav } = await places();
			// the host's places, asked for without the session
			await within(nav).findByRole("button", { name: "Shares" });
			expect(api.home).toHaveBeenCalledWith();
			const machine = within(nav).getByRole("button", { name: "vm-web" });
			expect(machine.getAttribute("aria-current")).toBe("true");
			for (const name of ["Home", "Host (/)", "Shares"])
				expect(
					within(nav)
						.getByRole("button", { name })
						.getAttribute("aria-current"),
				).toBeNull();
		});

		it("draws the open machine in the colour that was picked for it", async () => {
			api.machines.mockResolvedValue([
				{ name: "vm-web", ip: "192.168.1.21", color: "#a1b2c3" },
			]);
			renderNative(remoteHref(), { device: "desktop", features: FEATURES });
			const { nav } = await places();
			await waitFor(() => {
				const machine = within(nav).getByRole("button", { name: "vm-web" });
				expect(machine.style.getPropertyValue("--c-dark")).toBe("#a1b2c3");
			});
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

	it("can be left after the session ended under a running upload, which ended with it", async () => {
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
		// the refusal is drawn once more while the frame settles: the button of a moment ago would be gone
		await within(frame).findByText(/is not there any more/);
		await act(() => new Promise((resolve) => setTimeout(resolve, 500)));
		await user.click(
			within(frame).getByRole("button", { name: "Back to your files" }),
		);
		expect(
			await within(frame).findByRole("row", { name: "notes.txt" }),
		).toBeTruthy();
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

	it("a machine without a session cannot be opened: the files are reached through its terminal session", async () => {
		renderNative("/files?target=vm-web", {
			device: "desktop",
			features: FEATURES,
		});
		const frame = await frameOf();
		expect(
			await within(frame).findByText("Cannot open the files of vm-web"),
		).toBeTruthy();
		expect(api.home).not.toHaveBeenCalled();
	});

	it("shows the 'cannot open' state with the server's reason when the machine or its session is not there", async () => {
		api.home.mockRejectedValue(trpcError("Session not found", "NOT_FOUND"));
		renderNative(`/files?target=vm-web&session=${SESSION}`, {
			device: "desktop",
			features: FEATURES,
		});
		const frame = await frameOf();
		expect(
			await within(frame).findByText("Cannot open the files of vm-web"),
		).toBeTruthy();
		expect(within(frame).getByText("Session not found")).toBeTruthy();
	});

	describe("the machine is the session's, not the address's", () => {
		const refusedFrame = async () => {
			const frame = await frameOf();
			await within(frame).findByText("Cannot open the files of vm-web");
			return frame;
		};
		const filesCallsForSession = () =>
			[...api.home.mock.calls, ...api.list.mock.calls].filter(
				([where]) => (where as { session?: string } | undefined)?.session,
			);

		it("refuses a host session named as a machine: the server would serve the host's files under the machine's name", async () => {
			api.sessions.mockResolvedValue([sessionOf(true, "host")]);
			renderNative(remoteHref(), { device: "desktop", features: FEATURES });
			const frame = await refusedFrame();
			expect(
				within(frame).getByText(/runs on the host, not on vm-web/),
			).toBeTruthy();
			expect(
				within(frame).queryByRole("region", { name: "Remote files" }),
			).toBeNull();
			expect(
				within(frame).queryByRole("row", { name: "deploy.sh" }),
			).toBeNull();
			expect(filesCallsForSession()).toEqual([]);
		});

		it("refuses a session of another machine and says which machine it is", async () => {
			api.sessions.mockResolvedValue([sessionOf(true, "vm-db")]);
			renderNative(remoteHref(), { device: "desktop", features: FEATURES });
			const frame = await refusedFrame();
			expect(
				within(frame).getByText(/runs on vm-db, not on vm-web/),
			).toBeTruthy();
			expect(
				within(frame).queryByRole("region", { name: "Remote files" }),
			).toBeNull();
			expect(filesCallsForSession()).toEqual([]);
		});

		it("refuses a session that is not in the list", async () => {
			api.sessions.mockResolvedValue([]);
			renderNative(remoteHref(), { device: "desktop", features: FEATURES });
			const frame = await refusedFrame();
			expect(within(frame).getByText(/is not there any more/)).toBeTruthy();
			expect(filesCallsForSession()).toEqual([]);
		});

		it("asks nothing of the machine until the session list says which machine the session reaches", async () => {
			api.sessions.mockReturnValue(new Promise(() => {}));
			renderNative(remoteHref(), { device: "desktop", features: FEATURES });
			const frame = await frameOf();
			await waitFor(() => expect(api.sessions).toHaveBeenCalled());
			expect(
				within(frame).queryByRole("region", { name: "Remote files" }),
			).toBeNull();
			expect(filesCallsForSession()).toEqual([]);
		});

		it("the refusal offers the way back to the host's own files", async () => {
			const user = userEvent.setup();
			api.sessions.mockResolvedValue([sessionOf(true, "host")]);
			renderNative(remoteHref(), { device: "desktop", features: FEATURES });
			const frame = await refusedFrame();
			await user.click(
				within(frame).getByRole("button", { name: "Back to your files" }),
			);
			expect(
				await within(frame).findByRole("row", { name: "notes.txt" }),
			).toBeTruthy();
		});

		it("the window title names the machine only once the session says it is that machine", async () => {
			api.sessions.mockResolvedValue([sessionOf(true, "host")]);
			renderNative(remoteHref(), { device: "desktop", features: FEATURES });
			await refusedFrame();
			await waitFor(() =>
				expect(document.querySelector(".wm-title")?.textContent).toBe("Files"),
			);
		});

		it("the title of a verified remote view names the machine", async () => {
			renderNative(remoteHref(), { device: "desktop", features: FEATURES });
			const frame = await frameOf();
			await within(frame).findByRole("row", { name: "deploy.sh" });
			expect(document.querySelector(".wm-title")?.textContent).toMatch(
				/^Files on vm-web/,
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
