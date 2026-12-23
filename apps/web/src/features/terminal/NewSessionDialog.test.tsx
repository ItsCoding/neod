import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NewSessionDialog } from "./NewSessionDialog";

const mocks = vi.hoisted(() => ({
	targets: vi.fn(),
	create: vi.fn(),
	go: vi.fn(),
	features: vi.fn(),
	machines: vi.fn(),
	boxes: vi.fn(),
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
		terminal: {
			targets: { list: { query: mocks.targets } },
			sessions: { create: { mutate: mocks.create } },
		},
	},
}));
vi.mock("@/components/shell/nav", () => ({
	useGo: () => mocks.go,
	// the router is not part of this test
	NavLink: ({ onClick, ...props }: React.ComponentProps<"a">) => (
		<a
			{...props}
			href={props.href}
			onClick={(event) => {
				event.preventDefault();
				onClick?.(event);
			}}
		/>
	),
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
			<NewSessionDialog open onOpenChange={() => {}} {...props} />
		</QueryClientProvider>,
	);
}

beforeEach(() => {
	mocks.targets.mockReset().mockResolvedValue(TARGETS);
	mocks.create.mockReset().mockResolvedValue({ id: "abc1234567" });
	mocks.go.mockReset();
	mocks.features.mockReset();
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
		await user.click(
			await screen.findByRole("link", {
				name: "Set up terminal access for media-server",
			}),
		);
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
			}),
		);
	});
});

describe("New terminal session: the target list", () => {
	it("groups the targets and puts the options above them", async () => {
		renderDialog();
		await screen.findByText("webapp-web-1");
		for (const title of ["This host", "Machines", "Containers"]) {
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
