import { defaultDesktopPrefs, type ServiceApp } from "@neo/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildRegistry, type RegistryEntry } from "./app-registry";
import { appsFor } from "./builtin-apps";
import { launchEntry, openEntryInTab } from "./launch-entry";

const openServiceInTab = vi.fn(async (_service: unknown, _path?: string) => {});
vi.mock("./service-tab", () => ({
	openExternal: vi.fn(),
	openServiceInTab: (service: unknown, path?: string) =>
		openServiceInTab(service, path),
}));

const service = { routeId: "aaaaaaaaaaaa" } as ServiceApp;
const entry = (open: RegistryEntry["open"]) => ({ open }) as RegistryEntry;
const ctx = { controller: {}, apps: [], notify: vi.fn() } as never;

beforeEach(() => openServiceInTab.mockClear());

describe("launchEntry: a shortcut to a page of an app of neod keeps its path", () => {
	it("opens the stored path in a tab", () => {
		launchEntry(
			entry({ how: "tab-service", service, path: "/docs/start?q=1" }),
			ctx,
		);
		expect(openServiceInTab).toHaveBeenCalledWith(service, "/docs/start?q=1");
		openEntryInTab(
			entry({ how: "tab-service", service, path: "/docs/start?q=1" }),
			ctx,
		);
		expect(openServiceInTab).toHaveBeenLastCalledWith(
			service,
			"/docs/start?q=1",
		);
	});

	it("without a path it is the root, as before", () => {
		launchEntry(entry({ how: "tab-service", service }), ctx);
		expect(openServiceInTab).toHaveBeenCalledWith(service, undefined);
	});
});

describe("launchEntry: Open in Browser tab (milestone AI)", () => {
	const WIKI: ServiceApp = {
		routeId: "aaaaaaaaaaaa",
		label: "wiki",
		title: "Wiki",
		origin: "https://wiki.lab.example.test",
		owner: { kind: "stack", name: "wiki" },
		auth: "neo",
		frame: "ok",
		checkedAt: null,
	};
	const apps = appsFor(["desktop", "desktop.services"]);
	const registryEntry = (openIn?: "window" | "tab") => {
		const prefs = defaultDesktopPrefs();
		const found = buildRegistry({
			apps,
			services: [WIKI],
			prefs: openIn
				? { ...prefs, overrides: { "svc:aaaaaaaaaaaa": { openIn } } }
				: prefs,
			url: { zone: "lab.example.test", panelOrigins: [], routes: [] },
		}).find((e) => e.ref === "svc:aaaaaaaaaaaa");
		if (!found) throw new Error("no entry");
		return found;
	};
	const context = () => {
		const open = vi.fn(() => "w1");
		return {
			open,
			ctx: {
				controller: { open },
				apps,
				notify: vi.fn(),
			} as never as Parameters<typeof launchEntry>[1],
		};
	};

	it("the default is a window of the desktop", () => {
		const { open, ctx } = context();
		launchEntry(registryEntry(), ctx);
		expect(open).toHaveBeenCalledOnce();
		expect(openServiceInTab).not.toHaveBeenCalled();
	});

	it("'tab' starts a real tab with the ticket flow and creates no window (so no frame)", () => {
		const { open, ctx } = context();
		const entry = registryEntry("tab");
		expect(entry.openIn).toBe("tab");
		launchEntry(entry, ctx);
		expect(openServiceInTab).toHaveBeenCalledWith(WIKI, undefined);
		expect(open).not.toHaveBeenCalled();
	});

	it("a refused ticket (the gateway lock is missing) shows the server's own words", async () => {
		const { ctx } = context();
		openServiceInTab.mockRejectedValueOnce(
			new Error("Close the plain HTTP address first"),
		);
		launchEntry(registryEntry("tab"), ctx);
		await vi.waitFor(() =>
			expect(ctx.notify).toHaveBeenCalledWith(
				"Close the plain HTTP address first",
			),
		);
	});

	it("a failure without words says so plainly", async () => {
		const { ctx } = context();
		openServiceInTab.mockRejectedValueOnce("boom");
		launchEntry(registryEntry("tab"), ctx);
		await vi.waitFor(() =>
			expect(ctx.notify).toHaveBeenCalledWith(
				"neod could not open that app in a tab.",
			),
		);
	});
});
