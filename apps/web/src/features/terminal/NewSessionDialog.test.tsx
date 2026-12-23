import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NewSessionDialog } from "./NewSessionDialog";
import { passwordSignIn, server } from "./servers/fixtures.test.support";

const mocks = vi.hoisted(() => ({
	targets: vi.fn(),
	create: vi.fn(),
	go: vi.fn(),
	features: vi.fn(),
	servers: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		features: { list: { query: mocks.features } },
		sshServers: { list: { query: mocks.servers } },
		terminal: {
			targets: { list: { query: mocks.targets } },
			sessions: { create: { mutate: mocks.create } },
		},
	},
}));
vi.mock("@/components/shell/nav", () => ({
	useGo: () => mocks.go,
	NavLink: ({ href, ...props }: { href: string }) => (
		<a href={href} {...props} />
	),
}));

const WEB = "0123456789ab";
const TARGETS = [
	{ id: "host", label: "This host", kind: "host" },
	{ id: "dev-box", label: "dev-box", kind: "vm", state: "available" },
	{ id: WEB, label: "webapp-web-1", kind: "container", stack: "webapp" },
];

function renderDialog(props: { initialTarget?: string } = {}) {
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
	mocks.features.mockReset().mockResolvedValue(["terminal"]);
	mocks.servers.mockReset().mockResolvedValue([]);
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
		mocks.features.mockResolvedValue(["terminal", "terminal.servers"]);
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

	it("lists the places in their order, servers last with a way to add one", async () => {
		renderDialog();
		await screen.findByText("Add a server…");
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
			}),
		);
	});
});
