import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	Outlet,
	RouterProvider,
} from "@tanstack/react-router";
import { act, render, screen } from "@testing-library/react";
import { useEffect } from "react";
import { describe, expect, it } from "vitest";
import { dockerPages } from "@/features/docker/pages";
import { filesPages } from "@/features/files/pages";
import { buildPageRoutes } from "@/page-routes";
import {
	type AnyPageDef,
	matchPage,
	PAGES,
	titleOf,
	windowKeyOf,
} from "@/pages";
import { createAppRouter } from "@/router";

describe("windowKeyOf (desktop spec 2.2)", () => {
	const cases: Array<[string, string | null]> = [
		["/home", "home"],
		["/machines", "machines"],
		["/machines/library", "machines/library"],
		["/machines/new", "machines/new"],
		["/maintenance", "maintenance"],
		["/maintenance/vulnerabilities", "maintenance"],
		["/maintenance/auto-update/abc", "maintenance"],
		["/machines/new?source=iso&image=abc", "machines/new"],
		["/machines/web01", "machine:web01"],
		["/machines/web01/console", "machine:web01"],
		["/machines/web01/snapshots", "machine:web01"],
		["/docker", "docker"],
		["/docker/containers", "docker"],
		["/docker/images?pull=1", "docker"],
		["/docker/images/hello/files", "image:hello"],
		["/docker/images/hello/builds", "image:hello"],
		["/docker/volumes", "docker"],
		["/docker/networks", "docker"],
		["/docker/new", "docker/new"],
		["/docker/hello", "stack:hello"],
		["/docker/hello/compose", "stack:hello"],
		["/docker/hello/deployments", "stack:hello"],
		["/docker/hello/deployments/abcdefghijkl", "stack:hello"],
		["/docker/containers/abc123def456/logs", "logs:abc123def456"],
		// the full id of the same container is the same window
		[
			`/docker/containers/abc123def456${"0".repeat(52)}/logs`,
			"logs:abc123def456",
		],
		["/docker/hello/logview", "logs:stack:hello"],
		["/terminal", "terminal"],
		["/terminal/sessions", "terminal"],
		["/terminal/new?target=web01", "terminal"],
		["/terminal/abc123", "terminal"],
		["/terminal/abc123?instance=w1", "terminal:w1"],
		["/terminal/abc123?mode=mirror&instance=w1", "terminal:w1"],
		["/notes", "notes"],
		["/notes/abcdefghij12", "notes"],
		["/files", "files"],
		["/files?path=%2Fetc", "files"],
		["/files?instance=k3j2h1&path=%2Fetc", "files:k3j2h1"],
		["/files?file=%2Fetc%2Fhosts", "files"],
		["/files?instance=NOT-A-TOKEN", "files"],
		["/settings", "settings"],
		["/settings/security", "settings"],
		["/settings/sign-in", "settings"],
		["/settings/keys#api-tokens", "settings"],
		["/settings/backups", "backups"],
		["/backups", "backups"],
		// Not pages of the table: the shell, public pages and unknown paths have no window.
		["/login", null],
		["/setup", null],
		["/kit", null],
		["/nope", null],
		["/machines/a/b/c", null],
	];
	it.each(cases)("%s -> %s", (href, key) => {
		expect(windowKeyOf(href)).toBe(key);
	});

	it("a static segment beats a parameter, whatever the order of the table", () => {
		const reversed = [...PAGES].reverse();
		for (const href of ["/machines/library", "/docker/new", "/terminal/new"]) {
			expect(matchPage(href, reversed)?.page.path).toBe(
				matchPage(href)?.page.path,
			);
		}
		expect(matchPage("//machines/web01")).toBeNull();
		expect(matchPage("/\\machines/web01")).toBeNull();
		expect(matchPage("machines/web01")).toBeNull();
		expect(matchPage("/machines/library")?.page.path).toBe("/machines/library");
		expect(matchPage("/terminal/new")?.page.path).toBe("/terminal/new");
	});

	it("/maintenance/auto-update/abc is the Maintenance window with that tab and item", () => {
		const match = matchPage("/maintenance/auto-update/abc");
		expect(match?.page.path).toBe("/maintenance/auto-update/$item");
		expect(match?.params).toEqual({ item: "abc" });
		expect(matchPage("/maintenance/auto-update")?.params).toEqual({
			tab: "auto-update",
		});
	});

	it("decodes parameters and ignores the fragment", () => {
		expect(matchPage("/machines/my%20vm#top")?.params).toEqual({
			name: "my vm",
		});
		expect(windowKeyOf("/machines/my%20vm")).toBe("machine:my vm");
	});
});

describe("titleOf", () => {
	it("names the window after the thing it shows", () => {
		expect(titleOf("/home")).toBe("Overview");
		expect(titleOf("/machines/web01/console")).toBe("web01");
		expect(titleOf("/docker/hello")).toBe("hello");
		expect(titleOf("/docker/new")).toBe("New stack");
		expect(titleOf("/docker/containers/abc123def456/logs")).toBe(
			"Logs abc123def456",
		);
		expect(titleOf("/docker/hello/logview")).toBe("hello logs");
		expect(titleOf("/machines/new")).toBe("New machine");
		expect(titleOf("/settings/names")).toBe("Settings");
		expect(titleOf("/notes/abcdefghij12")).toBe("Notes");
		expect(titleOf("/files")).toBe("Files");
		expect(titleOf("/maintenance")).toBe("Maintenance");
		expect(titleOf("/maintenance/vulnerabilities")).toBe("Maintenance");
		expect(titleOf("/maintenance/auto-update/abc")).toBe("Maintenance");
		expect(titleOf("/files?instance=k3j2h1&path=%2Fhome%2Fuser")).toBe(
			"Files: user",
		);
		expect(titleOf("/nope")).toBeNull();
	});
});

describe("search of a page", () => {
	it("goes through the row's validateSearch, with the router's own query parser", () => {
		expect(
			matchPage("/terminal/abc?mode=mirror&takeover=true&history=true")?.search,
		).toEqual({ mode: "mirror", takeover: true, history: true });
		expect(matchPage("/terminal/abc?mode=other&takeover=yes")?.search).toEqual({
			mode: undefined,
			takeover: undefined,
			history: undefined,
		});
		expect(matchPage("/machines/new?source=bogus&image=x")?.search).toEqual({
			source: undefined,
			image: "x",
			clone: undefined,
		});
	});

	it("Files: the folder, the open file and the second pane must be absolute paths; the instance must be a token", () => {
		expect(
			matchPage(
				"/files?path=%2Fetc&file=%2Fetc%2Fhosts&split=%2Fvar&instance=k3j2h1",
			)?.search,
		).toMatchObject({
			path: "/etc",
			file: "/etc/hosts",
			split: "/var",
			instance: "k3j2h1",
		});
		expect(
			matchPage("/files?path=etc&file=hosts&split=var&instance=NOT-A-TOKEN")
				?.search,
		).toMatchObject({
			path: undefined,
			file: undefined,
			split: undefined,
			instance: undefined,
		});
	});

	it("Files: a folder or file with control characters (a newline, an escape sequence) is not accepted from the address", () => {
		const search = (value: string) =>
			matchPage(
				`/files?path=${encodeURIComponent(value)}&file=${encodeURIComponent(value)}&session=k3j2h1a9b0`,
			)?.search;
		for (const value of ["/srv/a\nb", "/srv/a\u001b[31mb", "/srv/a\u0003b"]) {
			expect(search(value)).toMatchObject({
				path: undefined,
				file: undefined,
				session: "k3j2h1a9b0",
			});
		}
		expect(search("/srv/a b")).toMatchObject({
			path: "/srv/a b",
			file: "/srv/a b",
		});
	});
});

describe("the page table", () => {
	it("has no path twice, and every row has a title and a key", () => {
		const paths = PAGES.map((p) => p.path);
		expect(new Set(paths).size).toBe(paths.length);
		for (const page of PAGES) {
			const params = Object.fromEntries(
				page.path
					.split("/")
					.filter((s) => s.startsWith("$"))
					.map((s) => [s.slice(1), "x"]),
			);
			expect(page.windowKey(params, {})).toBeTruthy();
			expect(page.title(params, {})).toBeTruthy();
		}
	});

	it("no page row wraps itself: the takeover toast is mounted once by the shell (entry.test.tsx), not by the four Terminal pages", () => {
		expect(
			PAGES.filter((p) => "classicWrap" in p || "windowOnly" in p),
		).toEqual([]);
		expect(PAGES.filter((p) => "classicHref" in p)).toEqual([]);
	});

	it("no page closes its window on leave: the wizards are screens of their app's one window (Machines, Docker)", () => {
		expect(PAGES.filter((p) => "closeOnLeave" in p).map((p) => p.path)).toEqual(
			[],
		);
	});

	it("the router knows every address of the page table, plus /, /desktop and a splat for a page that does not exist", () => {
		const router = createAppRouter(
			createMemoryHistory({ initialEntries: ["/"] }),
		);
		const paths = Object.keys(router.routesByPath).sort();
		expect(paths).toEqual(
			[
				"/",
				"/login",
				"/setup",
				"/kit",
				"/desktop",
				"/$",
				"/activity",
				"/activity/$tab",
				"/activity/use",
				"/activity/use/$box",
				"/activity/containers/$name",
				"/activity/vms/$name",
				"/activity/network",
				"/activity/connectivity",
				"/activity/speed",
				"/assistant",
				"/assistant/new",
				"/assistant/memory",
				"/assistant/rules",
				"/assistant/settings",
				"/assistant/apps",
				"/assistant/$chatId",
				"/maintenance",
				"/maintenance/$tab",
				"/maintenance/targets/$id",
				"/maintenance/vulnerabilities/$cve",
				"/maintenance/auto-update/$item",
				"/maintenance/changelogs/$report",
				"/home",
				"/machines",
				"/machines/new",
				"/machines/library",
				"/machines/$name",
				"/machines/$name/$tab",
				// the console alone was window only; the shell opens it like every other page
				"/machines/$name/screen",
				"/docker",
				"/docker/containers",
				"/docker/images",
				"/docker/images/$name/$tab",
				"/docker/volumes",
				"/docker/networks",
				"/docker/containers/$id/logs",
				"/docker/new",
				"/docker/$name",
				"/docker/$name/$tab",
				"/docker/$name/deployments/$job",
				// no longer window only: it redirects to the stack's Logs tab (D1.3)
				"/docker/$name/logview",
				"/terminal",
				"/terminal/$id",
				"/terminal/sessions",
				"/terminal/servers",
				"/terminal/new",
				"/notes",
				"/notes/$id",
				"/memory",
				"/memory/topics",
				"/memory/sort",
				"/memory/topics/$id",
				"/memory/timeline",
				"/memory/usage",
				"/memory/c/$id",
				"/memory/c/$id/$at",
				"/memory/facts",
				"/memory/facts/$id",
				"/memory/map",
				"/memory/writing",
				"/memory/check",
				"/memory/projects",
				"/memory/projects/$id",
				"/memory/computers",
				"/memory/files",
				"/memory/import",
				"/memory/storage",
				"/files",
				"/settings",
				"/settings/account",
				"/settings/firewall",
				"/settings/vms",
				"/settings/sharing",
				"/settings/power",
				"/settings/logs",
				"/settings/setup",
				"/settings/advanced",
				"/settings/datetime",
				"/settings/sign-in",
				"/settings/keys",
				"/settings/names",
				"/settings/tailscale",
				"/settings/terminal",
				"/settings/security",
				"/settings/access",
				"/settings/api-tokens",
				"/settings/network",
				"/settings/storage",
				"/settings/storage/$section",
				"/settings/cloudflare",
				"/settings/appearance",
				"/settings/desktop",
				"/settings/connectivity",
				"/settings/backups",
				"/settings/device",
				"/settings/guests",
				"/settings/guests/$id",
				"/settings/notifications",
				"/settings/sign-in-outside",
				"/settings/boxes",
				"/settings/boxes/check/$box",
				"/settings/boxes/result/$id",
				"/settings/boxes/compare/$a/$b",
				"/settings/system",
				"/settings/about",
				"/settings/docker",
				"/settings/updates",
				"/backups",
				"/backups/timeline",
				"/backups/storage",
				"/backups/settings",
				"/backups/photos-import",
				"/backups/server/$id",
				"/backups/item/$id",
				"/backups/item/$id/$tab",
				"/disk",
				"/disk/space",
				"/disk/space/$root",
				"/disk/space/$root/$path",
				"/disk/nas",
				"/disk/where",
				"/disk/drives",
				"/disk/drives/$box/$key",
				"/disk/mounts",
				"/disk/reserve",
				"/drop",
				"/drop/links",
				"/drop/rooms",
				"/drop/settings",
				"/network",
				"/network/devices",
				"/network/devices/$mac",
				"/network/traffic",
				"/network/connectivity",
				"/network/speed",
				"/network/automation",
				"/store",
				"/store/all",
				"/store/installed",
				"/store/category/$name",
				"/store/source/$name",
				"/store/install/$key",
				"/store/app/$key",
			].sort(),
		);
		// The native shell is the layout of every page; there is no classic layout route.
		expect(Object.keys(router.routesById)).toContain("/_shell");
		expect(
			Object.keys(router.routesById).some((id) => id.startsWith("/_app")),
		).toBe(false);
	});

	it("the Docker list pages keep their pathless layout route in an app's own router", () => {
		const root = createRootRoute({ component: Outlet });
		root.addChildren(buildPageRoutes(root));
		const router = createRouter({
			routeTree: root,
			history: createMemoryHistory({ initialEntries: ["/docker"] }),
		});
		expect(Object.keys(router.routesById)).toContain("/_docker_lists");
	});
});

describe("the page table, split per app (native UI U1a.2)", () => {
	it("lists the rows in today's order, then /backups", () => {
		expect(PAGES.map((p) => p.path)).toEqual([
			"/home",
			"/machines",
			"/machines/new",
			"/machines/library",
			"/machines/$name",
			"/machines/$name/$tab",
			"/machines/$name/screen",
			"/docker",
			"/docker/containers",
			"/docker/images",
			"/docker/images/$name/$tab",
			"/docker/volumes",
			"/docker/networks",
			"/docker/containers/$id/logs",
			"/docker/new",
			"/docker/$name",
			"/docker/$name/$tab",
			"/docker/$name/deployments/$job",
			"/docker/$name/logview",
			"/terminal",
			"/terminal/$id",
			"/terminal/sessions",
			"/terminal/servers",
			"/terminal/new",
			"/notes",
			"/notes/$id",
			"/memory",
			"/memory/topics",
			"/memory/sort",
			"/memory/topics/$id",
			"/memory/timeline",
			"/memory/usage",
			"/memory/c/$id",
			"/memory/c/$id/$at",
			"/memory/facts",
			"/memory/facts/$id",
			"/memory/map",
			"/memory/writing",
			"/memory/check",
			"/memory/projects",
			"/memory/projects/$id",
			"/memory/computers",
			"/memory/files",
			"/memory/import",
			"/memory/storage",
			"/activity",
			"/activity/$tab",
			"/activity/use",
			"/activity/use/$box",
			"/activity/containers/$name",
			"/activity/vms/$name",
			"/activity/network",
			"/activity/connectivity",
			"/activity/speed",
			"/maintenance",
			"/maintenance/$tab",
			"/maintenance/targets/$id",
			"/maintenance/vulnerabilities/$cve",
			"/maintenance/auto-update/$item",
			"/maintenance/changelogs/$report",
			"/assistant",
			"/assistant/new",
			"/assistant/memory",
			"/assistant/rules",
			"/assistant/settings",
			"/assistant/apps",
			"/assistant/$chatId",
			"/files",
			"/settings",
			"/settings/security",
			"/settings/api-tokens",
			"/settings/network",
			"/settings/system",
			"/settings/desktop",
			"/settings/account",
			"/settings/firewall",
			"/settings/vms",
			"/settings/sharing",
			"/settings/setup",
			"/settings/sign-in",
			"/settings/keys",
			"/settings/access",
			"/settings/advanced",
			"/settings/names",
			"/settings/tailscale",
			"/settings/terminal",
			"/settings/storage",
			"/settings/storage/$section",
			"/settings/cloudflare",
			"/settings/backups",
			"/settings/datetime",
			"/settings/appearance",
			"/settings/boxes",
			"/settings/boxes/check/$box",
			"/settings/boxes/result/$id",
			"/settings/boxes/compare/$a/$b",
			"/settings/about",
			"/settings/docker",
			"/settings/updates",
			"/settings/connectivity",
			"/settings/device",
			"/settings/guests",
			"/settings/guests/$id",
			"/settings/notifications",
			"/settings/sign-in-outside",
			"/settings/power",
			"/settings/logs",
			"/backups",
			"/backups/timeline",
			"/backups/storage",
			"/backups/settings",
			"/backups/photos-import",
			"/backups/server/$id",
			"/backups/item/$id",
			"/backups/item/$id/$tab",
			"/disk",
			"/disk/space",
			"/disk/space/$root",
			"/disk/space/$root/$path",
			"/disk/nas",
			"/disk/where",
			"/disk/drives",
			"/disk/drives/$box/$key",
			"/disk/mounts",
			"/disk/reserve",
			"/drop",
			"/drop/links",
			"/drop/rooms",
			"/drop/settings",
			"/network",
			"/network/devices",
			"/network/devices/$mac",
			"/network/traffic",
			"/network/connectivity",
			"/network/speed",
			"/network/automation",
			"/store",
			"/store/all",
			"/store/installed",
			"/store/category/$name",
			"/store/source/$name",
			"/store/install/$key",
			"/store/app/$key",
		]);
	});

	it("the Backups app is one page of its own", () => {
		const row = PAGES.find((p) => p.path === "/backups");
		expect(row?.app).toBe("backups");
		expect(windowKeyOf("/backups")).toBe("backups");
		expect(titleOf("/backups")).toBe("Backups");
	});

	it("every address of the Disk app is the one Disk window, a folder of a scan too (root and path are one encoded segment each)", () => {
		for (const href of [
			"/disk",
			"/disk/space",
			"/disk/space/%2F",
			"/disk/space/%2F/%2Fvar%2Flib%2Fdocker",
			"/disk/space/%2Fmnt%2Fneo%2Fnas/%2Fmnt%2Fneo%2Fnas%2Fisos",
			"/disk/nas",
			"/disk/drives",
			"/disk/mounts",
			"/disk/reserve",
		]) {
			expect(PAGES.find((p) => matchPage(href)?.page === p)?.app).toBe("disk");
			expect(windowKeyOf(href), href).toBe("disk");
		}
		const folder = matchPage("/disk/space/%2F/%2Fvar%2Flib");
		expect(folder?.params).toEqual({ root: "/", path: "/var/lib" });
		expect(folder?.page.parent?.(folder.params, folder.search)).toBe(
			"/disk/space",
		);
	});

	it("the old Settings > Storage addresses are rows of the Disk app that redirect", () => {
		for (const href of [
			"/settings/storage",
			"/settings/storage?focus=nas",
			"/settings/storage/nas",
		]) {
			expect(matchPage(href)?.page.app, href).toBe("disk");
			expect(windowKeyOf(href), href).toBe("disk");
		}
	});

	it("the Docker and Files rows live in their apps (D1.1)", () => {
		expect(dockerPages.map((p) => p.path)).toEqual(
			PAGES.filter((p) => p.app === "docker").map((p) => p.path),
		);
		expect(filesPages.map((p) => p.path)).toEqual(["/files"]);
		expect(dockerPages.every((p) => p.app === "docker")).toBe(true);
		expect(PAGES.filter((p) => p.app === "files")).toEqual(filesPages);
	});

	// spec 4.2: the "up" screen of each pushed screen
	it.each([
		["/machines/new", "/machines"],
		["/machines/new?source=iso", "/machines"],
		["/machines/web01", "/machines"],
		["/machines/web01/hardware", "/machines"],
		["/machines/web01/screen", "/machines/web01/console"],
		["/machines/my%20vm/screen", "/machines/my%20vm/console"],
		["/terminal/new", "/terminal/sessions"],
		["/terminal/new?target=web01", "/terminal/sessions"],
		["/terminal/abc123", "/terminal/sessions"],
		["/terminal/servers?server=srv-00000001", "/terminal/sessions"],
		["/notes/abcdefghij12", "/notes"],
		["/activity/containers/media", "/activity/containers"],
		["/activity/vms/win11", "/activity/vms"],
		["/assistant/chat1", "/assistant"],
		["/assistant/chat1?pane=console", "/assistant/chat1"],
		["/assistant/new", "/assistant"],
		["/assistant/memory", "/assistant"],
		["/assistant/rules", "/assistant"],
		["/assistant/settings", "/assistant"],
		["/settings/security", "/settings"],
		["/settings/sign-in", "/settings"],
		["/settings/account", "/settings"],
		["/settings/firewall", "/settings"],
		["/settings/vms", "/settings"],
		["/settings/sharing", "/settings"],
		["/settings/power", "/settings"],
		["/settings/logs", "/settings"],
		["/settings/setup", "/settings"],
		["/settings/advanced", "/settings"],
		["/settings/keys", "/settings"],
		["/settings/names", "/settings"],
		["/settings/tailscale", "/settings"],
		["/settings/terminal", "/settings"],
		["/settings/access", "/settings"],
		["/settings/api-tokens", "/settings"],
		["/settings/network", "/settings"],
		["/settings/storage", "/settings"],
		["/settings/cloudflare", "/settings"],
		["/settings/backups", "/settings"],
		["/settings/datetime", "/settings"],
		["/settings/appearance", "/settings"],
		["/settings/desktop", "/settings"],
		["/settings/boxes", "/settings"],
		["/settings/boxes/check/local", "/settings/boxes"],
		["/settings/boxes/result/a1b2c3d4e5f60718", "/settings/boxes"],
		[
			"/settings/boxes/compare/a1b2c3d4e5f60718/b2c3d4e5f6071829",
			"/settings/boxes/result/a1b2c3d4e5f60718",
		],
		["/settings/system", "/settings"],
		["/settings/about", "/settings"],
		["/settings/docker", "/settings"],
		["/settings/updates", "/settings"],
		["/settings/connectivity", "/settings"],
		["/settings/device", "/settings"],
		["/settings/sign-in-outside", "/settings"],
		["/docker/new", "/docker"],
		["/docker/hello", "/docker"],
		["/docker/hello/compose", "/docker"],
		["/docker/hello/files", "/docker"],
		["/docker/hello/deployments/abcdefghijkl", "/docker"],
		["/docker/hello/logview", "/docker"],
		["/docker/containers/abc123def456/logs", "/docker/containers"],
		["/docker/images/hello/files", "/docker/images"],
		["/docker/images/hello/builds", "/docker/images"],
		// Files (F1.1): a folder goes up to the places list, a file up to its folder
		["/files?path=%2Fetc", "/files"],
		["/files?path=%2Fetc&file=%2Fetc%2Fhosts", "/files?path=%2Fetc"],
		["/files?file=%2Fetc%2Fhosts", "/files?path=%2Fetc"],
		["/files?file=%2Fhosts", "/files?path=%2F"],
		// a window keeps its instance on the way up, and the root of a window is its own address
		["/files?instance=k3j2h1&path=%2Fetc", "/files?instance=k3j2h1"],
		["/files?instance=k3j2h1", "/files?instance=k3j2h1"],
		[
			"/files?instance=k3j2h1&path=%2Fetc&file=%2Fetc%2Fhosts",
			"/files?instance=k3j2h1&path=%2Fetc",
		],
		// the remote view of a terminal session (F1.4): its way up is the session, a file goes up to its folder in the machine
		["/files?target=vm-web&session=k3j2h1a9b0", "/terminal/k3j2h1a9b0"],
		[
			"/files?target=vm-web&path=%2Fhome%2Fdev&session=k3j2h1a9b0",
			"/terminal/k3j2h1a9b0",
		],
		[
			"/files?target=vm-web&path=%2Fhome%2Fdev&file=%2Fhome%2Fdev%2Fa.txt&session=k3j2h1a9b0",
			"/files?target=vm-web&path=%2Fhome%2Fdev&session=k3j2h1a9b0",
		],
		["/files?target=vm-web&path=%2Fhome%2Fdev", "/files?target=vm-web"],
		// the host's files opened from a session are a detail of that session too
		["/files?path=%2Fetc&session=k3j2h1a9b0", "/terminal/k3j2h1a9b0"],
		[
			"/files?path=%2Fetc&file=%2Fetc%2Fhosts&session=k3j2h1a9b0",
			"/files?path=%2Fetc&session=k3j2h1a9b0",
		],
	])("the parent of %s is %s", (href, parent) => {
		const m = matchPage(href);
		expect(m?.page.parent?.(m.params, m.search)).toBe(parent);
	});

	it.each([
		"/home",
		"/machines",
		"/machines/library",
		"/terminal",
		"/terminal/sessions",
		"/notes",
		"/activity",
		"/activity/system",
		"/maintenance",
		"/maintenance/vulnerabilities",
		"/assistant",
		"/settings",
		"/backups",
		"/docker",
		"/docker/containers",
		"/docker/images",
		"/docker/volumes",
		"/docker/networks",
	])("%s is a root: it has no parent", (href) => {
		expect(matchPage(href)?.page.parent).toBeUndefined();
	});

	// Files' root is the places list (compact frames) and the home folder (wide ones) at the same address: its row names
	// itself as the parent, which the navigation reads as "a root".
	it("/files is a root: its parent is its own address", () => {
		const m = matchPage("/files");
		expect(m?.page.parent?.(m.params, m.search)).toBe("/files");
	});
});

/** An element that counts how often it is mounted and unmounted. */
const probe = { mounts: 0, unmounts: 0 };
function Probe({ id }: { id: string | undefined }) {
	useEffect(() => {
		probe.mounts += 1;
		return () => {
			probe.unmounts += 1;
		};
	}, []);
	return <p data-testid="probe">{id ?? "none"}</p>;
}

describe("buildPageRoutes", () => {
	const page = (over: Partial<AnyPageDef> & { path: string }): AnyPageDef => ({
		app: "home",
		windowKey: () => "k",
		title: () => "t",
		render: ({ params }) => (
			<p data-testid="page">
				{over.path}:{JSON.stringify(params)}
			</p>
		),
		...over,
	});
	const pages: AnyPageDef[] = [
		page({ path: "/a/$id" }),
		page({ path: "/a/new", render: () => <p data-testid="page">new</p> }),
		page({ path: "/b" }),
		page({
			path: "/list",
			group: "dockerLists",
			render: () => <p data-testid="page">list</p>,
		}),
	];

	function build(href: string) {
		const root = createRootRoute({ component: Outlet });
		root.addChildren(buildPageRoutes(root, { pages }));
		return createRouter({
			routeTree: root,
			history: createMemoryHistory({ initialEntries: [href] }),
		});
	}
	const mount = (href: string) =>
		render(<RouterProvider router={build(href)} />);

	it("renders the row with its params, bare (the shell mounts what a page needs once)", async () => {
		mount("/a/42");
		expect((await screen.findByTestId("page")).textContent).toBe(
			'/a/$id:{"id":"42"}',
		);
	});

	it("static wins over a parameter", async () => {
		mount("/a/new");
		expect((await screen.findByTestId("page")).textContent).toBe("new");
	});

	it("every row is a route, the console alone included (it was window only)", () => {
		expect(build("/b").routesByPath).toHaveProperty("/b");
	});

	it("a group's rows render inside the group's layout route", () => {
		expect(build("/list").routesById).toHaveProperty("/_docker_lists/list");
	});

	/**
	 * The rows of the real table at `paths`, each rendering the same `Probe` (so two rows "show the same page component", as the
	 * terminal's `/terminal/sessions` and `/terminal/new` do). The row's own `mountKey` stays as the table has it.
	 */
	const probeRows = (paths: string[]): AnyPageDef[] =>
		paths.map((path) => {
			const row = PAGES.find((def) => def.path === path);
			if (!row) throw new Error(`no row ${path}`);
			return {
				...row,
				render: ({ params }) => <Probe id={params.id ?? params.chatId} />,
			};
		});

	/** Mounts the rows at `from`, moves to `to`, and reports how often the probe was mounted and unmounted. */
	async function moveBetween(rows: AnyPageDef[], from: string, to: string) {
		probe.mounts = 0;
		probe.unmounts = 0;
		const root = createRootRoute({ component: Outlet });
		root.addChildren(buildPageRoutes(root, { pages: rows }));
		const router = createRouter({
			routeTree: root,
			history: createMemoryHistory({ initialEntries: [from] }),
		});
		const view = render(<RouterProvider router={router} />);
		await screen.findByTestId("probe");
		await act(async () => {
			await router.navigate({ to });
		});
		await screen.findByTestId("probe");
		const result = { ...probe };
		view.unmount();
		return result;
	}

	// The Assistant is two rows (`/assistant`, `/assistant/$chatId`) that render the same element. The first send of a new chat moves
	// from one to the other while the answer streams: the page must stay mounted, or it loses the live chat, the typed text and files.
	it("the two Assistant rows keep the page mounted when the address moves between them", async () => {
		const rows = probeRows(["/assistant", "/assistant/$chatId"]);
		expect(await moveBetween(rows, "/assistant", "/assistant/abc")).toEqual({
			mounts: 1,
			unmounts: 0,
		});
		expect(await moveBetween(rows, "/assistant/abc", "/assistant")).toEqual({
			mounts: 1,
			unmounts: 0,
		});
	});

	// A pane, a new chat and a chat's console screen are rows of the same page: opening Memory and coming back must not drop the chat
	// that is streaming under it, and Back from the console screen must not start the chat over.
	it("the Assistant's pane, new-chat and chat rows keep the page mounted as well", async () => {
		const rows = probeRows([
			"/assistant",
			"/assistant/new",
			"/assistant/memory",
			"/assistant/rules",
			"/assistant/settings",
			"/assistant/apps",
			"/assistant/$chatId",
		]);
		const moves: Array<[string, string]> = [
			["/assistant/abc", "/assistant/memory"],
			["/assistant/memory", "/assistant/abc"],
			["/assistant/rules", "/assistant/settings"],
			["/assistant/new", "/assistant/abc"],
			["/assistant/abc", "/assistant/abc?pane=console"],
			["/assistant/abc?pane=console", "/assistant/abc"],
		];
		for (const [from, to] of moves) {
			expect({
				from,
				to,
				...(await moveBetween(rows, from, to)),
			}).toEqual({ from, to, mounts: 1, unmounts: 0 });
		}
	});

	// Every other pair of rows that show the same component starts the page fresh when the route changes (R1): the new-session dialog
	// takes `initialCwd`/`initialCommand` into state on its first mount, so a kept page would open a shell for the previous container.
	it("rows that show the same page component start it fresh when the route changes (terminal sessions -> new and the other pairs)", async () => {
		const pairs: Array<[string, string, string, string]> = [
			[
				"/terminal/sessions",
				"/terminal/new",
				"/terminal/sessions",
				"/terminal/new",
			],
			["/terminal", "/terminal/$id", "/terminal", "/terminal/abc"],
			[
				"/machines/$name",
				"/machines/$name/$tab",
				"/machines/m1",
				"/machines/m1/disks",
			],
			[
				"/docker/$name",
				"/docker/$name/$tab",
				"/docker/s1",
				"/docker/s1/compose",
			],
			[
				"/docker/$name",
				"/docker/$name/deployments/$job",
				"/docker/s1",
				"/docker/s1/deployments/j1",
			],
			["/notes", "/notes/$id", "/notes", "/notes/abcdefghij12"],
			["/activity", "/activity/$tab", "/activity", "/activity/jobs"],
		];
		for (const [a, b, from, to] of pairs) {
			const rows = probeRows([a, b]);
			expect({
				pair: `${a} -> ${b}`,
				...(await moveBetween(rows, from, to)),
			}).toEqual({ pair: `${a} -> ${b}`, mounts: 2, unmounts: 1 });
		}
	});

	it("moving inside one row (another parameter) keeps the page mounted, as before", async () => {
		const rows = probeRows(["/notes/$id"]);
		expect(
			await moveBetween(rows, "/notes/abcdefghij12", "/notes/klmnopqrst34"),
		).toEqual({ mounts: 1, unmounts: 0 });
	});

	it("only the Disk use, Drives, Assistant and Maintenance tab rows opt in to sharing a mounted page", () => {
		const keyed = PAGES.filter((def) => def.mountKey !== undefined);
		expect(keyed.map((def) => [def.path, def.mountKey])).toEqual([
			// Disk use keeps its order when the box or the range in the address changes
			["/activity/use", "activity-use"],
			["/activity/use/$box", "activity-use"],
			// a finding, an auto-update item or a report opens on its tab without starting the tab over (its filters, its scan log)
			["/maintenance/$tab", "maintenance"],
			["/maintenance/vulnerabilities/$cve", "maintenance"],
			["/maintenance/auto-update/$item", "maintenance"],
			["/maintenance/changelogs/$report", "maintenance"],
			["/assistant", "assistant"],
			["/assistant/new", "assistant"],
			["/assistant/memory", "assistant"],
			["/assistant/rules", "assistant"],
			["/assistant/settings", "assistant"],
			["/assistant/apps", "assistant"],
			["/assistant/$chatId", "assistant"],
			// a drive's sheet opens over the list without starting it over
			["/disk/drives", "disk-drives"],
			["/disk/drives/$box/$key", "disk-drives"],
		]);
	});
});
