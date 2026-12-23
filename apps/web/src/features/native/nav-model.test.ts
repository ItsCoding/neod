import { describe, expect, it } from "vitest";
import type { BuiltinAppId } from "@/page-def";
import { appKeyOf, isRootHref, parentHref } from "./nav-model";

const nativeMachines = (app: BuiltinAppId) => app === "machines";
const nothingNative = () => false;

describe("appKeyOf", () => {
	it("a detail page of a native app is the app's one window", () => {
		expect(appKeyOf("/machines/web01", "desktop", nativeMachines)).toBe(
			"machines",
		);
		expect(
			appKeyOf("/machines/web01/hardware", "desktop", nativeMachines),
		).toBe("machines");
		expect(appKeyOf("/machines/new", "desktop", nativeMachines)).toBe(
			"machines",
		);
		expect(appKeyOf("/machines/library", "desktop", nativeMachines)).toBe(
			"machines",
		);
		expect(appKeyOf("/machines/web01/screen", "desktop", nativeMachines)).toBe(
			"machines",
		);
	});

	it("a native app with several windows (Files) keeps the key its page gives the window; the phone still has one app", () => {
		const nativeFiles = (app: BuiltinAppId) => app === "files";
		expect(appKeyOf("/files", "desktop", nativeFiles)).toBe("files");
		expect(appKeyOf("/files?path=%2Fetc", "desktop", nativeFiles)).toBe(
			"files",
		);
		expect(
			appKeyOf("/files?instance=k3j2h1&path=%2Fetc", "desktop", nativeFiles),
		).toBe("files:k3j2h1");
		expect(appKeyOf("/files?instance=k3j2h1", "phone", nativeFiles)).toBe(
			"files",
		);
	});

	it("a page of an app that is not native yet keeps the row's own window key", () => {
		expect(appKeyOf("/machines/web01", "desktop", nothingNative)).toBe(
			"machine:web01",
		);
		expect(appKeyOf("/machines/new", "desktop", nothingNative)).toBe(
			"machines/new",
		);
		expect(appKeyOf("/docker/blog", "desktop", nativeMachines)).toBe(
			"stack:blog",
		);
		expect(
			appKeyOf("/terminal/abc?instance=w1", "desktop", nativeMachines),
		).toBe("terminal:w1");
	});

	it("the phone keys every app by its id, native or not", () => {
		expect(appKeyOf("/machines/web01", "phone", nothingNative)).toBe(
			"machines",
		);
		expect(appKeyOf("/docker/blog/compose", "phone", nothingNative)).toBe(
			"docker",
		);
		expect(appKeyOf("/terminal/abc", "phone", nativeMachines)).toBe("terminal");
		expect(appKeyOf("/backups", "phone")).toBe("backups");
	});

	it("an href that is not a page has no key", () => {
		expect(appKeyOf("/login", "desktop", nativeMachines)).toBeNull();
		expect(appKeyOf("/nope", "phone")).toBeNull();
		expect(appKeyOf("//machines/web01", "desktop")).toBeNull();
	});

	it("by default the app records decide: Overview, Machines and Docker are native, the others are not yet", () => {
		expect(appKeyOf("/home", "desktop")).toBe("home");
		expect(appKeyOf("/machines/web01", "desktop")).toBe("machines");
		expect(appKeyOf("/machines/new", "desktop")).toBe("machines");
		expect(appKeyOf("/docker/blog", "desktop")).toBe("docker");
		expect(appKeyOf("/backups", "desktop")).toBe("backups");
	});
});

describe("parentHref", () => {
	it.each([
		["/machines/new", "/machines"],
		["/machines/web01", "/machines"],
		["/machines/web01/hardware", "/machines"],
		["/machines/web01/screen", "/machines/web01/console"],
		["/machines/my%20vm/screen", "/machines/my%20vm/console"],
		["/terminal/new", "/terminal/sessions"],
		["/terminal/abc123", "/terminal/sessions"],
		["/notes/abcdefghij12", "/notes"],
		["/assistant/chat1", "/assistant"],
		["/settings/network", "/settings"],
	])("the parent of %s is %s", (href, parent) => {
		expect(parentHref(href)).toBe(parent);
	});

	it.each([
		"/home",
		"/machines",
		"/machines/library",
		"/terminal/sessions",
		"/notes",
		"/activity/system",
		"/settings",
		"/backups",
		"/login",
		"/nope",
	])("%s has no parent", (href) => {
		expect(parentHref(href)).toBeNull();
	});

	it("a row whose parent is its own address is a root: Files' places list is /files", () => {
		expect(parentHref("/files")).toBeNull();
		expect(isRootHref("/files")).toBe(true);
		expect(parentHref("/files?path=%2Fetc")).toBe("/files");
		expect(isRootHref("/files?path=%2Fetc")).toBe(false);
	});

	it("a Files window's root is its own address, instance and all", () => {
		expect(parentHref("/files?instance=k3j2h1")).toBeNull();
		expect(isRootHref("/files?instance=k3j2h1")).toBe(true);
		expect(parentHref("/files?instance=k3j2h1&path=%2Fetc")).toBe(
			"/files?instance=k3j2h1",
		);
		expect(isRootHref("/files?instance=k3j2h1&path=%2Fetc")).toBe(false);
	});
});

describe("isRootHref", () => {
	it("is true for the root screens of an app", () => {
		for (const href of [
			"/home",
			"/machines",
			"/machines/library",
			"/terminal/sessions",
			"/activity/system",
			"/backups",
		]) {
			expect(isRootHref(href), href).toBe(true);
		}
	});

	it("is false for pushed screens and for hrefs that are not pages", () => {
		for (const href of ["/machines/web01", "/notes/abcdefghij12", "/nope"]) {
			expect(isRootHref(href), href).toBe(false);
		}
	});
});
