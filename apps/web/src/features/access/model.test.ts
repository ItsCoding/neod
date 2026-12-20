import { APP_IDS, type AppId, type Level, PRESET } from "@neo/shared";
import { describe, expect, it } from "vitest";
import { BUILTIN_APPS } from "@/features/desktop/builtin-apps";
import { accessAppsOf, type Levels, mayOpen, viewOnlyOf } from "./model";

const levels = (over: Partial<Record<AppId, Level>> = {}): Levels =>
	({
		...Object.fromEntries(APP_IDS.map((app) => [app, "full"])),
		...over,
	}) as Levels;

describe("which access apps a desktop app is", () => {
	it("knows every built-in app: mapped, or the Overview, which belongs to none", () => {
		for (const app of BUILTIN_APPS)
			expect(accessAppsOf(app.id).length > 0 || app.id === "home", app.id).toBe(
				true,
			);
	});

	it("maps the apps the way the server's map does", () => {
		expect(accessAppsOf("docker")).toEqual(["docker"]);
		expect(accessAppsOf("terminal")).toEqual(["hostTerminal", "shells"]);
		expect(accessAppsOf("maintenance")).toEqual(["settings"]);
		expect(accessAppsOf("backups")).toEqual(["settings"]);
		expect(accessAppsOf("disk")).toEqual(["activity"]);
		expect(accessAppsOf("browser")).toEqual(["serviceApps"]);
		expect(accessAppsOf("home")).toEqual([]);
		expect(accessAppsOf("not-an-app")).toEqual([]);
	});
});

describe("mayOpen", () => {
	it("shows an app that none of its access apps hides", () => {
		expect(mayOpen(levels({ docker: "view" }), "docker")).toBe(true);
	});

	it("hides an app whose access apps are all hidden", () => {
		expect(mayOpen(levels({ docker: "hidden" }), "docker")).toBe(false);
		expect(
			mayOpen(levels({ hostTerminal: "hidden", shells: "hidden" }), "terminal"),
		).toBe(false);
	});

	it("shows the Terminal while either of its two apps is there", () => {
		expect(mayOpen(levels({ hostTerminal: "hidden" }), "terminal")).toBe(true);
		expect(mayOpen(levels({ shells: "hidden" }), "terminal")).toBe(true);
	});

	it("shows everything while the levels are not known, and apps that belong to no access app", () => {
		expect(mayOpen(undefined, "docker")).toBe(true);
		expect(mayOpen(levels({ settings: "hidden" }), "home")).toBe(true);
	});

	it("hides on the Internet column of the preset what the preset hides", () => {
		const internet = Object.fromEntries(
			APP_IDS.map((app) => [app, PRESET.levels[app].internet]),
		) as Levels;
		expect(mayOpen(internet, "docker")).toBe(false);
		expect(mayOpen(internet, "files")).toBe(true);
		expect(mayOpen(internet, "drop")).toBe(true);
		expect(mayOpen(internet, "terminal")).toBe(false);
	});
});

describe("viewOnlyOf: the banner at the top of an app", () => {
	it("is none for a full app, and for an unknown state", () => {
		expect(
			viewOnlyOf({ app: "docker", levels: levels(), network: "tailscale" }),
		).toBeNull();
		expect(
			viewOnlyOf({ app: "docker", levels: undefined, network: undefined }),
		).toBeNull();
	});

	it("says changes need the LAN for a view only app", () => {
		expect(
			viewOnlyOf({
				app: "docker",
				levels: levels({ docker: "view" }),
				network: "tailscale",
			}),
		).toEqual({ text: "View only from Tailscale · changes need your LAN" });
		expect(
			viewOnlyOf({
				app: "files",
				levels: levels({ files: "view" }),
				network: "internet",
			}),
		).toEqual({ text: "View only from the Internet · changes need your LAN" });
	});

	it("has none for a hidden app (the app is not there to show it)", () => {
		expect(
			viewOnlyOf({
				app: "docker",
				levels: levels({ docker: "hidden" }),
				network: "internet",
			}),
		).toBeNull();
	});

	it("leaves the Terminal without one while one of its apps allows changes", () => {
		const base = { app: "terminal", network: "tailscale" as const };
		expect(
			viewOnlyOf({
				...base,
				levels: levels({ hostTerminal: "full", shells: "full" }),
			}),
		).toBeNull();
		expect(
			viewOnlyOf({
				...base,
				levels: levels({ hostTerminal: "full", shells: "view" }),
			}),
		).toBeNull();
		expect(
			viewOnlyOf({
				...base,
				levels: levels({ hostTerminal: "hidden", shells: "full" }),
			}),
		).toBeNull();
	});

	it("says view only for the Terminal when none of its apps may change", () => {
		expect(
			viewOnlyOf({
				app: "terminal",
				network: "tailscale",
				levels: levels({ hostTerminal: "view", shells: "view" }),
			}),
		).toEqual({ text: "View only from Tailscale · changes need your LAN" });
	});

	it("says where to change the policy when the LAN itself is view only", () => {
		expect(
			viewOnlyOf({
				app: "docker",
				levels: levels({ docker: "view" }),
				network: "lan",
			}),
		).toEqual({
			text: "View only from your LAN · change it in Settings › Access by network",
		});
	});

	it("has none for an app that belongs to no access app", () => {
		expect(
			viewOnlyOf({
				app: "home",
				levels: levels({ docker: "view" }),
				network: "tailscale",
			}),
		).toBeNull();
	});
});
