import { describe, expect, test } from "vitest";
import { isSafeNextPath } from "./desktop.js";
import { FeatureId } from "./features.js";
import { GatewayLabel } from "./gateway.js";
import {
	DEFAULT_VSCODE_SETTINGS,
	DeepLinkError,
	isUsableFolder,
	VSCODE,
	VSCODE_SOCKET_NAME,
	VsCodeSettings,
	vscodeLabel,
	vscodeOpenPath,
	vscodeRemoteUrl,
	vscodeSocketPath,
} from "./vscode.js";

describe("the feature", () => {
	test("vscode is a feature id", () => {
		expect(FeatureId.safeParse("vscode").success).toBe(true);
	});
});

describe("vscodeLabel", () => {
	test("the host is code-neo; a machine is code-<name>, always a valid gateway label", () => {
		expect(vscodeLabel("host")).toBe("code-neo");
		expect(vscodeLabel("dev-box")).toBe("code-dev-box");
		expect(vscodeLabel("Dev Box 2")).toBe("code-dev-box-2");
		expect(vscodeLabel("ünï cödé")).toBe("code-n-c-d");
		expect(vscodeLabel("---")).toBe("code-machine");
		expect(vscodeLabel("neo")).toBe("code-neo-vm");
		const long = vscodeLabel("a".repeat(200));
		expect(long.length).toBeLessThanOrEqual(63);
		for (const name of [
			"host",
			"dev-box",
			"Dev Box 2",
			"ünï cödé",
			"---",
			"neo",
			"a".repeat(200),
			"xn--x",
			"x_y.z",
		])
			expect(GatewayLabel.safeParse(vscodeLabel(name)).success, name).toBe(
				true,
			);
	});
});

describe("folders", () => {
	test("a usable folder is absolute without control characters", () => {
		expect(isUsableFolder("/home/user/my project")).toBe(true);
		expect(isUsableFolder("/")).toBe(true);
		for (const bad of [
			"",
			"relative",
			"/a\nb",
			"/a\u0000b",
			"/a\u007fb",
			`/${"x".repeat(5000)}`,
		])
			expect(isUsableFolder(bad), JSON.stringify(bad).slice(0, 20)).toBe(false);
	});

	test("the open path carries the folder percent-encoded and is a safe next-path", () => {
		expect(vscodeOpenPath(null)).toBe("/");
		expect(vscodeOpenPath(undefined)).toBe("/");
		expect(vscodeOpenPath("")).toBe("/");
		expect(vscodeOpenPath("relative")).toBe("/");
		expect(vscodeOpenPath("/home/user")).toBe("/?folder=%2Fhome%2Fuser");
		const odd = "/home/user/my project/ünï 'q' \"d\" & #1 ?x=y\\z";
		const path = vscodeOpenPath(odd);
		expect(path.startsWith("/?folder=")).toBe(true);
		expect(isSafeNextPath(path)).toBe(true);
		expect(decodeURIComponent(path.slice("/?folder=".length))).toBe(odd);
		// a folder whose encoding is too long for a path falls back to the start page
		expect(vscodeOpenPath(`/${"ü".repeat(900)}`)).toBe("/");
	});
});

describe("vscodeRemoteUrl", () => {
	test("is vscode://vscode-remote/ssh-remote+<user>@<host>/<folder>", () => {
		expect(
			vscodeRemoteUrl({
				user: "user",
				host: "neo.local",
				folder: "/home/user/project",
			}),
		).toBe(
			"vscode://vscode-remote/ssh-remote+user@neo.local/home/user/project",
		);
		expect(
			vscodeRemoteUrl({ user: "user", host: "192.168.1.20", folder: null }),
		).toBe("vscode://vscode-remote/ssh-remote+user@192.168.1.20/");
	});

	test("escapes every segment of a folder: spaces, unicode, quotes, reserved characters", () => {
		expect(
			vscodeRemoteUrl({
				user: "user",
				host: "h",
				folder: "/home/user/my project",
			}),
		).toBe("vscode://vscode-remote/ssh-remote+user@h/home/user/my%20project");
		expect(
			vscodeRemoteUrl({ user: "user", host: "h", folder: "/srv/ünï/日本" }),
		).toBe(
			"vscode://vscode-remote/ssh-remote+user@h/srv/%C3%BCn%C3%AF/%E6%97%A5%E6%9C%AC",
		);
		const url = vscodeRemoteUrl({
			user: "user",
			host: "h",
			folder: `/a/it's "q" (1) *!/b?c#d%e&f=g;h`,
		});
		expect(url).toBe(
			"vscode://vscode-remote/ssh-remote+user@h/a/it%27s%20%22q%22%20%281%29%20%2A%21/b%3Fc%23d%25e%26f%3Dg%3Bh",
		);
		expect(url).not.toMatch(/['"()*! ]/);
		// the URL has exactly the parts expected: no query, no fragment from the folder
		const parsed = new URL(url);
		expect(parsed.search).toBe("");
		expect(parsed.hash).toBe("");
		expect(decodeURIComponent(parsed.pathname.split("@h")[1] ?? "")).toBe(
			`/a/it's "q" (1) *!/b?c#d%e&f=g;h`,
		);
	});

	test("an empty segment and a trailing slash survive", () => {
		expect(
			vscodeRemoteUrl({ user: "user", host: "h", folder: "/home/user/" }),
		).toBe("vscode://vscode-remote/ssh-remote+user@h/home/user/");
		expect(vscodeRemoteUrl({ user: "user", host: "h", folder: "/" })).toBe(
			"vscode://vscode-remote/ssh-remote+user@h/",
		);
	});

	test("IPv6 hosts keep their colons, brackets are dropped, a zone id is escaped", () => {
		expect(
			vscodeRemoteUrl({
				user: "user",
				host: "fd7a:115c:a1e0::1",
				folder: "/x",
			}),
		).toBe("vscode://vscode-remote/ssh-remote+user@fd7a:115c:a1e0::1/x");
		expect(
			vscodeRemoteUrl({ user: "user", host: "[2001:db8::7]", folder: "/x" }),
		).toBe("vscode://vscode-remote/ssh-remote+user@2001:db8::7/x");
		expect(
			vscodeRemoteUrl({ user: "user", host: "fe80::1%eth0", folder: "/x" }),
		).toBe("vscode://vscode-remote/ssh-remote+user@fe80::1%25eth0/x");
	});

	test("the ssh port is part of the link when it is not 22: host:port, [ipv6]:port", () => {
		expect(vscodeRemoteUrl({ user: "user", host: "h", port: 22 })).toBe(
			"vscode://vscode-remote/ssh-remote+user@h/",
		);
		expect(vscodeRemoteUrl({ user: "user", host: "h" })).toBe(
			"vscode://vscode-remote/ssh-remote+user@h/",
		);
		expect(
			vscodeRemoteUrl({
				user: "user",
				host: "dev.lan",
				port: 2222,
				folder: "/x",
			}),
		).toBe("vscode://vscode-remote/ssh-remote+user@dev.lan:2222/x");
		expect(
			vscodeRemoteUrl({
				user: "user",
				host: "fd00::5",
				port: 2222,
				folder: "/x",
			}),
		).toBe("vscode://vscode-remote/ssh-remote+user@%5Bfd00::5%5D:2222/x");
		for (const port of [0, 70_000, 22.5, Number.NaN])
			expect(() => vscodeRemoteUrl({ user: "user", host: "h", port })).toThrow(
				DeepLinkError,
			);
	});

	test("a host that starts with a dash is refused: ssh would take it for an option", () => {
		for (const host of [
			"-oProxyCommand=touch_x",
			"-h",
			"--",
			"[-x]",
			" -oProxyCommand=x",
		])
			expect(
				() => vscodeRemoteUrl({ user: "user", host, folder: "/" }),
				host,
			).toThrow(DeepLinkError);
		// a dash inside is a host name like any other
		expect(vscodeRemoteUrl({ user: "user", host: "my-box.lan" })).toContain(
			"@my-box.lan/",
		);
	});

	test("a folder that is not usable opens the root; a bad host or user is refused", () => {
		expect(
			vscodeRemoteUrl({ user: "user", host: "h", folder: "relative" }),
		).toBe("vscode://vscode-remote/ssh-remote+user@h/");
		expect(vscodeRemoteUrl({ user: "user", host: "h", folder: "/a\nb" })).toBe(
			"vscode://vscode-remote/ssh-remote+user@h/",
		);
		for (const host of [
			"",
			"  ",
			"a b",
			"a/b",
			"a@b",
			"a\\b",
			"h\ni",
			"x".repeat(300),
		])
			expect(
				() => vscodeRemoteUrl({ user: "user", host, folder: "/" }),
				JSON.stringify(host).slice(0, 10),
			).toThrow(DeepLinkError);
		for (const user of ["", "a b", "a@b", "-x", "1x", "a/b", "x".repeat(70)])
			expect(
				() => vscodeRemoteUrl({ user, host: "h", folder: "/" }),
				user,
			).toThrow(DeepLinkError);
	});

	test("surrounding spaces of the host and user are ignored", () => {
		expect(
			vscodeRemoteUrl({ user: " user ", host: " neo.local ", folder: "/x" }),
		).toBe("vscode://vscode-remote/ssh-remote+user@neo.local/x");
	});
});

describe("settings", () => {
	test("the idle time is 5 minutes to 24 hours, 30 by default", () => {
		expect(DEFAULT_VSCODE_SETTINGS.idleMinutes).toBe(30);
		expect(
			VsCodeSettings.safeParse({ idleMinutes: VSCODE.IDLE_MIN_MINUTES })
				.success,
		).toBe(true);
		expect(
			VsCodeSettings.safeParse({ idleMinutes: VSCODE.IDLE_MAX_MINUTES })
				.success,
		).toBe(true);
		for (const bad of [4, 1441, 30.5, "30", null])
			expect(VsCodeSettings.safeParse({ idleMinutes: bad }).success).toBe(
				false,
			);
		expect(
			VsCodeSettings.safeParse({ idleMinutes: 30, extra: 1 }).success,
		).toBe(false);
	});
});

describe("the host-side sockets", () => {
	test("one `<owner id>.sock` per machine in the reserved directory; only plain owner ids", () => {
		expect(vscodeSocketPath(VSCODE.SOCKET_DIR, "host")).toBe(
			"/var/lib/neo-gateway/vscode/host.sock",
		);
		const uuid = "7d4a1c52-0b7e-4c3f-9a55-3c1f0e2b8a10";
		const path = vscodeSocketPath(VSCODE.SOCKET_DIR, uuid);
		expect(path).toBe(`/var/lib/neo-gateway/vscode/${uuid}.sock`);
		// short enough for sun_path, with the reserved directory and a uuid
		expect(path.length).toBeLessThan(VSCODE.SOCKET_PATH_MAX);
		expect(VSCODE_SOCKET_NAME.test(`${uuid}.sock`)).toBe(true);
		for (const id of [
			"",
			"Host",
			"a/b",
			"../x",
			"a b",
			"-x",
			".x",
			"a".repeat(49),
		]) {
			expect(() => vscodeSocketPath(VSCODE.SOCKET_DIR, id), id).toThrow();
			expect(VSCODE_SOCKET_NAME.test(`${id}.sock`), id).toBe(false);
		}
	});
});
