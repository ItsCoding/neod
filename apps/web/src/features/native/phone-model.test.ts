import { describe, expect, it } from "vitest";
import type { AppId } from "./app-host";
import {
	initialPhoneState,
	MAX_MOUNTED,
	type PhoneState,
	phoneReducer,
	targetOfHref,
} from "./phone-model";

const run = (
	actions: Parameters<typeof phoneReducer>[1][],
	from: PhoneState = initialPhoneState,
) => actions.reduce(phoneReducer, from);

describe("phoneReducer", () => {
	it("open adds the app, fronts it and keeps its href", () => {
		const state = run([{ type: "open", app: "machines", href: "/machines" }]);
		expect(state.front).toBe("machines");
		expect(state.mounted).toEqual(["machines"]);
		expect(state.hrefs.machines).toBe("/machines");
	});

	it("opening another app keeps the first one mounted with its href", () => {
		const state = run([
			{ type: "open", app: "home", href: "/home" },
			{ type: "open", app: "docker", href: "/docker/blog" },
		]);
		expect(state.front).toBe("docker");
		expect(state.mounted).toEqual(["home", "docker"]);
		expect(state.hrefs).toEqual({ home: "/home", docker: "/docker/blog" });
	});

	it("front brings a mounted app forward and makes it the most recent", () => {
		const state = run([
			{ type: "open", app: "home", href: "/home" },
			{ type: "open", app: "docker", href: "/docker" },
			{ type: "front", app: "home" },
		]);
		expect(state.front).toBe("home");
		expect(state.mounted).toEqual(["docker", "home"]);
		expect(state.hrefs.docker).toBe("/docker");
	});

	it("order is the stable order of first mounting: fronting an app again never reorders it", () => {
		const state = run([
			{ type: "open", app: "home", href: "/home" },
			{ type: "open", app: "docker", href: "/docker" },
			{ type: "front", app: "home" },
			{ type: "open", app: "docker", href: "/docker" },
			{ type: "back", app: "docker" },
		]);
		expect(state.order).toEqual(["home", "docker"]);
		// while the recency list keeps flipping
		expect(state.mounted).toEqual(["docker", "home"]);
	});

	it("a dropped app leaves the order too, and one mounted again joins the end", () => {
		const apps: AppId[] = [
			"home",
			"machines",
			"docker",
			"terminal",
			"notes",
			"files",
		];
		const six = run(
			apps.map((app) => ({ type: "open", app, href: `/${app}` }) as const),
		);
		const seven = run(
			[{ type: "open", app: "settings", href: "/settings" }],
			six,
		);
		expect(seven.order).toEqual([...apps.slice(1), "settings"]);
		const again = run([{ type: "open", app: "home", href: "/home" }], seven);
		expect(again.order).toEqual([...apps.slice(2), "settings", "home"]);
	});

	it("a 7th app drops the least recently fronted one with its stack", () => {
		const apps: AppId[] = [
			"home",
			"machines",
			"docker",
			"terminal",
			"notes",
			"files",
		];
		expect(apps.length).toBe(MAX_MOUNTED);
		const six = run(
			apps.map((app) => ({ type: "open", app, href: `/${app}` }) as const),
		);
		expect(six.mounted).toEqual(apps);
		const seven = run(
			[{ type: "open", app: "settings", href: "/settings" }],
			six,
		);
		expect(seven.mounted).toEqual([...apps.slice(1), "settings"]);
		expect(seven.hrefs.home).toBeUndefined();
		expect(seven.front).toBe("settings");
	});

	it("apps with unsaved work all stay; once one lets go, the next open drops down again", () => {
		const apps: AppId[] = [
			"home",
			"machines",
			"docker",
			"terminal",
			"notes",
			"files",
		];
		const all = run(
			apps.flatMap((app) => [
				{ type: "open", app, href: `/${app}` } as const,
				{ type: "keep", app, on: true } as const,
			]),
		);
		const seven = run(
			[{ type: "open", app: "settings", href: "/settings" }],
			all,
		);
		expect(seven.mounted).toEqual([...apps, "settings"]);
		const after = run(
			[
				{ type: "keep", app: "docker", on: false },
				{ type: "open", app: "network", href: "/network" },
			],
			seven,
		);
		// docker and settings hold nothing now: both are over the limit of six
		expect(after.mounted).toEqual([
			"home",
			"machines",
			"terminal",
			"notes",
			"files",
			"network",
		]);
	});

	it("fronting an app moves it out of the way of the drop", () => {
		const apps: AppId[] = [
			"home",
			"machines",
			"docker",
			"terminal",
			"notes",
			"files",
		];
		const six = run(
			apps.map((app) => ({ type: "open", app, href: `/${app}` }) as const),
		);
		const touched = run([{ type: "front", app: "home" }], six);
		const seven = run(
			[{ type: "open", app: "settings", href: "/settings" }],
			touched,
		);
		expect(seven.mounted).not.toContain("machines");
		expect(seven.mounted).toContain("home");
	});

	it("popToRoot forgets the stored href: the app shows its launch href again", () => {
		const state = run([
			{ type: "open", app: "machines", href: "/machines/web01/hardware" },
			{ type: "popToRoot", app: "machines" },
		]);
		expect(state.hrefs.machines).toBeUndefined();
		expect(state.mounted).toEqual(["machines"]);
	});

	it("open of the front app with no href pops it to its root", () => {
		const state = run([
			{ type: "open", app: "machines", href: "/machines/web01" },
			{ type: "open", app: "machines" },
		]);
		expect(state.hrefs.machines).toBeUndefined();
	});

	it("open of another app with no href keeps that app's stack", () => {
		const state = run([
			{ type: "open", app: "machines", href: "/machines/web01" },
			{ type: "open", app: "docker", href: "/docker" },
			{ type: "open", app: "machines" },
		]);
		expect(state.front).toBe("machines");
		expect(state.hrefs.machines).toBe("/machines/web01");
	});

	it("navigated stores the href of the app", () => {
		const state = run([
			{ type: "open", app: "machines", href: "/machines" },
			{ type: "navigated", app: "machines", href: "/machines/web01/console" },
		]);
		expect(state.hrefs.machines).toBe("/machines/web01/console");
	});

	it("navigated of an app that is not mounted is ignored", () => {
		const state = run([
			{ type: "navigated", app: "machines", href: "/machines" },
		]);
		expect(state).toEqual(initialPhoneState);
	});

	it("opening svc:x from Docker records where it was opened from", () => {
		const state = run([
			{ type: "open", app: "docker", href: "/docker" },
			{ type: "open", app: "svc:abcdefabcdef", from: "docker" },
		]);
		expect(state.openedFrom["svc:abcdefabcdef"]).toBe("docker");
		expect(state.front).toBe("svc:abcdefabcdef");
	});

	it("back from a web app returns to the app it came from", () => {
		const state = run([
			{ type: "open", app: "docker", href: "/docker" },
			{ type: "open", app: "svc:abcdefabcdef", from: "docker" },
			{ type: "back", app: "svc:abcdefabcdef" },
		]);
		expect(state.front).toBe("docker");
		expect(state.mounted).toEqual(["svc:abcdefabcdef", "docker"]);
	});

	it("back without a known origin goes to the most recent other app, else the library", () => {
		const some = run([
			{ type: "open", app: "home", href: "/home" },
			{ type: "open", app: "svc:abcdefabcdef" },
			{ type: "back", app: "svc:abcdefabcdef" },
		]);
		expect(some.front).toBe("home");
		const alone = run([
			{ type: "open", app: "svc:abcdefabcdef" },
			{ type: "back", app: "svc:abcdefabcdef" },
		]);
		expect(alone.front).toBe("library");
	});

	it("library shows the app library and a second library returns to the app", () => {
		const state = run([
			{ type: "open", app: "docker", href: "/docker" },
			{ type: "library" },
		]);
		expect(state.front).toBe("library");
		expect(state.mounted).toEqual(["docker"]);
		expect(run([{ type: "library" }], state).front).toBe("docker");
	});

	it("opening an app from the library leaves the library", () => {
		const state = run([
			{ type: "library" },
			{ type: "open", app: "notes", href: "/notes" },
		]);
		expect(state.front).toBe("notes");
	});
});

describe("targetOfHref", () => {
	const available = new Set(["home", "machines", "docker"]);

	it("a page of an available app is that app at that href", () => {
		expect(targetOfHref("/machines/web01/console", available)).toEqual({
			app: "machines",
			href: "/machines/web01/console",
		});
	});

	it("the window-only console screen belongs to Machines, as one app", () => {
		expect(targetOfHref("/machines/web01/screen", available)?.app).toBe(
			"machines",
		);
	});

	it("a page of an app this host does not have is no target", () => {
		expect(targetOfHref("/notes", available)).toBeNull();
	});

	it("things that are not pages are no target", () => {
		expect(targetOfHref("https://evil.example/", available)).toBeNull();
		expect(targetOfHref("//machines/web01", available)).toBeNull();
		expect(targetOfHref("/login", available)).toBeNull();
	});
});
