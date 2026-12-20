import type { ServiceApp } from "@neo/shared";
import { describe, expect, it, vi } from "vitest";
import type { RegistryEntry } from "@/features/desktop/app-registry";
import type { AppDef } from "@/features/desktop/registry";
import { launchOnPhone, refOfPhoneApp } from "./phone-launch";

const service = { routeId: "abcdefabcdef", title: "Notes" } as ServiceApp;
const def = { id: "machines" } as AppDef;
const entry = (open: RegistryEntry["open"]) =>
	({ ref: "builtin:machines", open }) as RegistryEntry;

const tabs = vi.hoisted(() => ({
	openExternal: vi.fn(),
	openServiceInTab: vi.fn(() => Promise.resolve()),
}));
vi.mock("@/features/desktop/service-tab", () => tabs);

describe("launchOnPhone", () => {
	it("a built-in app opens as the app", () => {
		const openApp = vi.fn();
		launchOnPhone(entry({ how: "builtin", def }), { openApp, notify: vi.fn() });
		expect(openApp).toHaveBeenCalledWith("machines");
	});

	it("a gateway app opens as a phone app of its own", () => {
		const openApp = vi.fn();
		launchOnPhone(entry({ how: "window", service }), {
			openApp,
			notify: vi.fn(),
		});
		expect(openApp).toHaveBeenCalledWith("svc:abcdefabcdef");
	});

	it("an app the owner wants in a browser tab opens a tab with its ticket", () => {
		const openApp = vi.fn();
		launchOnPhone(entry({ how: "tab-service", service, path: "/x" }), {
			openApp,
			notify: vi.fn(),
		});
		expect(openApp).not.toHaveBeenCalled();
		expect(tabs.openServiceInTab).toHaveBeenCalledWith(service, "/x");
	});

	it("a link opens a real tab", () => {
		launchOnPhone(entry({ how: "tab", url: "https://example.org/" }), {
			openApp: vi.fn(),
			notify: vi.fn(),
		});
		expect(tabs.openExternal).toHaveBeenCalledWith("https://example.org/");
	});

	it("a refused address says why", () => {
		const notify = vi.fn();
		launchOnPhone(entry({ how: "refused", reason: "That is neod itself" }), {
			openApp: vi.fn(),
			notify,
		});
		expect(notify).toHaveBeenCalledWith("That is neod itself");
	});
});

describe("refOfPhoneApp", () => {
	it("is the ref the dock and the recents know the app by", () => {
		expect(refOfPhoneApp("machines")).toBe("builtin:machines");
		expect(refOfPhoneApp("browser")).toBe("builtin:browser");
		expect(refOfPhoneApp("svc:abcdefabcdef")).toBe("svc:abcdefabcdef");
	});
});
