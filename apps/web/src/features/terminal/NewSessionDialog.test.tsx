import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	act,
	fireEvent,
	render,
	screen,
	waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { NewSessionDialog } from "./NewSessionDialog";
import { passwordSignIn, server } from "./servers/fixtures.test.support";

const mocks = vi.hoisted(() => ({
	targets: vi.fn(),
	create: vi.fn(),
	go: vi.fn(),
	features: vi.fn(),
	servers: vi.fn(),
	machines: vi.fn(),
	boxes: vi.fn(),
	settings: vi.fn(),
	save: vi.fn(),
}));

// what the list of machines without terminal access reads
vi.mock("@/lib/features", () => ({ useFeatures: () => mocks.features() }));
vi.mock("@/features/access/useAccess", () => ({ useAccess: () => undefined }));
vi.mock("@/features/machines/queries", () => ({
	machinesKey: ["machines"],
	fetchMachines: mocks.machines,
}));
vi.mock("@/features/machines/useMachineBoxes", () => ({
	useMachineBoxes: () => mocks.boxes(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		sshServers: { list: { query: mocks.servers } },
		terminal: {
			targets: { list: { query: mocks.targets } },
			sessions: { create: { mutate: mocks.create } },
			settings: {
				get: { query: mocks.settings },
				set: { mutate: mocks.save },
			},
		},
	},
}));
vi.mock("@/components/shell/nav", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/components/shell/nav")>()),
	useGo: () => mocks.go,
}));
// the router is not part of this test: the links are the real ones, over a router that goes nowhere
vi.mock("@tanstack/react-router", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tanstack/react-router")>()),
	useRouterState: () => "/",
	useRouter: () => ({ history: { push: () => {} } }),
}));

const WEB = "0123456789ab";
const TARGETS = [
	{ id: "host", label: "This host", kind: "host" },
	{ id: "dev-box", label: "dev-box", kind: "vm", state: "available" },
	{ id: WEB, label: "webapp-web-1", kind: "container", stack: "webapp" },
];

function renderDialog(
	props: {
		initialTarget?: string;
		onOpenChange?: (open: boolean) => void;
	} = {},
) {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	return render(
		<QueryClientProvider client={queryClient}>
			<ToastProvider>
				<NewSessionDialog open onOpenChange={() => {}} {...props} />
			</ToastProvider>
		</QueryClientProvider>,
	);
}

beforeEach(() => {
	localStorage.clear();
	mocks.settings.mockReset();
	mocks.save.mockReset();
	mocks.targets.mockReset().mockResolvedValue(TARGETS);
	mocks.create.mockReset().mockResolvedValue({ id: "abc1234567" });
	mocks.go.mockReset();
	mocks.features.mockReset().mockReturnValue(["terminal"]);
	mocks.servers.mockReset().mockResolvedValue([]);
	mocks.machines.mockReset().mockResolvedValue([]);
	mocks.boxes
		.mockReset()
		.mockReturnValue({ multi: false, boxes: [], byId: new Map() });
});

describe("New terminal session: a machine without terminal access", () => {
	it("closes when the machine's page is opened, so it does not stay over that page", async () => {
		mocks.features.mockReturnValue(["terminal", "terminal.vms", "machines"]);
		mocks.machines.mockResolvedValue([
			{ name: "media-server", box: "local", offline: false },
		]);
		const [host, ...rest] = TARGETS;
		mocks.targets.mockResolvedValue([{ ...host, secondBox: true }, ...rest]);
		const onOpenChange = vi.fn();
		const user = userEvent.setup();
		renderDialog({ onOpenChange });
		const link = await screen.findByRole("link", {
			name: "Set up terminal access for media-server",
		});
		// opened in a new tab or window: this page stays where it is, and so does the dialog
		for (const key of ["Meta", "Control", "Shift"]) {
			await user.keyboard(`{${key}>}`);
			await user.click(link);
			await user.keyboard(`{/${key}}`);
		}
		expect(onOpenChange).not.toHaveBeenCalled();
		await user.click(link);
		expect(onOpenChange).toHaveBeenCalledWith(false);
	});

	it("with one box the dialog is as it was: no set-up list, and nothing more is asked", async () => {
		mocks.features.mockReturnValue(["terminal", "terminal.vms", "machines"]);
		mocks.machines.mockResolvedValue([
			{ name: "media-server", box: "local", offline: false },
		]);
		renderDialog();
		await screen.findByText("This host", { selector: "b" });
		expect(mocks.targets).toHaveBeenCalledTimes(1);
		expect(mocks.machines).not.toHaveBeenCalled();
		expect(mocks.boxes).not.toHaveBeenCalled();
		expect(screen.queryByText("No terminal access yet")).toBeNull();
	});
});

describe("New terminal session: containers", () => {
	it("lists the running containers as targets, with their stack", async () => {
		renderDialog();
		expect(await screen.findByText("webapp-web-1")).toBeTruthy();
		expect(screen.getByText("Stack webapp")).toBeTruthy();
		expect(screen.getByText("dev-box")).toBeTruthy();
	});

	it("a container has no start directory or start command, and the session is named like it", async () => {
		const user = userEvent.setup();
		renderDialog();
		expect(await screen.findByLabelText(/Start command/)).toBeTruthy();
		await user.click(
			await screen.findByRole("radio", { name: /webapp-web-1/ }),
		);
		expect(screen.queryByLabelText(/Start command/)).toBeNull();
		expect(screen.queryByLabelText(/Start directory/)).toBeNull();
		await user.click(screen.getByRole("button", { name: "Create session" }));
		await waitFor(() =>
			expect(mocks.create).toHaveBeenCalledWith({
				target: WEB,
				name: "webapp-web-1",
				named: false,
			}),
		);
		await waitFor(() =>
			expect(mocks.go).toHaveBeenCalledWith("/terminal/abc1234567"),
		);
	});

	it("the host still takes a directory and a command", async () => {
		const user = userEvent.setup();
		renderDialog();
		await user.type(await screen.findByLabelText(/Start command/), "ls");
		await user.click(screen.getByRole("button", { name: "Create session" }));
		await waitFor(() =>
			expect(mocks.create).toHaveBeenCalledWith({
				target: "host",
				command: "ls",
				// nothing typed: the automatic name, which gives way to what runs there (card 14, 3.5)
				name: "Host shell",
				named: false,
			}),
		);
		expect(localStorage.getItem("neo-terminal-last-target")).toBe("host");
	});

	it("preselects the last used target, and keeps the combination as a quick start when asked", async () => {
		localStorage.setItem("neo-terminal-last-target", "dev-box");
		mocks.settings.mockResolvedValue({ templates: [] });
		mocks.save.mockImplementation(async (patch) => patch);
		const user = userEvent.setup();
		renderDialog();
		await waitFor(() =>
			expect(
				(screen.getByRole("radio", { name: /dev-box/ }) as HTMLInputElement)
					.checked,
			).toBe(true),
		);
		await user.type(screen.getByLabelText(/Session name/), "Logs");
		await user.type(screen.getByLabelText(/Start command/), "top");
		await user.click(
			screen.getByRole("checkbox", { name: /Keep as a quick start/ }),
		);
		expect(screen.getByText(/readable for neod/)).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Create session" }));
		await waitFor(() => expect(mocks.save).toHaveBeenCalledTimes(1));
		expect(mocks.save.mock.calls[0]?.[0]).toEqual({
			templates: [
				{
					id: expect.stringMatching(/^[a-z0-9]{8}$/),
					name: "Logs",
					target: "dev-box",
					command: "top",
				},
			],
		});
	});

	it("a quick start's name takes at most 40 characters", async () => {
		const user = userEvent.setup();
		renderDialog();
		await user.type(
			await screen.findByLabelText(/Session name/),
			"x".repeat(41),
		);
		await user.click(
			screen.getByRole("checkbox", { name: /Keep as a quick start/ }),
		);
		await user.click(screen.getByRole("button", { name: "Create session" }));
		expect(screen.getByText(/at most 40 characters/)).toBeTruthy();
		expect(mocks.create).not.toHaveBeenCalled();
	});

	it("starts one session for one form, however often it is sent", async () => {
		mocks.create.mockReturnValue(new Promise(() => {}));
		renderDialog();
		await screen.findByText("This host", { selector: "b" });
		const form = document.getElementById("new-session-form") as HTMLFormElement;
		// both before anything is drawn again
		act(() => {
			fireEvent.submit(form);
			fireEvent.submit(form);
		});
		expect(mocks.create).toHaveBeenCalledTimes(1);
	});
});

describe("New terminal session: the target list", () => {
	it("groups the targets and puts the options above them", async () => {
		renderDialog();
		await screen.findByText("webapp-web-1");
		for (const title of ["This server", "Machines", "Containers"]) {
			expect(screen.getByRole("group", { name: title })).toBeTruthy();
		}
		const name = screen.getByLabelText(/Session name/);
		const host = screen.getByRole("radio", { name: /This host/ });
		expect(
			name.compareDocumentPosition(host) & Node.DOCUMENT_POSITION_FOLLOWING,
		).toBeTruthy();
		// few targets: no search field
		expect(screen.queryByLabelText("Search targets")).toBeNull();
	});

	it("many targets get a search that keeps the picked one", async () => {
		const user = userEvent.setup();
		mocks.targets.mockResolvedValue([
			...TARGETS,
			...Array.from({ length: 6 }, (_, i) => ({
				id: `${i}`.repeat(12),
				label: `svc-${i}`,
				kind: "container",
				stack: "bulk",
			})),
		]);
		renderDialog();
		await screen.findByText("svc-5");
		await user.type(screen.getByLabelText("Search targets"), "svc-5");
		expect(screen.getByText("svc-5")).toBeTruthy();
		expect(screen.queryByText("svc-4")).toBeNull();
		// the picked target (the host) stays so the form never loses its target
		expect(screen.getByRole("radio", { name: /This host/ })).toBeTruthy();
	});
});

describe("New terminal session: saved servers", () => {
	const SERVERS = [
		server(),
		server({
			id: "srv-00000002",
			name: "nas-01",
			address: "192.168.1.53",
			signIn: passwordSignIn(null),
		}),
		server({ id: "srv-00000003", name: "db-01", tmux: false }),
	];
	beforeEach(() => {
		mocks.features.mockReturnValue(["terminal", "terminal.servers"]);
		mocks.servers.mockResolvedValue(SERVERS);
		mocks.targets.mockResolvedValue([
			...SERVERS.map((s) => ({
				id: s.id,
				label: s.name,
				kind: "server",
				state: "available",
				colour: s.colour,
			})),
			{ id: "box-0000000a", label: "shed", kind: "box", state: "available" },
			...TARGETS,
		]);
	});

	it("says of a machine that its box is away, and of a server that did not answer its address", async () => {
		mocks.targets.mockResolvedValue([
			{
				id: "dev-box",
				label: "dev-box",
				kind: "vm",
				state: "unreachable",
				away: "box-2",
			},
			{
				id: "srv-00000001",
				label: "web-02",
				kind: "server",
				state: "unreachable",
				colour: "blue",
			},
		]);
		renderDialog();
		expect(
			await screen.findByText("box-2 is away. Sessions in it are kept."),
		).toBeTruthy();
		expect(await screen.findByText("user@192.168.1.50:22")).toBeTruthy();
		expect(screen.queryByText(/Not reachable over ssh/)).toBeNull();
	});

	it("lists the places in their order, servers last with a way to add one", async () => {
		renderDialog();
		await screen.findByText("Add a server…");
		// the way to add one is there before the targets are
		await screen.findByText("shed");
		expect(
			screen
				.getAllByRole("group")
				.map((group) => group.querySelector("legend")?.textContent)
				.filter((title) => title !== "Target"),
		).toEqual([
			"This server",
			"Other computers",
			"Machines",
			"Containers",
			"Servers",
		]);
		expect(
			screen.getByRole("link", { name: /Add a server…/ }).getAttribute("href"),
		).toBe("/terminal/servers?add=true");
	});

	it("shows the colour of every target that has one, and none on the others", async () => {
		mocks.targets.mockResolvedValue([
			{ id: "host", label: "This host", kind: "host", colour: "#a1b2c3" },
			{
				id: "srv-00000001",
				label: "web-02",
				kind: "server",
				state: "available",
				colour: "blue",
			},
			{ id: "dev", label: "dev", kind: "vm", state: "available" },
		]);
		renderDialog();
		const server = await screen.findByRole("radio", { name: /web-02/ });
		expect(server.closest("label")?.style.getPropertyValue("--c-light")).toBe(
			"#0b63e5",
		);
		const host = screen
			.getByRole("radio", { name: /This host/ })
			.closest("label");
		expect(host?.style.getPropertyValue("--c-dark")).toBe("#a1b2c3");
		expect(host?.querySelector(".bx-dot")).not.toBeNull();
		const vm = screen.getByRole("radio", { name: /^dev/ }).closest("label");
		expect(vm?.hasAttribute("data-colour")).toBe(false);
		expect(vm?.querySelector(".bx-dot")).toBeNull();
	});

	it("greys a server neod is not signed in to, with the reason", async () => {
		renderDialog();
		await screen.findByText("Not signed in");
		const nas = screen.getByRole("radio", { name: /nas-01/ });
		expect((nas as HTMLInputElement).disabled).toBe(true);
		expect(
			(screen.getByRole("radio", { name: /web-02/ }) as HTMLInputElement)
				.disabled,
		).toBe(false);
	});

	it("names a session on a server after it, and says when neod keeps it", async () => {
		const user = userEvent.setup();
		renderDialog({ initialTarget: "srv-00000003" });
		expect(
			await screen.findByText(
				"Kept in neod for this server: it ends if the connection drops or neod restarts.",
			),
		).toBeTruthy();
		expect(screen.getByText("Becomes the tab name.")).toBeTruthy();
		expect(screen.queryByText(/tmux/)).toBeNull();
		await user.click(screen.getByRole("button", { name: "Create session" }));
		await waitFor(() =>
			expect(mocks.create).toHaveBeenCalledWith({
				target: "srv-00000003",
				name: "db-01",
				named: false,
			}),
		);
	});
});
