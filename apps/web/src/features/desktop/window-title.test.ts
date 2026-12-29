import { describe, expect, it } from "vitest";
import { BUILTIN_APPS } from "./builtin-apps";
import { composeTitle } from "./compose-title";
import { appTitleOf, pageLabelOf, windowTitle } from "./window-title";

const win = (app: string, title: string, href: string | null, svc = null) => ({
	app,
	title,
	href,
	svc,
});

describe("composeTitle", () => {
	it("puts the page after the app with a dash", () => {
		expect(composeTitle("Settings", "Access by network")).toBe(
			"Settings — Access by network",
		);
	});

	it("is just the app when the page has no name of its own or is the app", () => {
		expect(composeTitle("Docker", "Docker")).toBe("Docker");
		expect(composeTitle("Docker", "")).toBe("Docker");
		expect(composeTitle("Docker", null)).toBe("Docker");
	});

	it("does not say the app twice", () => {
		expect(composeTitle("Docker", "Docker — immich")).toBe("Docker — immich");
		expect(composeTitle("Files", "Files on vm-web: dev")).toBe(
			"Files on vm-web: dev",
		);
		expect(composeTitle("Assistant", "Assistant: backups")).toBe(
			"Assistant: backups",
		);
	});
});

describe("pageLabelOf", () => {
	it("names the Settings page by its section", () => {
		expect(pageLabelOf("settings", "/settings/access")).toBe(
			"Access by network",
		);
		expect(pageLabelOf("settings", "/settings/appearance")).toBe(
			"Appearance & Dock",
		);
		expect(pageLabelOf("settings", "/settings")).toBeNull();
	});

	it("names the setup list, which has no section of its own", () => {
		expect(pageLabelOf("settings", "/settings/setup")).toBe(
			"Finish setting up",
		);
	});

	it("names a section of another app by its root, and the app's start page nothing", () => {
		expect(pageLabelOf("docker", "/docker/containers")).toBe("Containers");
		expect(pageLabelOf("docker", "/docker")).toBeNull();
		expect(pageLabelOf("network", "/network/traffic?x=1")).toBe("Traffic");
		expect(pageLabelOf("disk", "/disk/space")).toBe("Space");
	});

	it("a page inside a section keeps the section's name", () => {
		expect(pageLabelOf("machines", "/machines/library/new")).toBe(
			"Disk image library",
		);
	});

	it("has no name for an app without roots, or no address", () => {
		expect(pageLabelOf("home", "/home")).toBeNull();
		expect(pageLabelOf("docker", null)).toBeNull();
	});
});

describe("windowTitle", () => {
	it("is 'App — Page' for a page of a page app", () => {
		expect(
			windowTitle(
				win("settings", "Settings", "/settings/sign-in"),
				BUILTIN_APPS,
			),
		).toBe("Settings — Sign-in security");
		expect(
			windowTitle(win("docker", "immich", "/docker/immich"), BUILTIN_APPS),
		).toBe("Docker — immich");
		expect(
			windowTitle(win("network", "Network", "/network/traffic"), BUILTIN_APPS),
		).toBe("Network — Traffic");
	});

	it("is the app alone on its start page", () => {
		expect(windowTitle(win("docker", "Docker", "/docker"), BUILTIN_APPS)).toBe(
			"Docker",
		);
		expect(windowTitle(win("home", "Overview", "/home"), BUILTIN_APPS)).toBe(
			"Overview",
		);
	});

	it("leaves a web app and an unknown app as they are", () => {
		expect(
			windowTitle(
				win("service", "Jellyfin", null, "abc123" as never),
				BUILTIN_APPS,
			),
		).toBe("Jellyfin");
		expect(windowTitle(win("counter", "Counter", null), BUILTIN_APPS)).toBe(
			"Counter",
		);
	});
});

describe("appTitleOf", () => {
	it("is the app's name for a page app and nothing for a web app", () => {
		expect(
			appTitleOf(win("settings", "Settings", "/settings"), BUILTIN_APPS),
		).toBe("Settings");
		expect(
			appTitleOf(
				win("service", "Jellyfin", null, "abc" as never),
				BUILTIN_APPS,
			),
		).toBeUndefined();
	});
});
