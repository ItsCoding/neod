import type { Machine, Stack } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { machinesTile } from "./MachinesTile";
import { stacksTile } from "./StacksTile";

const state = vi.hoisted(() => ({
	machines: { machines: [] as unknown[], status: "live" },
	stacks: { stacks: [] as unknown[], status: "live" },
	features: ["machines", "docker"] as string[],
	boxes: {
		multi: false,
		boxes: [] as unknown[],
		byId: new Map<string, unknown>(),
		local: undefined as unknown,
	},
}));

vi.mock("@/features/machines/useMachineBoxes", () => ({
	useMachineBoxes: () => state.boxes,
}));

vi.mock("@/features/machines/useMachines", () => ({
	useMachines: () => state.machines,
}));
vi.mock("@/features/docker/useStacks", () => ({
	useStacks: () => state.stacks,
}));
vi.mock("@/lib/features", () => ({ useFeatures: () => state.features }));
vi.mock("@/components/shell/nav", () => ({
	NavLink: ({ href, children }: { href: string; children?: ReactNode }) => (
		<a href={href}>{children}</a>
	),
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: {} }));

const machine = (name: string, s: Machine["state"]) =>
	({ id: name, name, state: s }) as Machine;
const stack = (name: string, s: Stack["state"]) =>
	({ id: name, name, state: s }) as Stack;

function show(node: ReactNode) {
	const client = new QueryClient();
	return render(
		<QueryClientProvider client={client}>{node}</QueryClientProvider>,
	);
}

beforeEach(() => {
	state.machines = { machines: [], status: "live" };
	state.stacks = { stacks: [], status: "live" };
	state.features = ["machines", "docker"];
	state.boxes = { multi: false, boxes: [], byId: new Map(), local: undefined };
});

describe("an empty host: Start with", () => {
	it("Machines offers to create one", () => {
		const Tile = machinesTile.component;
		show(<Tile size="1x1" config={undefined} editing={false} />);
		expect(screen.getByText("No machines yet.")).toBeTruthy();
		expect(
			screen
				.getByRole("link", { name: "Create a machine" })
				.getAttribute("href"),
		).toBe("/machines/new");
	});

	it("Stacks offers to deploy one", () => {
		const Tile = stacksTile.component;
		show(<Tile size="1x1" config={undefined} editing={false} />);
		expect(
			screen.getByRole("link", { name: "Deploy a stack" }).getAttribute("href"),
		).toBe("/docker/new");
	});
});

describe("Machines and Stacks with something to say", () => {
	it("Machines counts the running ones, flags a crash, and lists the worst first with a link each", () => {
		state.machines = {
			status: "live",
			machines: [
				machine("web", "running"),
				machine("db", "crashed"),
				machine("old", "stopped"),
				machine("ci", "paused"),
			],
		};
		const Tile = machinesTile.component;
		const { container } = show(
			<Tile size="1x2" config={undefined} editing={false} />,
		);
		expect(within(container).getByText("1")).toBeTruthy();
		expect(screen.getByText("of 4 running")).toBeTruthy();
		expect(screen.getByText("1 crashed")).toBeTruthy();
		const links = screen
			.getAllByRole("link")
			.map((l) => l.getAttribute("href"));
		expect(links).toEqual([
			"/machines/db",
			"/machines/ci",
			"/machines/web",
			"/machines/old",
		]);
	});

	it("a small tile shows two rows and says how many more", () => {
		state.machines = {
			status: "live",
			machines: ["a", "b", "c", "d", "e"].map((n) => machine(n, "running")),
		};
		const Tile = machinesTile.component;
		show(<Tile size="1x1" config={undefined} editing={false} />);
		expect(screen.getAllByRole("link")).toHaveLength(2);
		expect(screen.getByText("+ 3 more")).toBeTruthy();
	});

	it("Stacks: a crash loop opens the logs of the stack", () => {
		state.stacks = {
			status: "live",
			stacks: [stack("blog", "running"), stack("tracker", "crashloop")],
		};
		const Tile = stacksTile.component;
		show(<Tile size="1x2" config={undefined} editing={false} />);
		expect(screen.getByText("1 crash looping")).toBeTruthy();
		const links = screen
			.getAllByRole("link")
			.map((l) => l.getAttribute("href"));
		expect(links).toEqual(["/docker/tracker/logs", "/docker/blog"]);
	});

	it("while the list is read the tile shows a skeleton, not an empty host", () => {
		state.machines = { machines: [], status: "loading" };
		const Tile = machinesTile.component;
		const { container } = show(
			<Tile size="1x1" config={undefined} editing={false} />,
		);
		expect(container.querySelector("[aria-busy='true']")).not.toBeNull();
		expect(screen.queryByText("No machines yet.")).toBeNull();
	});
});

describe("Stacks with a second box", () => {
	it("names the box of a stack on it, and counts none of an away one as up", () => {
		const local = { id: "local", name: "neo-host", link: "online" };
		const far = { id: "box-00000b02", name: "box-2", link: "offline" };
		state.boxes = {
			multi: true,
			boxes: [local, far],
			byId: new Map([
				[local.id, local],
				[far.id, far],
			]),
			local,
		};
		state.stacks = {
			status: "live",
			stacks: [
				stack("media", "running"),
				{ ...stack("notes", "stopped"), box: far.id, offlineSince: 1 },
			],
		};
		const Tile = stacksTile.component;
		const { container } = show(
			<Tile size="2x2" config={undefined} editing={false} />,
		);
		expect(container.querySelector(".hm-big")?.textContent).toBe("1of 2 up");
		const row = screen.getByRole("link", { name: /notes/ });
		expect(within(row).getByText("box-2")).toBeTruthy();
		expect(within(row).getByText("Offline")).toBeTruthy();
		expect(screen.getByRole("link", { name: /media/ }).textContent).toBe(
			"mediaRunning",
		);
	});
});
