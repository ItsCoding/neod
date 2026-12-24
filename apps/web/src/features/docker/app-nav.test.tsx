import type { ImageProject } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	LOCAL,
	SECOND,
} from "@/features/settings/boxes/hardware/test-fixtures";
import { dockerNav } from "./app-nav";
import {
	IMMICH,
	JELLYFIN,
	NEXTCLOUD,
	SEED_STACKS,
	stack,
	TRACKER,
} from "./test-fixtures";

const mocks = vi.hoisted(() => ({
	features: vi.fn(),
	list: vi.fn(),
	watch: vi.fn(),
	containers: vi.fn(),
	images: vi.fn(),
	volumes: vi.fn(),
	networks: vi.fn(),
	projects: vi.fn(),
	tunnel: vi.fn(),
	hostnames: vi.fn(),
	boxesList: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		features: { list: { query: mocks.features } },
		boxes: {
			list: { query: mocks.boxesList },
			watch: { subscribe: () => ({ unsubscribe: () => {} }) },
		},
		stacks: {
			list: { query: mocks.list },
			watch: { subscribe: mocks.watch },
		},
		docker: {
			containers: { list: { query: mocks.containers } },
			images: { list: { query: mocks.images } },
			volumes: { list: { query: mocks.volumes } },
			networks: { list: { query: mocks.networks } },
		},
		imageProjects: { list: { query: mocks.projects } },
		cloudflare: {
			status: { query: mocks.tunnel },
			hostnames: { query: mocks.hostnames },
		},
	},
}));

const PROJECT = (name: string, latest: number | null): ImageProject => ({
	id: `p-${name}`,
	name,
	dockerfile: "Dockerfile",
	buildArgs: {},
	createdAt: 1,
	updatedAt: 1,
	latest: latest
		? { number: latest, imageId: "sha256:bbbbbbbbbbbbbbbb" }
		: null,
	baseImage: null,
	staleStacks: [],
});

function wrapper({ children }: { children: ReactNode }) {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	return (
		<QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
	);
}

function useSidebar() {
	const use = dockerNav.useSidebar;
	if (!use) throw new Error("the Docker nav has no sidebar sections");
	return use();
}

function useCounts() {
	const use = dockerNav.useCounts;
	if (!use) throw new Error("the Docker nav has no counts");
	return use();
}

beforeEach(() => {
	mocks.features
		.mockReset()
		.mockResolvedValue(["docker", "docker.git", "docker.tunnel"]);
	mocks.list.mockReset().mockResolvedValue(SEED_STACKS);
	mocks.watch.mockReset().mockImplementation(() => ({ unsubscribe: () => {} }));
	mocks.containers.mockReset().mockResolvedValue([{}, {}, {}]);
	mocks.images.mockReset().mockResolvedValue([{}, {}]);
	mocks.volumes.mockReset().mockResolvedValue([{}]);
	mocks.networks.mockReset().mockResolvedValue([{}, {}, {}, {}]);
	mocks.projects
		.mockReset()
		.mockResolvedValue([PROJECT("hello", 2), PROJECT("api", null)]);
	mocks.tunnel
		.mockReset()
		.mockResolvedValue({ tunnel: { name: "neo", state: "healthy" } });
	mocks.hostnames.mockReset().mockResolvedValue([]);
	mocks.boxesList.mockReset().mockResolvedValue([LOCAL]);
});

describe("dockerNav", () => {
	it("is a native app with the five root sections", () => {
		expect(dockerNav.native).toBe(true);
		expect(dockerNav.roots.map((r) => [r.id, r.href])).toEqual([
			["stacks", "/docker"],
			["containers", "/docker/containers"],
			["images", "/docker/images"],
			["volumes", "/docker/volumes"],
			["networks", "/docker/networks"],
		]);
	});

	it("counts the roots: stacks, containers, images, volumes and networks", async () => {
		const { result } = renderHook(useCounts, { wrapper });
		await waitFor(() => {
			expect(result.current).toEqual({
				stacks: 5,
				containers: 3,
				images: 2,
				volumes: 1,
				networks: 4,
			});
		});
	});

	it("shows no count of a root before its list has arrived", () => {
		mocks.list.mockReturnValue(new Promise(() => {}));
		mocks.containers.mockReturnValue(new Promise(() => {}));
		const { result } = renderHook(useCounts, { wrapper });
		expect(result.current.containers).toBeUndefined();
	});

	it("lists every stack by name with the dot of its state, each opening the stack", async () => {
		const { result } = renderHook(useSidebar, { wrapper });
		await waitFor(() => {
			expect(result.current.find((s) => s.id === "stacks")?.items).toHaveLength(
				5,
			);
		});
		const section = result.current.find((s) => s.id === "stacks");
		expect(section?.title).toBe("All stacks");
		expect(section?.action).toEqual({
			label: "New stack",
			icon: "plus",
			href: "/docker/new",
		});
		expect(section?.items).toEqual([
			{
				id: "stack:immich",
				label: "immich",
				href: "/docker/immich",
				icon: "layers",
				dot: "stopped",
			},
			{
				id: "stack:jellyfin",
				label: "jellyfin",
				href: "/docker/jellyfin",
				icon: "layers",
				dot: "running",
			},
			{
				id: "stack:nextcloud",
				label: "nextcloud",
				href: "/docker/nextcloud",
				icon: "layers",
				dot: "running",
			},
			{
				id: "stack:tracker",
				label: "tracker",
				href: "/docker/tracker",
				icon: "layers",
				dot: "error",
			},
			{
				id: "stack:vaultwarden",
				label: "vaultwarden",
				href: "/docker/vaultwarden",
				icon: "layers",
				dot: "running",
			},
		]);
	});

	it("encodes a stack's name in its link and shows a partly running stack as a warning", async () => {
		mocks.list.mockResolvedValue([
			stack({ name: "a b", state: "partial" }),
			stack({ name: "waiting", state: "waiting-nas" }),
		]);
		const { result } = renderHook(useSidebar, { wrapper });
		await waitFor(() => {
			expect(result.current.find((s) => s.id === "stacks")?.items).toHaveLength(
				2,
			);
		});
		const items = result.current.find((s) => s.id === "stacks")?.items ?? [];
		expect(items[0]).toMatchObject({ href: "/docker/a%20b", dot: "warn" });
		expect(items[1]?.dot).toBe("warn");
	});

	it("lists the image projects in their own section, each opening its files", async () => {
		const { result } = renderHook(useSidebar, { wrapper });
		await waitFor(() => {
			expect(result.current.some((s) => s.id === "image-projects")).toBe(true);
		});
		const section = result.current.find((s) => s.id === "image-projects");
		expect(section?.title).toBe("Image projects");
		expect(section?.items.map((i) => [i.label, i.href, i.sub])).toEqual([
			["api", "/docker/images/api/files", "not built yet"],
			["hello", "/docker/images/hello/files", "build #2"],
		]);
	});

	it("has no image projects section without projects", async () => {
		mocks.projects.mockResolvedValue([]);
		const { result } = renderHook(useSidebar, { wrapper });
		await waitFor(() => {
			expect(result.current.find((s) => s.id === "stacks")?.items).toHaveLength(
				5,
			);
		});
		expect(result.current.some((s) => s.id === "image-projects")).toBe(false);
	});

	it("ends with the Cloudflare Tunnel: its state and the number of public names, opening Public addresses", async () => {
		mocks.list.mockResolvedValue([JELLYFIN, NEXTCLOUD, IMMICH, TRACKER]);
		const { result } = renderHook(useSidebar, { wrapper });
		await waitFor(() => {
			expect(
				result.current.find((s) => s.id === "public-urls")?.items[0]?.sub,
			).toBe("connected");
		});
		const section = result.current.find((s) => s.id === "public-urls");
		expect(section?.title).toBe("Public addresses");
		const item = section?.items[0];
		expect(item).toMatchObject({
			label: "Cloudflare Tunnel",
			dot: "running",
			count: 2,
		});
		expect(item?.href).toBeUndefined();
		// Public addresses is a dialog the section carries: closed until the item is chosen
		expect(section?.footer ?? null).toBeNull();
		act(() => item?.onSelect?.());
		await waitFor(() => {
			expect(
				result.current.find((s) => s.id === "public-urls")?.footer,
			).toBeTruthy();
		});
	});

	it("says a tunnel that is not set up, and a degraded one as a warning", async () => {
		mocks.tunnel.mockResolvedValue({ tunnel: null });
		const first = renderHook(useSidebar, { wrapper });
		await waitFor(() => {
			expect(
				first.result.current.find((s) => s.id === "public-urls")?.items[0]?.sub,
			).toBe("not set up");
		});
		expect(
			first.result.current.find((s) => s.id === "public-urls")?.items[0]?.dot,
		).toBe("stopped");

		mocks.tunnel.mockResolvedValue({
			tunnel: { name: "neo", state: "degraded" },
		});
		const second = renderHook(useSidebar, { wrapper });
		await waitFor(() => {
			expect(
				second.result.current.find((s) => s.id === "public-urls")?.items[0]
					?.sub,
			).toBe("degraded");
		});
		expect(
			second.result.current.find((s) => s.id === "public-urls")?.items[0]?.dot,
		).toBe("warn");
	});

	it("has no tunnel section, and never asks Cloudflare, without docker.tunnel", async () => {
		mocks.features.mockResolvedValue(["docker"]);
		const { result } = renderHook(useSidebar, { wrapper });
		await waitFor(() => {
			expect(result.current.find((s) => s.id === "stacks")?.items).toHaveLength(
				5,
			);
		});
		expect(result.current.some((s) => s.id === "public-urls")).toBe(false);
		expect(mocks.tunnel).not.toHaveBeenCalled();
	});
});

describe("dockerNav stack icons", () => {
	it("leads a stack with its picture, and the others with the layers glyph", async () => {
		const url = "/api/docker/stack-icon/x/web?v=1";
		mocks.list.mockResolvedValue([
			{ ...JELLYFIN, icon: { kind: "web", url } },
			{ ...IMMICH, icon: null },
		]);
		const { result } = renderHook(useSidebar, { wrapper });
		const items = () =>
			result.current.find((s) => s.id === "stacks")?.items ?? [];
		await waitFor(() => expect(items()).toHaveLength(2));
		const [immich, jellyfin] = items();
		expect(immich?.lead).toBeUndefined();
		expect(immich?.icon).toBe("layers");
		const { container } = render(<div>{jellyfin?.lead}</div>);
		expect(container.querySelector("img")?.getAttribute("src")).toBe(url);
	});
});

describe("dockerNav with a second box", () => {
	const two = [
		stack({ name: "media" }),
		stack({ name: "notes", box: SECOND.id, offlineSince: 1, state: "stopped" }),
	];
	const rows = async () => {
		const { result } = renderHook(useSidebar, { wrapper });
		await waitFor(() => {
			const items = result.current.find((s) => s.id === "stacks")?.items;
			expect(items).toHaveLength(2);
			expect(items?.[0]?.sub ?? "").toBe("neo-host");
		});
		return result.current.find((s) => s.id === "stacks")?.items;
	};

	it("says each stack's box under its name, and dims one that is away", async () => {
		mocks.features.mockResolvedValue(["docker", "settings"]);
		mocks.boxesList.mockResolvedValue([LOCAL, { ...SECOND, link: "offline" }]);
		mocks.list.mockResolvedValue(two);
		expect(await rows()).toMatchObject([
			{ label: "media", sub: "neo-host", colour: "blue", dot: "running" },
			{
				label: "notes",
				sub: "box-2 · offline",
				colour: "green",
				dot: "neutral",
				off: true,
			},
		]);
	});

	it("says what a box that is not there is doing, also in words for the dot", async () => {
		mocks.features.mockResolvedValue(["docker", "settings"]);
		mocks.boxesList.mockResolvedValue([
			LOCAL,
			{ ...SECOND, link: "mismatch", update: { step: "sending" } },
		]);
		mocks.list.mockResolvedValue(two);
		expect((await rows())?.[1]).toMatchObject({
			sub: "box-2 · being updated",
			dotText: "Being updated",
		});
	});

	it("says nothing of a box with one box", async () => {
		mocks.features.mockResolvedValue(["docker", "settings"]);
		mocks.list.mockResolvedValue([two[0]]);
		const { result } = renderHook(useSidebar, { wrapper });
		await waitFor(() => expect(mocks.boxesList).toHaveBeenCalled());
		await act(async () => {});
		const item = result.current.find((s) => s.id === "stacks")?.items[0];
		expect(item?.sub).toBeUndefined();
		expect(item?.colour).toBeUndefined();
	});
});
