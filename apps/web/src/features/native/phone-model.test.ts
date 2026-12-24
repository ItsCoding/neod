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

	it("apps with unsaved work do not count toward the limit: the others keep their six places", () => {
		const held: AppId[] = [
			"home",
			"machines",
			"docker",
			"terminal",
			"notes",
			"files",
		];
		const others: AppId[] = [
			"settings",
			"network",
			"activity",
			"backups",
			"disk",
			"drop",
		];
		const all = run([
			...held.flatMap((app) => [
				{ type: "open", app, href: `/${app}` } as const,
				{ type: "keep", app, on: true } as const,
			]),
			...others.map((app) => ({ type: "open", app, href: `/${app}` }) as const),
		]);
		expect(all.mounted).toEqual([...held, ...others]);
		// the seventh without work drops the oldest without work
		const more = run([{ type: "open", app: "store", href: "/store" }], all);
		expect(more.mounted).toEqual([...held, ...others.slice(1), "store"]);
		// one that lets go counts again, and goes first: it is the oldest
		const saved = run(
			[
				{ type: "keep", app: "home", on: false },
				{ type: "open", app: "maintenance", href: "/maintenance" },
			],
			more,
		);
		expect(saved.mounted).not.toContain("home");
		expect(saved.mounted).not.toContain("settings");
		expect(saved.mounted).toHaveLength(held.length - 1 + MAX_MOUNTED);
	});

	it("open of the front app with no href keeps its screen while it holds unsaved work", () => {
		const state = run([
			{ type: "open", app: "docker", href: "/docker/blog" },
			{ type: "keep", app: "docker", on: true },
			{ type: "open", app: "docker" },
		]);
		expect(state.hrefs.docker).toBe("/docker/blog");
	});

	it("open of the front app with no href goes to its root when its holds lose nothing or ask for themselves", () => {
		const state = run([
			{ type: "open", app: "assistant", href: "/assistant/c1" },
			{ type: "keep", app: "assistant", on: true, blocks: false },
			{ type: "open", app: "assistant" },
		]);
		expect(state.hrefs.assistant).toBeUndefined();
		// kept all the same: it takes none of the six places
		expect(state.kept).toEqual(["assistant"]);
		// one screen that would lose its work is enough to stay, until it lets go
		const both = run(
			[
				{ type: "navigated", app: "assistant", href: "/assistant/rules" },
				{ type: "keep", app: "assistant", on: true, blocks: true },
				{ type: "open", app: "assistant" },
			],
			state,
		);
		expect(both.hrefs.assistant).toBe("/assistant/rules");
		const saved = run(
			[
				{ type: "keep", app: "assistant", on: true, blocks: false },
				{ type: "open", app: "assistant" },
			],
			both,
		);
		expect(saved.hrefs.assistant).toBeUndefined();
		expect(saved.kept).toEqual(["assistant"]);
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
