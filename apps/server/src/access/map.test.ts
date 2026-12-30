import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHost } from "@neo/host";
import { FeatureId } from "@neo/shared";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, test } from "vitest";
import { createApp } from "../app.js";
import { createAuth } from "../auth/sessions.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { appRouter } from "../routers/index.js";
import {
	appOfProcedure,
	appOfRoute,
	isTerminalSessionRoute,
	kindOfProcedure,
	kindOfRoute,
	terminalTargetOf,
} from "./map.js";
import { APP_IDS } from "./policy.js";

const procedures = (
	appRouter as unknown as {
		_def: { procedures: Record<string, { _def: { type: string } }> };
	}
)._def.procedures;
const paths = Object.keys(procedures);

describe("appOfProcedure", () => {
	test("every tRPC procedure of the app router is mapped (nothing escapes)", () => {
		expect(paths.length).toBeGreaterThan(300);
		const unmapped: string[] = [];
		for (const path of paths) {
			try {
				const mapped = appOfProcedure(path, {
					id: "s1",
					target: "host",
				});
				const apps = mapped === "open" ? [] : [mapped].flat();
				for (const app of apps)
					if (!APP_IDS.includes(app)) unmapped.push(`${path} -> ${app}`);
			} catch {
				unmapped.push(path);
			}
		}
		expect(unmapped).toEqual([]);
	});

	test("an unknown procedure throws (fail closed)", () => {
		expect(() => appOfProcedure("brandNew.thing")).toThrow();
		expect(() => appOfProcedure("terminal.sessions.fly")).toThrow();
		// A prefix match needs a whole segment.
		expect(() => appOfProcedure("stacksX.list")).toThrow();
	});

	test("always open", () => {
		for (const path of [
			"auth.login",
			"auth.confirm",
			"auth.passkeyOptions",
			"auth.loginPasskey",
			"auth.confirmPasskeyOptions",
			"auth.confirmPasskey",
			"totp.status",
			"health.get",
			"host.info",
			"features.list",
			"desktop.prefs.get",
			"desktop.prefs.set",
			"home.layout.get",
			"home.layout.set",
			"access.mine",
		])
			expect(appOfProcedure(path)).toBe("open");
	});

	test("the open entries are exact: a procedure added next to them is refused until it is mapped", () => {
		expect(() => appOfProcedure("host.reboot")).toThrow();
		expect(() => appOfProcedure("features.set")).toThrow();
		expect(() => appOfProcedure("access.mineAndMore")).toThrow();
	});

	test("enrolling, confirming and disabling 2FA follow Settings; only the status is open", () => {
		expect(appOfProcedure("totp.status")).toBe("open");
		for (const path of ["totp.begin", "totp.confirm", "totp.disable"])
			expect(appOfProcedure(path)).toBe("settings");
		expect(kindOfProcedure("totp.begin", "mutation")).toBe("change");
	});

	test("the question about who uses a folder is a read, though it travels as a mutation", () => {
		expect(kindOfProcedure("files.placeInfo", "mutation")).toBe("view");
		expect(kindOfProcedure("files.rename", "mutation")).toBe("change");
		// asking whether a machine's files can be opened is a look
		expect(kindOfProcedure("files.machine", "query")).toBe("view");
	});

	test("saying that something sent to this device arrived needs no more than seeing it", () => {
		expect(kindOfProcedure("drop.arrived", "mutation")).toBe("view");
		expect(kindOfProcedure("drop.sendTo", "mutation")).toBe("change");
	});

	test("the server's settings file is not for a view only network, though it is a query", () => {
		expect(appOfProcedure("settings.env.get")).toBe("settings");
		expect(kindOfProcedure("settings.env.get", "query")).toBe("full");
		// the rest of Settings' reads stay reads
		expect(kindOfProcedure("settings.checklist.get", "query")).toBe("view");
	});

	test("managing the sign-in from outside follows Settings", () => {
		expect(appOfProcedure("signInProvider.status")).toBe("settings");
		expect(kindOfProcedure("signInProvider.status", "query")).toBe("view");
		expect(kindOfProcedure("signInProvider.clientRemove", "mutation")).toBe(
			"change",
		);
	});

	test("managing guests follows Settings", () => {
		expect(appOfProcedure("guests.add")).toBe("settings");
		expect(kindOfProcedure("guests.list", "query")).toBe("view");
		expect(kindOfProcedure("guests.remove", "mutation")).toBe("change");
	});

	test("the passkeys' settings follow Settings, the sign-in and confirm calls of `auth` are open", () => {
		for (const path of [
			"passkeys.list",
			"passkeys.registerOptions",
			"passkeys.register",
			"passkeys.rename",
			"passkeys.remove",
			"passkeys.setAccount",
		])
			expect(appOfProcedure(path)).toBe("settings");
		expect(kindOfProcedure("passkeys.list", "query")).toBe("view");
		expect(kindOfProcedure("passkeys.remove", "mutation")).toBe("change");
	});

	test("spot checks per app", () => {
		const spots: Array<[string, string]> = [
			["files.list", "files"],
			["files.save", "files"],
			["files.machine", "files"],
			["stacks.list", "docker"],
			["stacks.deploy", "docker"],
			["stacks.env.reveal", "docker"],
			["docker.containers.action", "docker"],
			["imageProjects.build", "docker"],
			["machines.list", "machines"],
			["machines.snapshots.create", "machines"],
			["iso.list", "machines"],
			["stacks.publishing.updateInternal", "publishing"],
			["stacks.publishing.setLanAccess", "publishing"],
			["machines.hostnames.update", "publishing"],
			["machines.webAddress.set", "publishing"],
			["network.gateway.configure", "publishing"],
			["network.dns.setEnabled", "publishing"],
			["cloudflare.setToken", "publishing"],
			["desktop.services.setAuth", "publishing"],
			["desktop.apps.create", "publishing"],
			["desktop.apps.list", "serviceApps"],
			["desktop.services.open", "serviceApps"],
			["desktop.services.list", "serviceApps"],
			["settings.docker.set", "settings"],
			["apiTokens.create", "settings"],
			["memory.invite", "memory"],
			["sshKeys.generate", "settings"],
			["updates.apt.upgrade", "settings"],
			["maintenance.get", "settings"],
			["backups.list", "settings"],
			["storage.mounts.add", "settings"],
			["statelock.status", "settings"],
			["access.policy", "settings"],
			["access.save", "settings"],
			["activity.live", "activity"],
			["disk.latest", "activity"],
			["jobs.list", "activity"],
			["netflows.status", "network"],
			["connectivity.status", "network"],
			["speedtest.latest", "network"],
			["speedtest.run", "network"],
			["lan.devices", "network"],
			["lan.wake", "network"],
			// Settings > Boxes
			["boxes.list", "settings"],
			["boxes.addStart", "settings"],
			["boxes.remove", "settings"],
			["ops.services.list", "settings"],
			["boxes.reboot", "settings"],
			["hwcheck.prepare", "settings"],
			["hwcheck.start", "settings"],
			["hwcheck.cancel", "settings"],
			["hwcheck.smartRead", "settings"],
			["lan.setPosition", "network"],
			["attention.list", "activity"],
			["network.status", "publishing"],
			["notes.tree", "notes"],
			["drop.history", "drop"],
			["media.list", "media"],
			["assistant.chats.list", "assistant"],
			["machines.console.ticket", "shells"],
			["machines.terminal.enroll", "shells"],
			["vscode.open", "shells"],
		];
		for (const [path, app] of spots) {
			// Only assert on paths that exist, so a rename shows up as a missing path below.
			if (paths.includes(path)) expect(appOfProcedure(path)).toBe(app);
			else expect(() => appOfProcedure(path)).not.toThrow();
		}
		const existing = spots.filter(([p]) => paths.includes(p)).length;
		expect(existing).toBeGreaterThan(30);
	});

	test("every lan procedure belongs to the network app, and its queries view while its mutations change", () => {
		const lan = paths.filter((p) => p.startsWith("lan."));
		expect(lan.sort()).toEqual(
			[
				"lan.add",
				"lan.device",
				"lan.devices",
				"lan.graph",
				"lan.presence",
				"lan.remove",
				"lan.resetLayout",
				"lan.setPosition",
				"lan.setSettings",
				"lan.settings",
				"lan.topology",
				"lan.update",
				"lan.wake",
				"lan.wakeState",
			].sort(),
		);
		for (const path of lan) {
			expect(appOfProcedure(path), path).toBe("network");
			const type = procedures[path]?._def.type as "query" | "mutation";
			expect(kindOfProcedure(path, type), path).toBe(
				type === "mutation" ? "change" : "view",
			);
		}
		// the publishing router keeps its own prefix
		expect(appOfProcedure("network.status")).toBe("publishing");
	});

	test("what the owner does to a drive (mount, unmount, eject, format, partition) is judged by the Settings row like the storage changes, not the Activity row; the drive list stays a Disk read", () => {
		const drive = [
			"disk.drive.mount",
			"disk.drive.unmount",
			"disk.drive.eject",
			"disk.drive.format",
			"disk.drive.partition",
		];
		expect(paths.filter((p) => p.startsWith("disk.drive.")).sort()).toEqual(
			[...drive].sort(),
		);
		for (const path of drive) {
			expect(appOfProcedure(path), path).toBe("settings");
			expect(kindOfProcedure(path, "mutation"), path).toBe("change");
		}
		// the same row the Storage mounts use
		expect(appOfProcedure("storage.mounts.add")).toBe(
			appOfProcedure("disk.drive.mount"),
		);
		// the erase of the old system disk after a move is a drive change too (its plan is a read of the same row)
		for (const path of ["disk.systemMove.erase", "disk.systemMove.plan"]) {
			expect(paths, path).toContain(path);
			expect(appOfProcedure(path), path).toBe("settings");
		}
		expect(kindOfProcedure("disk.systemMove.erase", "mutation")).toBe("change");
		// reading the list of drives is the Disk app's own view, as before
		expect(appOfProcedure("disk.drives")).toBe("activity");
		expect(kindOfProcedure("disk.drives", "query")).toBe("view");
		expect(appOfProcedure("disk.latest")).toBe("activity");
	});

	test("terminal calls map by target: host or a machine", () => {
		expect(appOfProcedure("terminal.sessions.create", { target: "host" })).toBe(
			"hostTerminal",
		);
		expect(appOfProcedure("terminal.sessions.create", { target: "vm-1" })).toBe(
			"shells",
		);
		// No readable target: the stricter, the host.
		expect(appOfProcedure("terminal.sessions.create", undefined)).toBe(
			"hostTerminal",
		);
		expect(appOfProcedure("terminal.sessions.create", { target: 5 })).toBe(
			"hostTerminal",
		);
		expect(
			appOfProcedure("terminal.sessions.clearEnded", { target: "vm-1" }),
		).toBe("shells");
		expect(appOfProcedure("terminal.sessions.clearEnded", {})).toBe(
			"hostTerminal",
		);
	});

	test("a shell on a box is the host terminal's: the login user of a box is sudo-capable, like the host's", () => {
		expect(
			appOfProcedure("terminal.sessions.create", { target: "box-0a1b2c3d" }),
		).toBe("hostTerminal");
		const terminals = {
			targetOf: (id: string) => (id === "b" ? "box-0a1b2c3d" : undefined),
		};
		for (const path of [
			"terminal.sessions.kill",
			"terminal.history",
			"terminal.sessions.rename",
		])
			expect(appOfProcedure(path, { id: "b" }, terminals)).toBe("hostTerminal");
		// a machine whose name only looks a little like a box id stays a machine's
		expect(
			appOfProcedure("terminal.sessions.create", { target: "box-1" }),
		).toBe("shells");
		expect(
			appOfProcedure("terminal.sessions.create", { target: "box-0a1b2c3d0" }),
		).toBe("shells");
	});

	test("saved ssh servers are the shells app: the lists view, everything else changes; a `srv-*` session too", () => {
		for (const name of ["list", "get", "publicKey"]) {
			expect(appOfProcedure(`sshServers.${name}`)).toBe("shells");
			expect(kindOfProcedure(`sshServers.${name}`, "query")).toBe("view");
		}
		for (const name of ["add", "installKey", "setPassword", "test"]) {
			expect(appOfProcedure(`sshServers.${name}`)).toBe("shells");
			expect(kindOfProcedure(`sshServers.${name}`, "mutation")).toBe("change");
		}
		expect(
			appOfProcedure("terminal.sessions.create", { target: "srv-0a1b2c3d" }),
		).toBe("shells");
		expect(
			appOfProcedure(
				"terminal.history",
				{ id: "s" },
				{ targetOf: () => "srv-0a1b2c3d" },
			),
		).toBe("shells");
	});

	test("a shell in a container is the shells app, like a machine's", () => {
		const WEB = "0123456789ab";
		expect(appOfProcedure("terminal.sessions.create", { target: WEB })).toBe(
			"shells",
		);
		const terminals = {
			targetOf: (id: string) => (id === "c" ? WEB : undefined),
		};
		for (const path of [
			"terminal.sessions.kill",
			"terminal.history",
			"terminal.clipboard.list",
		])
			expect(appOfProcedure(path, { id: "c" }, terminals)).toBe("shells");
		expect(
			appOfProcedure("terminal.sessions.clearEnded", { target: WEB }),
		).toBe("shells");
	});

	test("terminal calls on a session map by the session's target", () => {
		const terminals = {
			targetOf: (id: string) =>
				id === "a" ? "host" : id === "b" ? "vm-1" : undefined,
		};
		for (const path of [
			"terminal.sessions.kill",
			"terminal.sessions.rename",
			"terminal.sessions.remove",
			"terminal.sessions.detach",
			"terminal.sessions.push",
			"terminal.history",
			"terminal.clipboard.list",
			"terminal.clipboard.clear",
			"terminal.claude.probe",
			"terminal.claude.watch",
			"terminal.claude.lane",
			"terminal.claude.history",
			"terminal.claude.full",
			"terminal.claude.image",
			"terminal.claude.send",
			"terminal.claude.cancel",
			"terminal.claude.commands",
			"terminal.claude.peek",
			"terminal.claude.closeOverlay",
			"terminal.claude.approvals.arm",
			"terminal.claude.approvals.disarm",
			"terminal.claude.approvals.watch",
			"terminal.claude.approvals.answer",
		]) {
			expect(appOfProcedure(path, { id: "a" }, terminals)).toBe("hostTerminal");
			expect(appOfProcedure(path, { id: "b" }, terminals)).toBe("shells");
			// Unknown session or no resolver: the host's.
			expect(appOfProcedure(path, { id: "zzz" }, terminals)).toBe(
				"hostTerminal",
			);
			expect(appOfProcedure(path, { id: "b" })).toBe("hostTerminal");
			expect(appOfProcedure(path, "junk", terminals)).toBe("hostTerminal");
			// a `target` key added to the input decides nothing: the session's own target does
			expect(
				terminalTargetOf(path, { id: "a", target: "vm-1" }, terminals),
			).toBe("host");
			expect(
				terminalTargetOf(path, { id: "b", target: "host" }, terminals),
			).toBe("vm-1");
			expect(
				terminalTargetOf(path, { id: "zzz", target: "vm-1" }, terminals),
			).toBeUndefined();
			expect(appOfProcedure(path, { id: "a", target: "vm-1" }, terminals)).toBe(
				"hostTerminal",
			);
		}
		// only the calls that open or clear by target read it from the input
		for (const path of [
			"terminal.sessions.create",
			"terminal.sessions.clearEnded",
		])
			expect(
				terminalTargetOf(path, { id: "a", target: "vm-1" }, terminals),
			).toBe("vm-1");
		expect(
			terminalTargetOf("terminal.sessions.list", { target: "vm-1" }, terminals),
		).toBeUndefined();
	});

	test("the terminal lists and feeds need either terminal app", () => {
		for (const path of [
			"terminal.targets.list",
			"terminal.sessions.list",
			"terminal.sessions.watch",
			"terminal.sessions.gone",
			"terminal.events",
			"terminal.settings.get",
		])
			expect(appOfProcedure(path)).toEqual(["hostTerminal", "shells"]);
	});

	test("every terminal procedure is mapped", () => {
		const terminal = paths.filter((p) => p.startsWith("terminal."));
		expect(terminal.length).toBeGreaterThan(10);
		for (const path of terminal)
			expect(() => appOfProcedure(path, { id: "x" })).not.toThrow();
	});
});

describe("kindOfProcedure", () => {
	test("mutation changes; query and subscription view", () => {
		expect(kindOfProcedure("stacks.list", "query")).toBe("view");
		expect(kindOfProcedure("stacks.watch", "subscription")).toBe("view");
		expect(kindOfProcedure("stacks.deploy", "mutation")).toBe("change");
	});
	test("the plugin calls are judged by the terminal app of the target in their input, at level change", () => {
		const lookup = { targetOf: () => undefined };
		for (const path of [
			"terminal.claude.plugin.status",
			"terminal.claude.plugin.install",
			"terminal.claude.plugin.remove",
			"terminal.claude.plugin.reload",
		]) {
			expect(appOfProcedure(path, { target: "host" }, lookup)).toBe(
				"hostTerminal",
			);
			expect(appOfProcedure(path, { target: "dev-box" }, lookup)).toBe(
				"shells",
			);
			// no target, or one that is not a plain name: the host's, the stricter reading
			expect(appOfProcedure(path, {}, lookup)).toBe("hostTerminal");
			expect(appOfProcedure(path, "junk", lookup)).toBe("hostTerminal");
			expect(
				kindOfProcedure(path, path.endsWith("status") ? "query" : "mutation"),
			).toBe(path.endsWith("status") ? "full" : "change");
		}
	});
	test("the approvals calls are judged by the terminal app of the session's target, at level change", () => {
		const lookup = {
			targetOf: (id: string) => (id === "hostsessio" ? "host" : "vm-1"),
		};
		for (const path of [
			"terminal.claude.approvals.arm",
			"terminal.claude.approvals.disarm",
			"terminal.claude.approvals.watch",
			"terminal.claude.approvals.answer",
		]) {
			expect(appOfProcedure(path, { id: "hostsessio" }, lookup)).toBe(
				"hostTerminal",
			);
			expect(appOfProcedure(path, { id: "vmsession1" }, lookup)).toBe("shells");
			expect(
				kindOfProcedure(
					path,
					path.endsWith("watch") ? "subscription" : "mutation",
				),
			).toBe(path.endsWith("watch") ? "full" : "change");
		}
	});
	test("the tmux route's screen calls are judged by the terminal app of the session's target, at level change", () => {
		const lookup = {
			targetOf: (id: string) => (id === "hostsessio" ? "host" : "vm-1"),
		};
		for (const path of [
			"terminal.claude.peek",
			"terminal.claude.closeOverlay",
		]) {
			expect(appOfProcedure(path, { id: "hostsessio" }, lookup)).toBe(
				"hostTerminal",
			);
			expect(appOfProcedure(path, { id: "vmsession1" }, lookup)).toBe("shells");
			// reading a shell's screen takes full access, like terminal.history
			expect(
				kindOfProcedure(path, path.endsWith("peek") ? "query" : "mutation"),
			).toBe(path.endsWith("peek") ? "full" : "change");
		}
	});
	test("typing into a session from the chat is judged exactly as the terminal's own writes: same app, same level, whatever the target", () => {
		const lookup = {
			targetOf: (id: string) =>
				id === "hostsessio" ? "host" : id === "vmsession1" ? "vm-1" : undefined,
		};
		// the terminal's own writes (the socket, a paste, a kill) are the `terminal` app of the target at level change
		const writes = [
			"terminal.claude.send",
			"terminal.claude.cancel",
			"terminal.claude.closeOverlay",
			"terminal.claude.approvals.arm",
			"terminal.claude.approvals.disarm",
			"terminal.claude.approvals.answer",
		];
		for (const id of ["hostsessio", "vmsession1", "nosuchsess"]) {
			const terminalApp = appOfProcedure(
				"terminal.sessions.kill",
				{ id },
				lookup,
			);
			for (const path of writes) {
				expect(appOfProcedure(path, { id }, lookup), `${path} ${id}`).toEqual(
					terminalApp,
				);
				expect(kindOfProcedure(path, "mutation")).toBe("change");
			}
		}
		// there is no unlock procedure of its own to map
		for (const gone of ["arm", "disarm", "armed"])
			expect(() => appOfProcedure(`terminal.claude.${gone}`)).toThrow();
	});
	test("what reads a shell's output or runs VS Code takes full access", () => {
		expect(kindOfProcedure("terminal.history", "query")).toBe("full");
		expect(kindOfProcedure("terminal.clipboard.list", "query")).toBe("full");
		for (const path of [
			"terminal.claude.probe",
			"terminal.claude.history",
			"terminal.claude.commands",
		])
			expect(kindOfProcedure(path, "query")).toBe("full");
		for (const path of ["terminal.claude.send", "terminal.claude.cancel"])
			expect(kindOfProcedure(path, "mutation")).toBe("change");
		expect(appOfProcedure("claudeBridge.commands.set")).toBe("settings");
		expect(appOfProcedure("claudeBridge.commands.get")).toBe("settings");
		expect(kindOfProcedure("terminal.claude.watch", "subscription")).toBe(
			"full",
		);
		expect(kindOfProcedure("terminal.claude.lane", "subscription")).toBe(
			"full",
		);
		expect(kindOfProcedure("vscode.status", "query")).toBe("full");
		expect(kindOfProcedure("terminal.sessions.list", "query")).toBe("view");
	});
	test("every procedure that is a shell read is a query that exists", () => {
		for (const p of [
			"terminal.history",
			"terminal.clipboard.list",
			"terminal.claude.probe",
			"terminal.claude.history",
			"terminal.claude.plugin.status",
			"terminal.claude.commands",
			"claudeBridge.commands.get",
		])
			expect(procedures[p]?._def.type).toBe("query");
		expect(procedures["terminal.claude.watch"]?._def.type).toBe("subscription");
		expect(procedures["terminal.claude.lane"]?._def.type).toBe("subscription");
	});
});

describe("appOfRoute", () => {
	test("spot checks", () => {
		const spots: Array<[string, string, string]> = [
			["GET", "/healthz", "open"],
			["GET", "/trpc/stacks.list?input=%7B%7D", "open"],
			["POST", "/trpc/stacks.deploy", "open"],
			["POST", "/mcp", "open"],
			["GET", "/api/files/download?path=/etc", "files"],
			["GET", "/api/files/preview?path=/x.png", "files"],
			["PUT", "/api/files/upload", "files"],
			["GET", "/api/files/archive", "files"],
			["GET", `/api/backups/download/${"a".repeat(64)}`, "settings"],
			["GET", "/api/notes/files/abc", "notes"],
			["POST", "/api/notes/n1/files", "notes"],
			["GET", "/ws/notes/n1", "notes"],
			["GET", "/api/machines/vm-1/screenshot.png", "shells"],
			["GET", "/ws/console/vm-1", "shells"],
			["GET", "/ws/terminal/s1", "hostTerminal"],
			["POST", "/api/terminal/s1/paste", "hostTerminal"],
			["POST", "/api/assistant/chats/c1/messages", "assistant"],
			["GET", "/api/assistant/shots/x.png", "assistant"],
			["POST", "/api/assistant/chats/c1/attachments", "assistant"],
			["GET", "/api/docker/volume-file?x=1", "docker"],
			["GET", "/api/docker/logs/f", "docker"],
			["GET", "/api/docker/stack-icon/abcdefghij12/own?v=abc", "docker"],
			["GET", "/api/desktop/icon/r1", "serviceApps"],
			["POST", "/api/drop/upload/begin", "drop"],
			["GET", "/api/drop/item/i1/zip", "drop"],
			["GET", "/download/export/disk.qcow2", "machines"],
			["PUT", "/upload/iso/u1", "machines"],
			["PUT", "/upload/neo-update/u1", "settings"],
			["POST", "/desktop/wallpaper", "open"],
			["GET", "/desktop/wallpaper/abc", "open"],
			// Another credential: the Drop inbox token and webhooks.
			["POST", "/api/drop/inbox", "outside"],
			["POST", "/api/drop/inbox/x", "outside"],
			// Memory's computers: a token per computer
			["POST", "/api/memory/device/connect", "outside"],
			["POST", "/api/memory/device/rows", "outside"],
			["PUT", "/api/memory/import", "memory"],
			["POST", "/hooks/git/abc", "outside"],
			// the setup of a new box: the adoption id and a proof are its own credential
			["GET", "/api/boxes/setup/box-0a1b2c3d/script", "outside"],
			["GET", "/api/boxes/setup/box-0a1b2c3d/release", "outside"],
			["POST", "/api/boxes/setup/box-0a1b2c3d/check", "outside"],
			["POST", "/api/boxes/setup/box-0a1b2c3d/ready", "outside"],
			// The web app itself.
			["GET", "/", "open"],
			["GET", "/assets/index-abc.js", "open"],
			["GET", "/files", "open"],
			["GET", "/desktop", "open"],
		];
		for (const [method, url, app] of spots)
			expect(appOfRoute(method, url), `${method} ${url}`).toBe(app);
	});

	test("an unlisted path in the API namespaces throws (fail closed)", () => {
		for (const url of [
			"/api/brand-new",
			"/ws/other/1",
			"/download/other/x",
			"/upload/other/x",
			"/api",
			"/api/files-evil",
		])
			expect(() => appOfRoute("GET", url), url).toThrow();
	});

	test("a lookalike is not a match; anything below a mapped prefix has its app", () => {
		expect(() => appOfRoute("GET", "/api/filesx/download")).toThrow();
		expect(() => appOfRoute("GET", "/ws/terminalx/a")).toThrow();
		expect(appOfRoute("GET", "/ws/terminal/a/b")).toBe("hostTerminal");
		expect(appOfRoute("PUT", "/upload/neo-update/../etc")).toBe("settings");
		expect(appOfRoute("GET", "/ws/notes/a/b")).toBe("notes");
	});
});

describe("kindOfRoute", () => {
	test("reads view, the rest change", () => {
		expect(kindOfRoute("GET")).toBe("view");
		expect(kindOfRoute("HEAD")).toBe("view");
		expect(kindOfRoute("POST")).toBe("change");
		expect(kindOfRoute("PUT")).toBe("change");
		expect(kindOfRoute("DELETE")).toBe("change");
	});
	test("the shell sockets and the console screenshot are changes; the notes upgrade is a view", () => {
		// a registered route that hands a whole copy to take away
		expect(kindOfRoute("GET", "/download/export/:file")).toBe("full");
		expect(kindOfRoute("GET", "/ws/console/:name")).toBe("change");
		expect(kindOfRoute("GET", "/ws/terminal/s1")).toBe("change");
		expect(kindOfRoute("GET", "/ws/console/vm")).toBe("change");
		expect(kindOfRoute("GET", "/api/machines/vm/screenshot.png")).toBe(
			"change",
		);
		expect(kindOfRoute("GET", "/ws/notes/n1")).toBe("view");
		expect(kindOfRoute("GET", "/api/files/download")).toBe("view");
		expect(kindOfRoute("GET", "/api/files/preview")).toBe("view");
	});
});

describe("isTerminalSessionRoute", () => {
	test("is true for the routes that name a terminal session, as registered", () => {
		expect(isTerminalSessionRoute("/ws/terminal/:sessionId")).toBe(true);
		expect(isTerminalSessionRoute("/api/terminal/:sessionId/paste")).toBe(true);
		expect(isTerminalSessionRoute("/ws/console/:name")).toBe(false);
		expect(isTerminalSessionRoute("/api/files/upload")).toBe(false);
	});
});

describe("every route of the real app is mapped", () => {
	const cleanup: Array<() => Promise<void> | void> = [];
	afterEach(async () => {
		for (const fn of cleanup.splice(0).reverse()) await fn();
	});

	test("with every feature on, and the web app served", async () => {
		const seen: Array<{ method: string; url: string }> = [];
		const onInit = (message: unknown) => {
			const { fastify } = message as { fastify: FastifyInstance };
			fastify.addHook("onRoute", (route) => {
				for (const method of [route.method].flat())
					seen.push({ method, url: route.url });
			});
		};
		subscribe("fastify.initialization", onInit);
		const webDist = mkdtempSync(join(tmpdir(), "neo-access-web-"));
		writeFileSync(join(webDist, "index.html"), "<html></html>");
		const db = openDb(":memory:");
		runMigrations(db);
		const app = await createApp({
			db,
			auth: createAuth(db, { now: () => 1_800_000_000_000 }),
			host: createHost({ NEO_HOST: "mock" }),
			clock: () => 1_800_000_000_000,
			config: {
				origins: ["https://neo.test"],
				features: [...FeatureId.options],
				version: "1",
				cookieSecure: "false",
				webDist,
			},
		});
		cleanup.push(async () => {
			unsubscribe("fastify.initialization", onInit);
			await app.close();
			db.$client.close();
		});
		await app.ready();
		unsubscribe("fastify.initialization", onInit);

		expect(seen.length).toBeGreaterThan(30);
		const failures: string[] = [];
		for (const { method, url } of seen) {
			try {
				const app = appOfRoute(method, url);
				if (app === undefined) failures.push(`${method} ${url}`);
			} catch {
				failures.push(`${method} ${url}`);
			}
		}
		expect(failures).toEqual([]);
		// The routes we know are there were seen.
		const urls = seen.map((r) => r.url);
		for (const url of [
			"/api/files/upload",
			"/ws/terminal/:sessionId",
			"/ws/console/:name",
			"/ws/notes/:id",
			"/api/machines/:name/screenshot.png",
		])
			expect(urls).toContain(url);
	}, 60_000);
});
