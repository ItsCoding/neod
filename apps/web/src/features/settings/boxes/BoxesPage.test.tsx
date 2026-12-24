import type { BoxAdoptionState, BoxView } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { confirmRequiredError, trpcError } from "@/test/errors";
import { mockViewport } from "@/test/media";
import { BoxesPage } from "./BoxesPage";
import { run } from "./hardware/test-fixtures";

const api = vi.hoisted(() => ({
	auth: { confirm: { mutate: vi.fn() } },
	features: { list: { query: vi.fn() } },
	totp: { status: { query: vi.fn() } },
	hwcheck: { history: { query: vi.fn() } },
	boxes: {
		list: { query: vi.fn() },
		watch: { subscribe: vi.fn() },
		addStart: { mutate: vi.fn() },
		addState: { query: vi.fn() },
		addCancel: { mutate: vi.fn() },
		remove: { mutate: vi.fn() },
		reboot: { mutate: vi.fn() },
		shutdown: { mutate: vi.fn() },
		wake: { mutate: vi.fn() },
		updateRetry: { mutate: vi.fn() },
		setTerminal: { mutate: vi.fn() },
		rename: { mutate: vi.fn() },
	},
	look: {
		custom: {
			list: { query: vi.fn() },
			add: { mutate: vi.fn() },
			remove: { mutate: vi.fn() },
		},
	},
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

const HOUR = 3_600_000;
const COMMAND =
	"curl -fsSL http://192.168.1.10:3000/api/boxes/setup/x7q2 | sudo sh";

const local: BoxView = {
	id: "local",
	name: "neo-host",
	color: "blue",
	address: "192.168.1.10",
	link: "online",
	since: Date.now() - 5 * HOUR,
	reason: null,
	release: "0.9.4",
	memoryBytes: 32_000_000_000,
	memoryFreeBytes: null,
	diskBytes: null,
	diskFreeBytes: null,
	threads: 8,
	terminalEnabled: true,
	canWake: false,
};
const second: BoxView = {
	...local,
	id: "box-00000b02",
	name: "box-2",
	color: "green",
	address: "192.168.1.11",
	memoryBytes: 16_000_000_000,
	diskFreeBytes: 480_000_000_000,
	canWake: true,
};
const offline: BoxView = {
	...second,
	link: "offline",
	since: Date.now() - 3 * HOUR,
	reason: "No answer",
};
const mismatch: BoxView = { ...second, link: "mismatch", release: "0.9.3" };
const refused: BoxView = {
	...second,
	link: "refused",
	reason: "The host key changed",
};

function renderPage() {
	const root = createRootRoute();
	const routeTree = root.addChildren([
		createRoute({
			getParentRoute: () => root,
			path: "/settings/boxes",
			component: BoxesPage,
		}),
	]);
	const router = createRouter({
		routeTree,
		history: createMemoryHistory({ initialEntries: ["/settings/boxes"] }),
	});
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	lastClient = client;
	return render(
		<QueryClientProvider client={client}>
			<ToastProvider>
				<ConfirmProvider>
					<RouterProvider router={router} />
				</ConfirmProvider>
			</ToastProvider>
		</QueryClientProvider>,
	);
}

const dialog = () => within(screen.getByRole("dialog"));
/** The cache of the page rendered last. */
let lastClient: QueryClient;
const card = (name: string) => within(screen.getByRole("article", { name }));
/** What the watch subscription was given, so a test can push a new list as the server does. */
let push: (items: BoxView[]) => void = () => {};

beforeEach(() => {
	mockViewport(true);
	api.features.list.query.mockReset().mockResolvedValue(["settings"]);
	api.totp.status.query
		.mockReset()
		.mockResolvedValue({ enabled: false, recoveryCodesRemaining: 0 });
	api.auth.confirm.mutate.mockReset().mockResolvedValue({ csrfToken: "fresh" });
	api.hwcheck.history.query.mockReset().mockResolvedValue([]);
	api.boxes.list.query.mockReset().mockResolvedValue([local]);
	api.boxes.watch.subscribe
		.mockReset()
		.mockImplementation((_input, handlers) => {
			push = handlers.onData;
			return { unsubscribe: vi.fn() };
		});
	api.boxes.addStart.mutate.mockReset().mockResolvedValue({
		id: "box-00000c03",
		command: COMMAND,
		expiresAt: Date.now() + 30 * 60_000,
	});
	api.boxes.addState.query
		.mockReset()
		.mockResolvedValue("waiting" satisfies BoxAdoptionState);
	api.boxes.addCancel.mutate.mockReset().mockResolvedValue(undefined);
	api.boxes.remove.mutate.mockReset().mockResolvedValue({ released: true });
	api.boxes.reboot.mutate.mockReset().mockResolvedValue(undefined);
	api.boxes.shutdown.mutate.mockReset().mockResolvedValue(undefined);
	api.boxes.setTerminal.mutate.mockReset().mockResolvedValue({ applied: true });
	api.boxes.wake.mutate.mockReset().mockResolvedValue(undefined);
	api.boxes.updateRetry.mutate.mockReset().mockResolvedValue(undefined);
	api.boxes.rename.mutate.mockReset().mockResolvedValue(undefined);
	api.look.custom.list.query.mockReset().mockResolvedValue([]);
});

describe("Settings > Boxes with no box added", () => {
	it("shows this box and offers to add a second one, with what it needs", async () => {
		renderPage();
		const own = await screen.findByRole("article", { name: "neo-host" });
		expect(within(own).getByText("This box")).toBeTruthy();
		expect(within(own).getByText("Online")).toBeTruthy();
		expect(within(own).getByText("neod 0.9.4")).toBeTruthy();
		expect(
			within(own).getByText("To reboot neo-host, use Updates."),
		).toBeTruthy();
		// none of the actions of another box
		expect(within(own).queryByRole("button", { name: "Reboot" })).toBeNull();
		expect(screen.getByText("Add a second box")).toBeTruthy();
		expect(screen.getByText("A computer with Debian 13")).toBeTruthy();
		expect(screen.getByRole("button", { name: "Add a box" })).toBeTruthy();
	});

	it("says so when the list cannot be read", async () => {
		api.boxes.list.query.mockRejectedValue(
			trpcError("Boxes are not available on this host", "UNAVAILABLE"),
		);
		renderPage();
		expect(await screen.findByText("Could not load the boxes")).toBeTruthy();
		expect(
			screen.getByText("Boxes are not available on this host"),
		).toBeTruthy();
	});

	it("is axe clean", async () => {
		const { container } = renderPage();
		await screen.findByRole("article", { name: "neo-host" });
		expect((await axe(container)).violations).toEqual([]);
	});
});

describe("Settings > Boxes with a box added", () => {
	it("shows both boxes: the online one with its facts and its actions, and no add card", async () => {
		api.boxes.list.query.mockResolvedValue([local, second]);
		renderPage();
		const box = await screen.findByRole("article", { name: "box-2" });
		expect(within(box).getByText("Online")).toBeTruthy();
		expect(within(box).getByText("192.168.1.11")).toBeTruthy();
		expect(within(box).getByText("neod 0.9.4")).toBeTruthy();
		expect(within(box).getByText("Same as neo-host")).toBeTruthy();
		expect(within(box).getByText("16 GB")).toBeTruthy();
		expect(within(box).getByText("480 GB free")).toBeTruthy();
		for (const name of ["Reboot", "Shut down", "Remove"]) {
			const button = within(box).getByRole("button", { name });
			expect(button.getAttribute("aria-disabled")).not.toBe("true");
		}
		expect(screen.queryByRole("button", { name: "Add a box" })).toBeNull();
		expect(screen.queryByText("Add a second box")).toBeNull();
	});

	it("follows the live list: an offline box shows its banner and a wake button", async () => {
		api.boxes.list.query.mockResolvedValue([local, second]);
		renderPage();
		await screen.findByRole("article", { name: "box-2" });
		await waitFor(() => expect(api.boxes.watch.subscribe).toHaveBeenCalled());
		act(() => push([local, offline]));
		const box = card("box-2");
		expect(await box.findByText(/^Offline since/)).toBeTruthy();
		expect(
			box.getByText("box-2 has been offline since", { exact: false }),
		).toBeTruthy();
		expect(box.getByRole("button", { name: "Wake box-2" })).toBeTruthy();
		// the buttons that need it online say why
		const reboot = box.getByRole("button", { name: "Reboot" });
		expect(reboot.getAttribute("aria-disabled")).toBe("true");
		expect(
			box.getByText(/box-2 is offline\. Those buttons are off/),
		).toBeTruthy();
		// it comes back
		act(() => push([local, second]));
		expect(await box.findByText("Online")).toBeTruthy();
		expect(box.queryByRole("button", { name: "Wake box-2" })).toBeNull();
	});

	it("says that Docker does not answer while an online box has none, and no longer once it does", async () => {
		api.boxes.list.query.mockResolvedValue([
			local,
			{ ...second, docker: null },
		]);
		renderPage();
		await screen.findByRole("article", { name: "box-2" });
		await waitFor(() => expect(api.boxes.watch.subscribe).toHaveBeenCalled());
		const box = card("box-2");
		const note = "Docker on box-2 is not answering yet.";
		expect(await box.findByText(note)).toBeTruthy();
		act(() =>
			push([
				local,
				{ ...second, docker: { version: "28.5.1", compose: "2.40.0" } },
			]),
		);
		await waitFor(() => expect(box.queryByText(note)).toBeNull());
		// a box that has not said, and one that is away, are not told about
		act(() => push([local, second]));
		expect(box.queryByText(note)).toBeNull();
		act(() => push([local, { ...offline, docker: null }]));
		expect(await box.findByText(/^Offline since/)).toBeTruthy();
		expect(box.queryByText(note)).toBeNull();
	});

	it("sends a wake signal to an offline box that can be woken", async () => {
		const user = userEvent.setup();
		api.boxes.list.query.mockResolvedValue([local, offline]);
		renderPage();
		await user.click(await screen.findByRole("button", { name: "Wake box-2" }));
		await waitFor(() =>
			expect(api.boxes.wake.mutate).toHaveBeenCalledWith({ id: second.id }),
		);
		expect(await screen.findByText(/Sent a wake signal to box-2/)).toBeTruthy();
	});

	it("tells the power button when an offline box cannot be woken", async () => {
		api.boxes.list.query.mockResolvedValue([
			local,
			{ ...offline, canWake: false },
		]);
		renderPage();
		const box = within(await screen.findByRole("article", { name: "box-2" }));
		expect(box.queryByRole("button", { name: "Wake box-2" })).toBeNull();
		expect(box.getByText(/press its power button/)).toBeTruthy();
	});

	it("shows a version mismatch, names both versions and keeps the power buttons off", async () => {
		api.boxes.list.query.mockResolvedValue([local, mismatch]);
		renderPage();
		const box = within(await screen.findByRole("article", { name: "box-2" }));
		expect(box.getByText("Version mismatch")).toBeTruthy();
		expect(
			box.getByText("box-2 runs 0.9.3, but neo-host runs 0.9.4"),
		).toBeTruthy();
		expect(box.getByText("neo-host has 0.9.4")).toBeTruthy();
		expect(
			box
				.getByRole("button", { name: "Shut down" })
				.getAttribute("aria-disabled"),
		).toBe("true");
		expect(
			box.getAllByText(
				/Update box-2 first: its version does not match neo-host/,
			).length,
		).toBeGreaterThan(0);
		// it can still be removed
		expect(
			box.getByRole("button", { name: "Remove" }).getAttribute("aria-disabled"),
		).not.toBe("true");
	});

	it("says a box is being updated, keeps its buttons off, and offers nothing to press", async () => {
		api.boxes.list.query.mockResolvedValue([
			local,
			{
				...mismatch,
				update: {
					step: "installing",
					message: "Installing release 0.9.4 on box-2",
				},
			},
		]);
		renderPage();
		const box = within(await screen.findByRole("article", { name: "box-2" }));
		expect(box.getByText("Updating")).toBeTruthy();
		expect(box.getByText("box-2 is being updated")).toBeTruthy();
		expect(box.getByText(/Installing release 0.9.4 on box-2/)).toBeTruthy();
		expect(box.queryByRole("button", { name: "Try again" })).toBeNull();
		expect(
			box.getByRole("button", { name: "Reboot" }).getAttribute("aria-disabled"),
		).toBe("true");
		expect(box.getAllByText(/box-2 is being updated\./).length).toBeGreaterThan(
			0,
		);
	});

	it("shows an update that failed, with its reason, and Try again starts it once more", async () => {
		api.boxes.list.query.mockResolvedValue([
			local,
			{
				...mismatch,
				update: {
					step: "failed",
					message: "box-2: There is not enough free disk space for the release",
				},
			},
		]);
		renderPage();
		const box = within(await screen.findByRole("article", { name: "box-2" }));
		expect(box.getByText("box-2 could not be updated")).toBeTruthy();
		expect(
			box.getByText(/There is not enough free disk space for the release/),
		).toBeTruthy();
		await userEvent
			.setup()
			.click(box.getByRole("button", { name: "Try again" }));
		await waitFor(() =>
			expect(api.boxes.updateRetry.mutate).toHaveBeenCalledWith({
				id: second.id,
			}),
		);
	});

	it("shows a refused box with the reason it gives", async () => {
		api.boxes.list.query.mockResolvedValue([local, refused]);
		renderPage();
		const box = within(await screen.findByRole("article", { name: "box-2" }));
		expect(box.getByText("Refused")).toBeTruthy();
		expect(box.getByText("box-2 was refused")).toBeTruthy();
		expect(box.getByText(/The host key changed/)).toBeTruthy();
	});

	it("shows a box that is connecting without actions that need it", async () => {
		api.boxes.list.query.mockResolvedValue([
			local,
			{ ...second, link: "connecting" },
		]);
		renderPage();
		const box = within(await screen.findByRole("article", { name: "box-2" }));
		expect(box.getByText("Connecting")).toBeTruthy();
		expect(
			box.getByRole("button", { name: "Reboot" }).getAttribute("aria-disabled"),
		).toBe("true");
	});

	it("is axe clean with two boxes and with an offline one", async () => {
		api.boxes.list.query.mockResolvedValue([local, offline]);
		const { container } = renderPage();
		await screen.findByRole("article", { name: "box-2" });
		expect((await axe(container)).violations).toEqual([]);
	});
});

describe("rebooting, switching off and removing a box", () => {
	beforeEach(() => {
		api.boxes.list.query.mockResolvedValue([local, second]);
	});

	it("asks before a reboot, names the box and reboots it", async () => {
		const user = userEvent.setup();
		renderPage();
		const box = within(await screen.findByRole("article", { name: "box-2" }));
		await user.click(box.getByRole("button", { name: "Reboot" }));
		expect(dialog().getByText("Reboot box-2?")).toBeTruthy();
		await user.click(dialog().getByRole("button", { name: "Reboot box-2" }));
		await waitFor(() =>
			expect(api.boxes.reboot.mutate).toHaveBeenCalledWith({ id: second.id }),
		);
		expect(await screen.findByText(/box-2 is rebooting/)).toBeTruthy();
	});

	it("asks for the password first when the server wants it, then shuts the box down", async () => {
		const user = userEvent.setup();
		api.boxes.shutdown.mutate
			.mockRejectedValueOnce(confirmRequiredError())
			.mockResolvedValueOnce(undefined);
		renderPage();
		const box = within(await screen.findByRole("article", { name: "box-2" }));
		await user.click(box.getByRole("button", { name: "Shut down" }));
		await user.click(dialog().getByRole("button", { name: "Shut down box-2" }));
		await user.type(await screen.findByLabelText("Password"), "pw");
		await user.click(screen.getByRole("button", { name: "Confirm" }));
		await waitFor(() =>
			expect(api.boxes.shutdown.mutate).toHaveBeenCalledTimes(2),
		);
		expect(api.auth.confirm.mutate).toHaveBeenCalledWith({ password: "pw" });
	});

	it("leaves the box alone when the dialog is cancelled", async () => {
		const user = userEvent.setup();
		renderPage();
		const box = within(await screen.findByRole("article", { name: "box-2" }));
		await user.click(box.getByRole("button", { name: "Reboot" }));
		await user.click(dialog().getByRole("button", { name: "Cancel" }));
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect(api.boxes.reboot.mutate).not.toHaveBeenCalled();
	});

	it("shows why a reboot was refused and keeps the dialog open", async () => {
		const user = userEvent.setup();
		api.boxes.reboot.mutate.mockRejectedValue(
			trpcError("box-2 did not answer", "UNAVAILABLE"),
		);
		renderPage();
		const box = within(await screen.findByRole("article", { name: "box-2" }));
		await user.click(box.getByRole("button", { name: "Reboot" }));
		await user.click(dialog().getByRole("button", { name: "Reboot box-2" }));
		expect(await dialog().findByText("box-2 did not answer")).toBeTruthy();
	});

	it("removes a box after asking, with the password, and says so", async () => {
		const user = userEvent.setup();
		api.boxes.remove.mutate
			.mockRejectedValueOnce(confirmRequiredError())
			.mockResolvedValueOnce({ released: true });
		renderPage();
		const box = within(await screen.findByRole("article", { name: "box-2" }));
		await user.click(box.getByRole("button", { name: "Remove" }));
		expect(dialog().getByText("Remove box-2?")).toBeTruthy();
		await user.click(dialog().getByRole("button", { name: "Remove box-2" }));
		await user.type(await screen.findByLabelText("Password"), "pw");
		await user.click(screen.getByRole("button", { name: "Confirm" }));
		await waitFor(() =>
			expect(api.boxes.remove.mutate).toHaveBeenLastCalledWith({
				id: second.id,
				forget: false,
			}),
		);
		expect(await screen.findByText(/box-2 was removed/)).toBeTruthy();
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
	});

	it("offers to forget the machines when the panel still lists some on the box", async () => {
		const user = userEvent.setup();
		api.boxes.remove.mutate
			.mockRejectedValueOnce(
				trpcError(
					"neod still lists 2 machines on box-2. Remove them first, or choose to forget them",
					"CONFLICT",
					"CONFLICT",
				),
			)
			.mockResolvedValueOnce({ released: true });
		renderPage();
		const box = within(await screen.findByRole("article", { name: "box-2" }));
		await user.click(box.getByRole("button", { name: "Remove" }));
		expect(dialog().queryByRole("checkbox")).toBeNull();
		await user.click(dialog().getByRole("button", { name: "Remove box-2" }));
		expect(await dialog().findByText(/still lists 2 machines/)).toBeTruthy();
		const forget = dialog().getByRole("checkbox", { name: /Forget them/ });
		// the button waits for the tick
		expect(
			dialog()
				.getByRole("button", { name: "Remove box-2" })
				.getAttribute("aria-disabled"),
		).toBe("true");
		await user.click(forget);
		await user.click(dialog().getByRole("button", { name: "Remove box-2" }));
		await waitFor(() =>
			expect(api.boxes.remove.mutate).toHaveBeenLastCalledWith({
				id: second.id,
				forget: true,
			}),
		);
	});

	it("gives the command to run on a box that could not let go of its key", async () => {
		const user = userEvent.setup();
		api.boxes.list.query.mockResolvedValue([local, offline]);
		api.boxes.remove.mutate.mockResolvedValue({ released: false });
		renderPage();
		const box = within(await screen.findByRole("article", { name: "box-2" }));
		await user.click(box.getByRole("button", { name: "Remove" }));
		expect(dialog().getByText(/sudo neo box leave/)).toBeTruthy();
		await user.click(dialog().getByRole("button", { name: "Remove box-2" }));
		expect(await dialog().findByText("box-2 still holds its key")).toBeTruthy();
		expect(dialog().getByText("sudo neo box leave")).toBeTruthy();
		await user.click(dialog().getByRole("button", { name: "Done" }));
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
	});
});

describe("adding a box", () => {
	async function openAdd() {
		const user = userEvent.setup();
		renderPage();
		await user.click(await screen.findByRole("button", { name: "Add a box" }));
		return user;
	}
	async function toCommand(user: ReturnType<typeof userEvent.setup>) {
		await user.click(dialog().getByRole("button", { name: "Next" }));
	}

	it("starts with a name and a colour and shows how the chip will look", async () => {
		const user = await openAdd();
		expect(dialog().getByLabelText("Name")).toHaveProperty("value", "box-2");
		const input = dialog().getByLabelText("Name");
		await user.clear(input);
		await user.type(input, "nas-two");
		await user.click(dialog().getByRole("radio", { name: "Violet" }));
		expect(dialog().getByText("nas-two")).toBeTruthy();
		const chip = [
			...document.querySelectorAll<HTMLElement>(".bx-chip[data-colour]"),
		].find((c) => c.textContent === "nas-two");
		expect(chip?.style.getPropertyValue("--c-dark")).toBe("#a78bfa");
	});

	it("refuses an empty name, a bad one and one that is already used, with the reason", async () => {
		api.boxes.list.query.mockResolvedValue([local, second]);
		// with a box added there is no add button: open the dialog through a host that has none
		api.boxes.list.query.mockResolvedValue([local]);
		const user = await openAdd();
		const input = dialog().getByLabelText("Name");
		await user.clear(input);
		expect(
			dialog()
				.getByRole("button", { name: "Next" })
				.getAttribute("aria-disabled"),
		).toBe("true");
		await user.type(input, "bad/name");
		expect(
			(await dialog().findAllByText(/Use letters, digits/))[0],
		).toBeTruthy();
		await user.clear(input);
		await user.type(input, "NEO-HOST");
		expect(
			(await dialog().findAllByText("That name is already in use."))[0],
		).toBeTruthy();
		expect(api.boxes.addStart.mutate).not.toHaveBeenCalled();
	});

	it("asks for the password, then shows the command with a copy button and the time left", async () => {
		const user = userEvent.setup();
		api.boxes.addStart.mutate
			.mockRejectedValueOnce(confirmRequiredError())
			.mockResolvedValueOnce({
				id: "box-00000c03",
				command: COMMAND,
				expiresAt: Date.now() + 30 * 60_000,
			});
		renderPage();
		await user.click(await screen.findByRole("button", { name: "Add a box" }));
		await toCommand(user);
		await user.type(await screen.findByLabelText("Password"), "pw");
		await user.click(screen.getByRole("button", { name: "Confirm" }));
		expect(await dialog().findByText("Run this on box-2")).toBeTruthy();
		expect(api.boxes.addStart.mutate).toHaveBeenLastCalledWith({
			name: "box-2",
			color: "green",
		});
		expect(dialog().getByTestId("bx-command").textContent).toBe(COMMAND);
		expect(dialog().getByText("Waiting for box-2 to call in…")).toBeTruthy();
		expect(dialog().getByText(/^(29|30):\d\d$/)).toBeTruthy();
		expect(dialog().getByText(/runs out in 30 minutes/)).toBeTruthy();
		expect(dialog().getByRole("button", { name: "Copy" })).toBeTruthy();
	});

	it("copies the command", async () => {
		const user = await openAdd();
		await toCommand(user);
		await user.click(await dialog().findByRole("button", { name: "Copy" }));
		// user-event's own clipboard takes what the page copied
		expect(await navigator.clipboard.readText()).toBe(COMMAND);
		expect(await screen.findByText(/Copied/)).toBeTruthy();
	});

	it("does not say Copied when the page cannot copy (plain http): it selects the line and says so", async () => {
		const user = await openAdd();
		await toCommand(user);
		const clipboard = vi
			.spyOn(navigator, "clipboard", "get")
			.mockReturnValue(undefined as unknown as Clipboard);
		try {
			await user.click(await dialog().findByRole("button", { name: "Copy" }));
			expect(await screen.findByText(/Could not copy/)).toBeTruthy();
			expect(screen.queryByText(/Copied/)).toBeNull();
			expect(window.getSelection()?.toString()).toBe(COMMAND);
		} finally {
			clipboard.mockRestore();
		}
	});

	it("does not say Copied when the clipboard refuses the text", async () => {
		const user = await openAdd();
		await toCommand(user);
		const clipboard = vi.spyOn(navigator, "clipboard", "get").mockReturnValue({
			writeText: () => Promise.reject(new Error("denied")),
		} as unknown as Clipboard);
		try {
			await user.click(await dialog().findByRole("button", { name: "Copy" }));
			expect(await screen.findByText(/Could not copy/)).toBeTruthy();
			expect(screen.queryByText(/Copied/)).toBeNull();
		} finally {
			clipboard.mockRestore();
		}
	});

	it("ends the offer when the dialog is cancelled while the box is still being waited for", async () => {
		const user = await openAdd();
		await toCommand(user);
		await dialog().findByText("Waiting for box-2 to call in…");
		await user.click(dialog().getByRole("button", { name: "Cancel" }));
		await waitFor(() =>
			expect(api.boxes.addCancel.mutate).toHaveBeenCalledWith({
				id: "box-00000c03",
			}),
		);
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
	});

	it("does not cancel an adoption that is already installing when the dialog is closed", async () => {
		api.boxes.addState.query.mockResolvedValue("installing");
		const user = await openAdd();
		await toCommand(user);
		expect(await dialog().findByText("box-2 is calling in")).toBeTruthy();
		expect(
			dialog().getByText(/shows up in the list when it is done/),
		).toBeTruthy();
		expect(dialog().queryByRole("button", { name: "Cancel" })).toBeNull();
		await user.click(
			dialog().getAllByRole("button", { name: "Close" }).at(-1) as HTMLElement,
		);
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect(api.boxes.addCancel.mutate).not.toHaveBeenCalled();
	});

	it("shows the same while the panel connects", async () => {
		api.boxes.addState.query.mockResolvedValue("connecting");
		const user = await openAdd();
		await toCommand(user);
		expect(await dialog().findByText("box-2 is calling in")).toBeTruthy();
	});

	it("shows the box that was added when it is done", async () => {
		api.boxes.addState.query.mockResolvedValue("done");
		api.boxes.list.query.mockResolvedValueOnce([local]);
		const user = await openAdd();
		api.boxes.list.query.mockResolvedValue([
			local,
			{ ...second, id: "box-00000c03" },
		]);
		await toCommand(user);
		expect(await dialog().findByText("box-2 is connected")).toBeTruthy();
		expect(await dialog().findByText("192.168.1.11")).toBeTruthy();
		await user.click(dialog().getByRole("button", { name: "Done" }));
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect(api.boxes.addCancel.mutate).not.toHaveBeenCalled();
	});

	it("says the code ran out and makes a new command", async () => {
		api.boxes.addState.query.mockResolvedValueOnce("expired");
		const user = await openAdd();
		await toCommand(user);
		expect(await dialog().findByText("The code ran out")).toBeTruthy();
		api.boxes.addState.query.mockResolvedValue("waiting");
		api.boxes.addStart.mutate.mockResolvedValue({
			id: "box-00000d04",
			command: `${COMMAND} --again`,
			expiresAt: Date.now() + 30 * 60_000,
		});
		await user.click(
			dialog().getByRole("button", { name: "Make a new command" }),
		);
		await waitFor(() =>
			expect(dialog().getByTestId("bx-command").textContent).toContain(
				"--again",
			),
		);
		// the old offer was let go first
		expect(api.boxes.addCancel.mutate).toHaveBeenCalledWith({
			id: "box-00000c03",
		});
	});

	it("shows why an adoption failed", async () => {
		api.boxes.addState.query.mockResolvedValue({
			failed: "The computer that answered is not the one that was set up",
		});
		const user = await openAdd();
		await toCommand(user);
		expect(await dialog().findByText("box-2 could not be added")).toBeTruthy();
		expect(
			dialog().getByText(
				"The computer that answered is not the one that was set up",
			),
		).toBeTruthy();
		expect(
			dialog().getByRole("button", { name: "Make a new command" }),
		).toBeTruthy();
	});

	it("shows the server's reason when the command cannot be made", async () => {
		api.boxes.addStart.mutate.mockRejectedValue(
			trpcError("That name is already in use", "CONFLICT"),
		);
		const user = await openAdd();
		await toCommand(user);
		expect(
			await dialog().findByText("That name is already in use"),
		).toBeTruthy();
		expect(dialog().getByRole("button", { name: "Next" })).toBeTruthy();
	});

	it("has an axe clean dialog in each step", async () => {
		const user = await openAdd();
		expect((await axe(document.body)).violations).toEqual([]);
		await toCommand(user);
		await dialog().findByText("Waiting for box-2 to call in…");
		expect((await axe(document.body)).violations).toEqual([]);
	});
});

describe("on a phone", () => {
	it("shows the card and the add card without the page header", async () => {
		mockViewport(false);
		renderPage();
		expect(
			await screen.findByRole("article", { name: "neo-host" }),
		).toBeTruthy();
		expect(screen.getByRole("button", { name: "Add a box" })).toBeTruthy();
	});
});

describe("the terminal switch of a box", () => {
	beforeEach(() => {
		api.boxes.list.query.mockResolvedValue([local, second]);
	});

	const terminalSwitch = (box: ReturnType<typeof card>) =>
		box.getByRole("switch", { name: "Terminal" });

	it("shows the switch on the added box, on, and not on this box", async () => {
		renderPage();
		await screen.findByRole("article", { name: "box-2" });
		const box = card("box-2");
		expect((terminalSwitch(box) as HTMLInputElement).checked).toBe(true);
		expect(
			within(screen.getByRole("article", { name: "neo-host" })).queryByRole(
				"switch",
				{ name: "Terminal" },
			),
		).toBeNull();
	});

	it("asks before switching it off, with the password, and says what happens", async () => {
		const user = userEvent.setup();
		api.boxes.setTerminal.mutate
			.mockRejectedValueOnce(confirmRequiredError())
			.mockResolvedValueOnce({ applied: true });
		renderPage();
		await screen.findByRole("article", { name: "box-2" });
		await user.click(terminalSwitch(card("box-2")));
		expect(
			dialog().getByText("Switch off the terminal of box-2?"),
		).toBeTruthy();
		expect(dialog().getByText(/open terminals to box-2 close/i)).toBeTruthy();
		await user.click(
			dialog().getByRole("button", { name: "Switch off the terminal" }),
		);
		await user.type(await screen.findByLabelText("Password"), "pw");
		await user.click(screen.getByRole("button", { name: "Confirm" }));
		await waitFor(() =>
			expect(api.boxes.setTerminal.mutate).toHaveBeenLastCalledWith({
				id: second.id,
				enabled: false,
			}),
		);
		expect(await screen.findByText(/terminal of box-2 is off/i)).toBeTruthy();
	});

	it("leaves it on when the dialog is cancelled", async () => {
		const user = userEvent.setup();
		renderPage();
		await screen.findByRole("article", { name: "box-2" });
		await user.click(terminalSwitch(card("box-2")));
		await user.click(dialog().getByRole("button", { name: "Cancel" }));
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect(api.boxes.setTerminal.mutate).not.toHaveBeenCalled();
		expect((terminalSwitch(card("box-2")) as HTMLInputElement).checked).toBe(
			true,
		);
	});

	it("says when the box could not be asked to put the key away yet", async () => {
		const user = userEvent.setup();
		api.boxes.setTerminal.mutate.mockResolvedValue({ applied: false });
		renderPage();
		await screen.findByRole("article", { name: "box-2" });
		await user.click(terminalSwitch(card("box-2")));
		await user.click(
			dialog().getByRole("button", { name: "Switch off the terminal" }),
		);
		expect(await screen.findByText(/as soon as it is back/i)).toBeTruthy();
	});

	it("switches it on again from the off state", async () => {
		const user = userEvent.setup();
		api.boxes.list.query.mockResolvedValue([
			local,
			{ ...second, terminalEnabled: false },
		]);
		renderPage();
		await screen.findByRole("article", { name: "box-2" });
		expect((terminalSwitch(card("box-2")) as HTMLInputElement).checked).toBe(
			false,
		);
		await user.click(terminalSwitch(card("box-2")));
		expect(dialog().getByText("Switch on the terminal of box-2?")).toBeTruthy();
		await user.click(
			dialog().getByRole("button", { name: "Switch on the terminal" }),
		);
		await waitFor(() =>
			expect(api.boxes.setTerminal.mutate).toHaveBeenCalledWith({
				id: second.id,
				enabled: true,
			}),
		);
	});

	it("switching on needs the box to answer, and says so; switching off does not", async () => {
		api.boxes.list.query.mockResolvedValue([
			local,
			{ ...offline, terminalEnabled: false },
		]);
		const { container } = renderPage();
		await screen.findByRole("article", { name: "box-2" });
		const on = terminalSwitch(card("box-2")) as HTMLInputElement;
		expect(on.disabled).toBe(true);
		expect(
			within(screen.getByRole("article", { name: "box-2" })).getByText(
				/answer to switch the terminal on/i,
			),
		).toBeTruthy();
		expect((await axe(container)).violations).toEqual([]);
	});

	it("an offline box whose terminal is on can still be switched off", async () => {
		api.boxes.list.query.mockResolvedValue([local, offline]);
		renderPage();
		await screen.findByRole("article", { name: "box-2" });
		expect((terminalSwitch(card("box-2")) as HTMLInputElement).disabled).toBe(
			false,
		);
	});

	it("shows why the box refused and keeps the dialog open", async () => {
		const user = userEvent.setup();
		api.boxes.list.query.mockResolvedValue([
			local,
			{ ...second, terminalEnabled: false },
		]);
		api.boxes.setTerminal.mutate.mockRejectedValue(
			trpcError(
				"box-2 did not switch its terminal on. Try again",
				"UNAVAILABLE",
			),
		);
		renderPage();
		await screen.findByRole("article", { name: "box-2" });
		await user.click(terminalSwitch(card("box-2")));
		await user.click(
			dialog().getByRole("button", { name: "Switch on the terminal" }),
		);
		expect(
			await dialog().findByText(/did not switch its terminal on/),
		).toBeTruthy();
	});
});

describe("Settings > Boxes: Check hardware", () => {
	it("opens the check of this box when it is the only one, and says what was last found", async () => {
		api.hwcheck.history.query.mockResolvedValue([run({ box: "local" })]);
		renderPage();
		const own = await screen.findByRole("article", { name: "neo-host" });
		const link = within(own).getByRole("link", {
			name: "Check hardware of neo-host",
		});
		expect(link.getAttribute("href")).toBe("/settings/boxes/check/local");
		expect(await within(own).findByText(/look fine/)).toBeTruthy();
		expect(within(own).getByText("Hardware check")).toBeTruthy();
	});

	it("a check that runs now is told as running, with a way to its progress, not as 'not everything could be judged'", async () => {
		api.hwcheck.history.query.mockResolvedValue([
			run({
				box: "local",
				state: "running",
				verdict: null,
				result: null,
				endedAt: null,
			}),
		]);
		renderPage();
		const own = await screen.findByRole("article", { name: "neo-host" });
		expect(
			await within(own).findByText("A check is running now."),
		).toBeTruthy();
		expect(within(own).queryByText(/judged/)).toBeNull();
		expect(within(own).queryByText("Not shown")).toBeNull();
		expect(within(own).getByText("Running")).toBeTruthy();
		expect(
			within(own)
				.getByRole("link", { name: "See progress" })
				.getAttribute("href"),
		).toBe("/settings/boxes/check/local");
		expect(within(own).queryByRole("link", { name: "See result" })).toBeNull();
	});

	it("says a box was never checked when nothing is saved", async () => {
		renderPage();
		const own = await screen.findByRole("article", { name: "neo-host" });
		expect(
			await within(own).findByText(
				/Never checked\. Tests memory, disk and processor\./,
			),
		).toBeTruthy();
	});

	it("is on the card of an added box, and off with the reason while that box is offline", async () => {
		api.boxes.list.query.mockResolvedValue([local, second]);
		renderPage();
		const box = await screen.findByRole("article", { name: "box-2" });
		expect(
			within(box)
				.getByRole("link", { name: "Check hardware of box-2" })
				.getAttribute("href"),
		).toBe("/settings/boxes/check/box-00000b02");
		// the check history line belongs to the single-box card only
		expect(within(box).queryByText("Hardware check")).toBeNull();
		act(() => push([local, offline]));
		await waitFor(() =>
			expect(
				within(screen.getByRole("article", { name: "box-2" })).queryByRole(
					"link",
					{
						name: /Check hardware/,
					},
				),
			).toBeNull(),
		);
		const button = within(
			screen.getByRole("article", { name: "box-2" }),
		).getByRole("button", {
			name: "Check hardware",
		});
		expect(button.getAttribute("aria-disabled")).toBe("true");
	});
});

describe("editing the name and colour of a box", () => {
	const nameField = () => dialog().getByLabelText("Name") as HTMLInputElement;
	const saveButton = () =>
		dialog().getByRole("button", { name: "Save" }) as HTMLButtonElement;
	async function openEdit(name = "neo-host") {
		const user = userEvent.setup();
		renderPage();
		await user.click(
			await screen.findByRole("button", { name: `Edit ${name}` }),
		);
		return user;
	}

	it("opens on every card, this server's too, with its name and colour", async () => {
		api.boxes.list.query.mockResolvedValue([local, second]);
		const user = await openEdit("box-2");
		expect(dialog().getByRole("heading", { name: "Edit box-2" })).toBeTruthy();
		expect(nameField().value).toBe("box-2");
		expect(document.activeElement).toBe(nameField());
		expect(
			(dialog().getByRole("radio", { name: "Green" }) as HTMLInputElement)
				.checked,
		).toBe(true);
		expect(
			dialog().getByText(/The computer’s network name and its backup folders/),
		).toBeTruthy();
		await user.keyboard("{Escape}");
		expect(screen.queryByRole("dialog")).toBeNull();
		await waitFor(() =>
			expect(document.activeElement).toBe(
				screen.getByRole("button", { name: "Edit box-2" }),
			),
		);
		await user.click(screen.getByRole("button", { name: "Edit neo-host" }));
		expect(nameField().value).toBe("neo-host");
	});

	const noColour = () =>
		dialog().queryByRole("radio", { name: "No colour" }) as HTMLInputElement;
	const tabColour = () =>
		document.querySelector(".bx-ptab")?.hasAttribute("data-colour");

	it("offers this server no colour, also as the way back after one was picked", async () => {
		api.boxes.list.query.mockResolvedValue([
			{ ...local, color: "teal", colorPicked: true },
		]);
		const user = await openEdit();
		expect(noColour().checked).toBe(false);
		expect(tabColour()).toBe(true);
		await user.click(noColour());
		expect(noColour().checked).toBe(true);
		expect(dialog().getByText("Selected: no colour.")).toBeTruthy();
		// one computer: the tab is unmarked again
		expect(tabColour()).toBe(false);
		await user.click(saveButton());
		expect(api.boxes.rename.mutate).toHaveBeenCalledWith({
			id: "local",
			color: null,
		});
	});

	it("shows an unpicked server as without a colour, and no other box has that choice", async () => {
		api.boxes.list.query.mockResolvedValue([local, second]);
		const user = await openEdit();
		expect(noColour().checked).toBe(true);
		// beside a second computer it is told apart anyway
		expect(tabColour()).toBe(true);
		await user.keyboard("{Escape}");
		await user.click(screen.getByRole("button", { name: "Edit box-2" }));
		expect(noColour()).toBeNull();
	});

	it.each([
		["", "Give it a name."],
		[
			"the-second-computer-in-the-cupboard-under-the-stairs",
			"At most 40 characters. This has 52.",
		],
		["at/tic", "Use letters, digits, spaces, dots and dashes."],
		["BOX-2", "That name is already in use."],
		["local", "That name is already in use."],
	])("says why %j cannot be used and keeps Save off", async (typed, why) => {
		api.boxes.list.query.mockResolvedValue([local, second]);
		const user = await openEdit();
		await user.clear(nameField());
		if (typed) await user.type(nameField(), typed);
		expect(dialog().getByRole("alert").textContent).toBe(why);
		expect(nameField().getAttribute("aria-invalid")).toBe("true");
		expect(saveButton().disabled).toBe(true);
		await user.type(nameField(), "{Enter}");
		expect(api.boxes.rename.mutate).not.toHaveBeenCalled();
	});

	it("changes a colour alone without sending the name, also a name longer than a new one may be", async () => {
		const long = `neo-host-${"x".repeat(45)}`;
		api.boxes.list.query.mockResolvedValue([{ ...local, name: long }]);
		const user = await openEdit(long);
		await user.click(dialog().getByRole("radio", { name: "Teal" }));
		expect(dialog().queryByRole("alert")).toBeNull();
		expect(saveButton().disabled).toBe(false);
		await user.click(saveButton());
		expect(api.boxes.rename.mutate).toHaveBeenCalledWith({
			id: "local",
			color: "teal",
		});
	});

	it("shows the new name everywhere at once, and has the terminal's targets read again", async () => {
		api.boxes.list.query.mockResolvedValue([local, second]);
		const user = await openEdit();
		lastClient.setQueryData(["terminal", "targets"], []);
		lastClient.setQueryData(["host", "info"], { hostname: "neo-host" });
		api.boxes.list.query.mockResolvedValue([
			{ ...local, name: "Attic" },
			second,
		]);
		await user.clear(nameField());
		await user.type(nameField(), " Attic {Enter}");
		expect(api.boxes.rename.mutate).toHaveBeenCalledWith({
			id: "local",
			name: "Attic",
			// a rename picks no colour
			color: null,
		});
		// no watch push here: the save reads the list again itself
		await screen.findByRole("article", { name: "Attic" });
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(
			screen.getByText("Attic runs the panel. box-2 works for it."),
		).toBeTruthy();
		expect(
			lastClient.getQueryState(["terminal", "targets"])?.isInvalidated,
		).toBe(true);
		// the menu bar and Home name this server from it
		expect(lastClient.getQueryState(["host", "info"])?.isInvalidated).toBe(
			true,
		);
	});

	it("keeps the dialog and says why when the server refuses", async () => {
		api.boxes.rename.mutate.mockRejectedValue(
			trpcError("That name is already in use", "CONFLICT"),
		);
		const user = await openEdit();
		await user.clear(nameField());
		await user.type(nameField(), "Attic");
		await user.click(saveButton());
		expect(await dialog().findByText("Not saved")).toBeTruthy();
		expect(dialog().getByText("That name is already in use")).toBeTruthy();
		expect(nameField().value).toBe("Attic");
	});

	it("previews the chip with what is typed and picked, and is axe clean", async () => {
		const user = await openEdit();
		await user.clear(nameField());
		await user.type(nameField(), "Attic");
		await user.click(dialog().getByRole("radio", { name: "Orange" }));
		const chip = document.querySelector<HTMLElement>(".dlg .bx-chip");
		expect(chip?.textContent).toBe("Attic");
		expect(chip?.style.getPropertyValue("--c-dark")).toBe("#fb8c3c");
		expect((await axe(document.body)).violations).toEqual([]);
	});
});
