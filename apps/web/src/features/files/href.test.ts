import { describe, expect, it } from "vitest";
import { matchPage } from "@/pages";
import { filesAddress, filesHref, filesRemoteHref } from "./href";

describe("filesHref (a link into Files)", () => {
	it("is the plain page without a folder or an instance", () => {
		expect(filesHref(undefined, undefined)).toBe("/files");
	});

	it("carries the folder and the instance token of the window it is meant for", () => {
		expect(filesHref("/srv/stacks", "k3j2h1")).toBe(
			"/files?path=%2Fsrv%2Fstacks&instance=k3j2h1",
		);
		expect(filesHref(undefined, "k3j2h1")).toBe("/files?instance=k3j2h1");
	});
});

describe("filesAddress (what the one Files window keeps in its address)", () => {
	it("is the plain page for nothing", () => {
		expect(filesAddress({})).toBe("/files");
	});

	it("names the folder and, when a file is open, the file", () => {
		expect(filesAddress({ path: "/etc" })).toBe("/files?path=%2Fetc");
		expect(filesAddress({ path: "/etc", file: "/etc/hosts" })).toBe(
			"/files?path=%2Fetc&file=%2Fetc%2Fhosts",
		);
		expect(filesAddress({ file: "/etc/hosts" })).toBe(
			"/files?file=%2Fetc%2Fhosts",
		);
	});

	it("carries no instance unless the window has one", () => {
		expect(filesAddress({ path: "/var" })).not.toContain("instance");
	});

	it("keeps the window's instance and its second pane, in a stable order", () => {
		expect(filesAddress({ instance: "k3j2h1" })).toBe("/files?instance=k3j2h1");
		expect(
			filesAddress({
				session: "k3j2h1a9b0",
				split: "/srv",
				file: "/etc/hosts",
				path: "/etc",
				target: "vm-web",
				instance: "k3j2h1",
			}),
		).toBe(
			"/files?instance=k3j2h1&target=vm-web&path=%2Fetc&file=%2Fetc%2Fhosts&split=%2Fsrv&session=k3j2h1a9b0",
		);
	});

	it("comes back whole from the page table", () => {
		const view = {
			instance: "k3j2h1",
			path: "/etc",
			file: "/etc/hosts",
			split: "/srv/my stack & more",
		};
		expect(matchPage(filesAddress(view))?.search).toMatchObject(view);
	});
});

describe("what links into Files carry", () => {
	it("a folder with spaces, & and unicode comes back unchanged from the page table, whatever the instance token", () => {
		const folder = "/srv/stacks/my stack & more/ü";
		for (const href of [
			filesHref(folder, undefined),
			filesHref(folder, "k3j2h1"),
			filesAddress({ path: folder }),
		]) {
			const match = matchPage(href);
			expect(match?.page.app).toBe("files");
			expect(match?.search).toMatchObject({ path: folder });
		}
	});

	it("a window is its instance: a link without one is the plain key (the desktop gives it a new window)", () => {
		const key = (href: string) => {
			const match = matchPage(href);
			return match?.page.windowKey(match.params, match.search);
		};
		expect(key(filesHref("/etc", undefined))).toBe("files");
		expect(key(filesHref("/etc", "k3j2h1"))).toBe("files:k3j2h1");
		expect(key(filesAddress({ instance: "k3j2h1", path: "/etc" }))).toBe(
			"files:k3j2h1",
		);
		expect(key("/files?instance=NOT-A-TOKEN")).toBe("files");
		expect(key(`/files?instance=${"a".repeat(17)}`)).toBe("files");
	});
});

describe("filesRemoteHref (the files of a machine, from its terminal session)", () => {
	it("names the machine, the folder and the session", () => {
		expect(filesRemoteHref("vm-web", "/home/dev", "k3j2h1a9b0")).toBe(
			"/files?target=vm-web&path=%2Fhome%2Fdev&session=k3j2h1a9b0",
		);
	});

	it("leaves out what is not known", () => {
		expect(filesRemoteHref("vm-web", undefined)).toBe("/files?target=vm-web");
		expect(filesRemoteHref("vm-web", "/srv", undefined)).toBe(
			"/files?target=vm-web&path=%2Fsrv",
		);
	});

	it("is the Files page of the table, without an instance (so it opens a new window), with the three parts back", () => {
		const match = matchPage(
			filesRemoteHref("vm-web", "/home/dev", "k3j2h1a9b0"),
		);
		expect(match?.page.app).toBe("files");
		expect(match?.search).toMatchObject({
			target: "vm-web",
			path: "/home/dev",
			session: "k3j2h1a9b0",
		});
		expect(match?.page.windowKey(match.params, match.search)).toBe("files");
	});

	it("drops a target or a session that cannot be one", () => {
		const bad = matchPage("/files?target=..%2Fx&session=nope&path=%2Fsrv");
		expect(bad?.search).toMatchObject({
			path: "/srv",
			target: undefined,
			session: undefined,
		});
	});
});

describe("filesAddress keeps the remote view", () => {
	it("carries the target and the session beside the folder and the open file", () => {
		expect(
			filesAddress({
				target: "vm-web",
				session: "k3j2h1a9b0",
				path: "/etc",
				file: "/etc/hosts",
			}),
		).toBe(
			"/files?target=vm-web&path=%2Fetc&file=%2Fetc%2Fhosts&session=k3j2h1a9b0",
		);
	});
});

describe("the address of a machine's files and of one of its disks", () => {
	const searchOf = (href: string) => matchPage(href)?.search;

	it("keeps a machine whose name reads as a number or a word of JSON", () => {
		for (const target of ["2026", "true", "null", "vm-web"]) {
			const view = { target, path: "/srv" };
			expect(searchOf(filesAddress(view))).toMatchObject(view);
		}
		// typed by hand: still that machine, never this server's files under no name
		expect(searchOf("/files?target=2026")).toMatchObject({ target: "2026" });
	});

	it("is the disk's page with nothing of the files beside it", () => {
		expect(filesAddress({ target: "vm-web", disk: "vda" })).toBe(
			"/files?target=vm-web&disk=vda",
		);
		expect(
			searchOf(
				"/files?target=vm-web&disk=vda&path=%2Fetc&file=%2Fetc%2Fhosts&split=%2Fsrv&session=k3j2h1a9b0",
			),
		).toMatchObject({
			target: "vm-web",
			disk: "vda",
			path: undefined,
			file: undefined,
			split: undefined,
			session: undefined,
		});
		// a disk of no machine is nothing
		expect(searchOf("/files?disk=vda")).toMatchObject({ disk: undefined });
		expect(searchOf("/files?target=vm-web&disk=..%2Fx")).toMatchObject({
			disk: undefined,
		});
	});

	it("names the machine and the disk in the window's title, and goes up to the places", () => {
		const match = matchPage("/files?target=vm-web&disk=vda&instance=k3j2h1");
		if (!match) throw new Error("no page");
		expect(match.page.title?.(match.params, match.search)).toBe(
			"Files: vm-web vda",
		);
		expect(match.page.parent?.(match.params, match.search)).toBe(
			"/files?instance=k3j2h1",
		);
	});
});
