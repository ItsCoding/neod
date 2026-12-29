import type { ActivityEvent, Filesystem, Machine, Stack } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { defaultLayout } from "../grid/defaults";
import { overlapping } from "../grid/engine";
import { mountLabel } from "./DisksTile";
import { worstFirst } from "./MachinesTile";
import { eventHref } from "./RecentEventsTile";
import { allTiles, tileDef } from "./registry";
import { worstStacksFirst } from "./StacksTile";

const api = vi.hoisted(() => ({
	status: vi.fn(),
	features: vi.fn(),
}));
vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		netflows: { status: { query: api.status } },
		features: { list: { query: api.features } },
	},
}));
vi.mock("@/components/shell/nav", () => ({
	NavLink: ({ href, children }: { href: string; children?: ReactNode }) => (
		<a href={href}>{children}</a>
	),
}));

/** What the Network tile opens, read through its hook. */
function OpenProbe() {
	const useOpen = tileDef("network")?.useOpen;
	return <span>{useOpen?.(undefined)}</span>;
}

const machine = (name: string, state: Machine["state"]) =>
	({ id: name, name, state }) as Machine;
const stack = (name: string, state: Stack["state"]) =>
	({ id: name, name, state }) as Stack;

describe("the base tiles", () => {
	it("registers the eleven base tiles in the order of the default layout, then the twenty-one of the gallery", () => {
		const kinds = allTiles()
			.map((d) => d.kind)
			.slice(0, 11);
		expect(allTiles()).toHaveLength(32);
		expect(kinds).toEqual([
			"attention",
			"cpu",
			"memory",
			"disk-io",
			"network",
			"machines",
			"stacks",
			"backups",
			"reachability",
			"disks",
			"recent-events",
		]);
		for (const def of allTiles()) {
			expect(def.sizes).toContain(def.defaultSize);
			expect(def.title.length).toBeGreaterThan(0);
			expect(def.blurb.length).toBeGreaterThan(0);
		}
	});

	it("each tile opens its app at the right screen", () => {
		const open = (kind: Parameters<typeof tileDef>[0]) =>
			tileDef(kind)?.open(undefined);
		expect(open("cpu")).toBe("/activity/processes?box=local");
		expect(open("memory")).toBe("/activity/processes?box=local");
		expect(open("disk-io")).toBe("/activity/hardware?box=local");
		expect(open("network")).toBe("/network/traffic");
		expect(open("machines")).toBe("/machines");
		expect(open("stacks")).toBe("/docker");
		expect(open("backups")).toBe("/backups");
		expect(open("disks")).toBe("/disk?box=local");
		expect(open("reachability")).toBe("/settings/names");
		expect(open("recent-events")).toBe("/activity?box=local");
	});

	it("the sizes follow the spec: the load tiles 1x1, 2x1, 2x2; Disks 2x1 first; Recent events 2x1 first", () => {
		expect(tileDef("cpu")?.sizes).toEqual(["1x1", "2x1", "2x2"]);
		expect(tileDef("machines")?.sizes).toEqual(["1x1", "1x2", "2x2"]);
		expect(tileDef("disks")?.defaultSize).toBe("2x1");
		expect(tileDef("disks")?.sizes).toEqual(["2x1", "2x2", "row"]);
		expect(tileDef("recent-events")?.defaultSize).toBe("2x1");
		expect(tileDef("reachability")?.sizes).toEqual(["1x1", "2x1"]);
	});

	it("the Network tile opens Network › Traffic, and Connectivity while traffic is off", async () => {
		const useOpen = tileDef("network")?.useOpen;
		expect(useOpen).toBeTypeOf("function");
		const view = (enabled: boolean) => {
			api.features.mockResolvedValue(["home", "activity"]);
			api.status.mockResolvedValue({ enabled });
			const client = new QueryClient({
				defaultOptions: { queries: { retry: false } },
			});
			return render(
				<QueryClientProvider client={client}>
					<OpenProbe />
				</QueryClientProvider>,
			);
		};
		const on = view(true);
		expect(
			await within(on.container).findByText("/network/traffic"),
		).toBeTruthy();
		on.unmount();
		const off = view(false);
		expect(
			await within(off.container).findByText("/network/connectivity"),
		).toBeTruthy();
	});

	it("the Network tile does not ask the flow status on a host without the Activity feature (the server answers 404 to it)", async () => {
		api.status.mockReset();
		api.status.mockResolvedValue({ enabled: true });
		api.features.mockResolvedValue(["home", "machines"]);
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		const view = render(
			<QueryClientProvider client={client}>
				<OpenProbe />
			</QueryClientProvider>,
		);
		await vi.waitFor(() => expect(api.features).toHaveBeenCalled());
		await vi.waitFor(() =>
			expect(client.getQueryData(["features"])).toEqual(["home", "machines"]),
		);
		await within(view.container).findByText("/network/traffic");
		expect(api.status).not.toHaveBeenCalled();
	});
});

describe("the default layouts", () => {
	beforeEach(() => vi.resetAllMocks());

	it("desktop is Needs attention across the top and the fixed dashboard: four load tiles, four status tiles, Disks and Recent events twice as wide", () => {
		const desktop = defaultLayout("desktop");
		expect(desktop[0]).toMatchObject({ x: 0, y: 0, size: "row" });
		expect(desktop.map((p) => p.kind)).toEqual([
			"attention",
			"cpu",
			"memory",
			"disk-io",
			"network",
			"machines",
			"stacks",
			"backups",
			"reachability",
			"disks",
			"recent-events",
		]);
		expect(desktop.filter((p) => p.size === "6x1").map((p) => p.kind)).toEqual([
			"disks",
			"recent-events",
		]);
		expect(overlapping(desktop, 12)).toBe(false);
	});

	it("medium and phone are the same order reflowed, without overlaps", () => {
		const order = defaultLayout("desktop").map((p) => p.id);
		for (const [cls, cols] of [
			["medium", 9],
			["phone", 2],
		] as const) {
			const layout = defaultLayout(cls);
			expect(
				[...layout].sort((a, b) => a.y - b.y || a.x - b.x).map((p) => p.id),
			).toEqual(order);
			expect(overlapping(layout, cols)).toBe(false);
		}
	});
});

describe("tile content rules", () => {
	it("machines and stacks list the worst first", () => {
		expect(
			worstFirst([
				machine("b", "running"),
				machine("a", "stopped"),
				machine("d", "paused"),
				machine("c", "crashed"),
			]).map((m) => m.name),
		).toEqual(["c", "d", "b", "a"]);
		expect(
			worstStacksFirst([
				stack("ok", "running"),
				stack("off", "stopped"),
				stack("loop", "crashloop"),
				stack("nas", "waiting-nas"),
				stack("half", "partial"),
			]).map((s) => s.name),
		).toEqual(["loop", "nas", "half", "ok", "off"]);
	});

	it("file systems are named by their mount point", () => {
		const fs = (mount: string) => ({ mount }) as Filesystem;
		expect(mountLabel(fs("/"))).toBe("System");
		expect(mountLabel(fs("/srv/data"))).toBe("Data");
		expect(mountLabel(fs("/mnt/nas"))).toBe("Nas");
	});

	it("an event opens the page that owns it, Activity for the rest", () => {
		const e = (over: Partial<ActivityEvent>) =>
			({
				kind: "other",
				subjectKind: null,
				subjectKey: null,
				...over,
			}) as ActivityEvent;
		expect(
			eventHref(
				e({ kind: "deploy", subjectKind: "stack", subjectKey: "blog" }),
			),
		).toBe("/docker/blog");
		expect(eventHref(e({ kind: "upgrade" }))).toBe("/maintenance");
		expect(eventHref(e({ kind: "backup" }))).toBe("/backups");
		expect(eventHref(e({ kind: "vm" }))).toBe("/machines");
		expect(eventHref(e({ kind: "outage" }))).toBe("/activity?box=local");
	});
});
