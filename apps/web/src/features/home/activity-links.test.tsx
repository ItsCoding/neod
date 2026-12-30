import type { AttentionItem } from "@neo/shared";
import { render } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fromOutside } from "@/features/activity/box-context";
import { attentionMenu } from "@/features/desktop/attention-model";
import { attentionHref } from "./attention";
import { tileDef } from "./tiles/registry";

// A link from outside Activity names its computer. Activity stays open in the background with whatever computer was last
// chosen there, and an address that names none is filled in with that one.

const mocks = vi.hoisted(() => ({
	live: null as unknown,
	events: [] as unknown[],
	top: {} as Record<string, unknown>,
	hardware: {} as Record<string, unknown>,
}));
vi.mock("@/lib/features", () => ({ useFeatures: () => ["activity"] }));
vi.mock("@/lib/host", () => ({ useHostInfo: () => ({ data: undefined }) }));
vi.mock("@/lib/trpc", () => ({ trpcClient: {} }));
vi.mock("@/features/auth/ConfirmDialog", () => ({
	useConfirm: () => ({ requestConfirm: async () => {} }),
	useRetryAfterConfirm: () => (run: () => Promise<unknown>) => run(),
	ConfirmDialog: () => null,
}));
vi.mock("@/components/ui/toast", () => ({
	useToast: () => Object.assign(() => {}, { error: () => {} }),
}));
vi.mock("@/features/access/useAccess", () => ({ useAccess: () => undefined }));
vi.mock("@/components/shell/nav", () => ({
	NavLink: ({ href, children }: { href: string; children?: ReactNode }) => (
		<a href={href}>{children}</a>
	),
}));
vi.mock("./tiles/home-data", () => ({ useTileActive: () => true }));
vi.mock("@/features/activity/useActivity", () => ({
	useActivityLive: () => ({ latest: mocks.live }),
	useActivityEvents: () => ({
		data: mocks.events,
		isPending: false,
		isError: false,
	}),
}));
vi.mock("./tiles/useTopProcesses", () => ({
	useTopProcesses: () => mocks.top,
}));
vi.mock("@/features/activity/hardware/useHardware", () => ({
	useHardwareLive: () => mocks.hardware,
}));

beforeEach(() => {
	mocks.live = {
		// a container of no stack has no page of its own
		rows: [
			{
				key: "c1",
				kind: "container",
				name: "solo",
				stack: null,
				cpuPct: 1,
				memBytes: 1,
			},
		],
	};
	mocks.events = Array.from({ length: 9 }, (_, i) => ({
		id: i,
		at: 0,
		kind: "outage",
		title: `outage ${i}`,
		subjectKind: null,
		subjectKey: null,
	}));
	mocks.top = {
		top: {
			totalProcesses: 1,
			processes: [
				{
					pid: 1,
					name: "init",
					command: "init",
					cpuPct: 1,
					rssBytes: 1,
					scope: { kind: "host", name: "host" },
				},
			],
		},
	};
	mocks.hardware = { latest: null, conn: "reconnecting" };
});

/** The links into Activity that a tile draws. */
function links(
	kind: Parameters<typeof tileDef>[0],
	config?: unknown,
): string[] {
	const def = tileDef(kind);
	if (!def) throw new Error(`no tile ${kind}`);
	const Tile = def.component;
	const { container, unmount } = render(
		<Tile size={def.defaultSize} config={config as never} editing={false} />,
	);
	const found = [...container.querySelectorAll("a")]
		.map((a) => a.getAttribute("href") ?? "")
		.filter((href) => href.startsWith("/activity"));
	unmount();
	return found;
}

describe("a link from Home into Activity names this server", () => {
	it.each([
		["cpu", "/activity/processes?box=local"],
		["memory", "/activity/processes?box=local"],
		["disk-io", "/activity/hardware?box=local"],
		["hardware", "/activity/hardware?box=local"],
		["top-processes", "/activity/processes?box=local"],
		["top-containers", "/activity/containers?box=local"],
		["recent-events", "/activity?box=local"],
	] as const)("the %s tile as a whole", (kind, href) => {
		expect(tileDef(kind)?.open(undefined)).toBe(href);
	});

	it("the rows and notes inside the tiles", () => {
		expect(links("top-processes")).toEqual(["/activity/processes?box=local"]);
		mocks.top = { unavailable: "not now" };
		expect(links("top-processes")).toEqual(["/activity/processes?box=local"]);
		expect(links("top-containers")).toEqual(["/activity/containers?box=local"]);
		expect(links("hardware")).toEqual(["/activity/hardware?box=local"]);
		const events = links("recent-events");
		expect(events.length).toBeGreaterThan(1);
		expect(new Set(events)).toEqual(new Set(["/activity?box=local"]));
	});

	it("a quick action saved with the plain address", () => {
		expect(
			links("quick-actions", {
				actions: [{ type: "open", href: "/activity", label: "Activity" }],
			}),
		).toEqual(["/activity?box=local"]);
	});

	it("an attention item, on the card and in the menu bar", () => {
		const item = (href: string): AttentionItem => ({
			id: "x",
			level: "warn",
			title: "t",
			detail: "d",
			href,
		});
		expect(attentionHref(item("/activity/system"))).toBe(
			"/activity/system?box=local",
		);
		expect(attentionHref(item("/activity/system?box=box-00000b02"))).toBe(
			"/activity/system?box=box-00000b02",
		);
		// the Disk app stays open with a computer of its own chosen too
		expect(attentionHref(item("/disk"))).toBe("/disk?box=local");
		expect(attentionHref(item("/disk?box=box-00000b02"))).toBe(
			"/disk?box=box-00000b02",
		);
		expect(attentionHref(item("/disk/space/%2F/%2Fsrv"))).toBe(
			"/disk/space/%2F/%2Fsrv",
		);
		expect(attentionHref(item("/disk/drives"))).toBe("/disk/drives");
		expect(attentionMenu([item("/activity/system")])).toContainEqual(
			expect.objectContaining({ href: "/activity/system?box=local" }),
		);
	});

	it.each([
		["/activity", "/activity?box=local"],
		["/activity/use", "/activity/use/local"],
		["/activity/use?range=7", "/activity/use/local?range=7"],
		["/activity/use/box-00000b02", "/activity/use/box-00000b02"],
		["/activity?box=box-00000b02", "/activity?box=box-00000b02"],
		["/machines/web01", "/machines/web01"],
	])("%s becomes %s", (from, to) => {
		expect(fromOutside(from)).toBe(to);
	});
});
