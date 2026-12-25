import type { RunScriptOptions } from "@neo/host";
import { hostKeyChangedText, SshServerVsCode } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import {
	hostKey,
	PASSWORD,
	servers,
	WHO,
} from "../ssh-servers/test-support.js";
import {
	CHECK_SERVER_SCRIPT,
	NO_KEEPER_MESSAGE,
	REMOVE_SCRIPT,
} from "./scripts.js";
import { VsCodeServers } from "./servers.js";

// The "VS Code" switch of saved servers with the real saved-server service and store, a fake driver (no ssh) and a fake VS Code
// service; the scripts themselves are run for real in scripts.test.ts.

const open: Array<() => void> = [];
afterEach(() => {
	for (const close of open.splice(0)) close();
});

const LINUX = [
	"OS Linux",
	"ARCH x86_64",
	"FETCH curl",
	"HASH yes",
	"TAR yes",
	"TMUX yes",
	"SYSTEMD no",
];

function setup() {
	const t = servers();
	open.push(t.close);
	const scripts: RunScriptOptions[] = [];
	const answers = {
		check: () => [...LINUX, "OK detected"],
		remove: () => ["OK removed"],
	};
	let unreachable = false;
	const instances = new Set<string>();
	const did: string[] = [];
	const resets: string[] = [];
	const resetOptions: unknown[] = [];
	const sessions: { target: string; answering?: { state: string } }[] = [];
	/** The server's shared connection as somebody else holds it: down, a script is refused until a sign-in. */
	const line = {
		down: false,
		refuse: null as string | null,
		held: 0,
		connects: 0,
	};
	const vs = new VsCodeServers({
		db: t.db,
		clock: () => t.clock.now,
		switches: t.switches,
		store: t.store,
		driver: () => ({
			holdServer: () => {
				line.held += 1;
				return {
					connect: async () => {
						line.connects += 1;
						if (line.refuse) throw new Error(line.refuse);
						line.down = false;
					},
					release: () => {
						line.held -= 1;
					},
				};
			},
			resetServer: (id, options) => {
				resetOptions.push(options);
				// what had been run there by then
				resets.push(`${id} after ${scripts.length}`);
			},
			runScript: async (options) => {
				scripts.push(options);
				if (unreachable || line.down)
					throw new Error("web-02 does not answer");
				const lines =
					options.script === CHECK_SERVER_SCRIPT
						? answers.check()
						: options.script === REMOVE_SCRIPT
							? answers.remove()
							: ["ERR ARGS unexpected"];
				return { code: 0, stdout: `${lines.join("\n")}\n`, stderr: "banner" };
			},
		}),
		keys: () => t.service,
		vscode: () => ({
			has: (id) => instances.has(id),
			stop: async (target) => {
				did.push(`stop ${target}`);
				instances.delete(target);
				return {
					state: "stopped",
					message: null,
					routeId: null,
					label: null,
					since: null,
				};
			},
			drop: async (id) => {
				did.push(`drop ${id}`);
				instances.delete(id);
			},
		}),
		sessions: () => sessions,
	});
	t.hooks.beforeRemove = (row, who) => vs.removing(row, who);
	const keyCalls = () =>
		t.driver.calls
			.filter((c) => c.op === "keyForwarding")
			.map((c) => c.forwarding);
	const actions = () =>
		t
			.rows()
			.filter((r) => r.action.startsWith("vscode."))
			.map((r) => [r.action, (r.detail as { outcome?: string }).outcome]);
	return {
		...t,
		vs,
		scripts,
		answers,
		instances,
		did,
		resets,
		resetOptions,
		sessions,
		line,
		keyCalls,
		actions,
		setUnreachable: (value: boolean) => {
			unreachable = value;
		},
	};
}

const lineOf = (t: ReturnType<typeof setup>, id: string) => {
	const view = t.service.get(id);
	if (view.signIn.kind !== "key") throw new Error("key");
	return view.signIn.publicLine;
};

async function withKey(t: ReturnType<typeof setup>) {
	return t.service.add(t.addInput(), WHO);
}

describe("off by default", () => {
	test("nothing is asked of the server, and the reason says where to switch it on", async () => {
		const t = setup();
		const { id } = await withKey(t);
		const view = t.vs.view(id);
		expect(SshServerVsCode.parse(view)).toEqual({
			on: false,
			left: false,
			note: null,
		});
		expect(t.vs.machine(id)).toMatchObject({
			ownerId: id,
			target: id,
			label: "web-02",
			user: "user",
			vm: false,
			unusable:
				"VS Code is off for web-02. Switch it on under Servers › web-02 › VS Code.",
			ssh: { host: "192.168.1.50", port: 22 },
			server: { signIn: "neod-key", off: true, away: false },
		});
		expect(t.vs.machine("srv-00000000")).toBeUndefined();
		expect(lineOf(t, id)).toMatch(/^restrict,pty ssh-ed25519 /);
		expect(t.scripts).toEqual([]);
		expect(t.keyCalls()).toEqual([]);
	});
});

describe("switching on", () => {
	test("looks at the server, lets neod's own key line forward, and audits it", async () => {
		const t = setup();
		const { id } = await withKey(t);
		await expect(t.vs.enable(id, WHO)).resolves.toEqual({
			on: true,
			left: false,
			note: null,
		});
		expect(t.scripts).toHaveLength(1);
		expect(t.scripts[0]).toMatchObject({ target: id, savedServer: true });
		expect(t.keyCalls()).toEqual([true]);
		expect(lineOf(t, id)).toMatch(
			/^restrict,pty,port-forwarding ssh-ed25519 \S+ neod-/,
		);
		expect(t.vs.machine(id)).toMatchObject({
			unusable: null,
			server: { off: false },
		});
		expect(t.actions()).toEqual([["vscode.server.enable", "on"]]);
	});

	test.each([
		["a saved password", "password" as const],
		["a key of the owner's", "vault" as const],
	])("with %s nothing is changed on the server", async (_, kind) => {
		const t = setup();
		const { id } =
			kind === "password"
				? await t.withPassword()
				: await t.service.add(
						t.addInput({
							signIn: { kind: "key", key: { source: "vault", id: "work" } },
						}),
						WHO,
					);
		await t.vs.enable(id, WHO);
		expect(t.keyCalls()).toEqual([]);
		expect(t.vs.machine(id)?.server?.signIn).toBe(
			kind === "password" ? "password" : "own-key",
		);
		expect(t.vs.view(id).on).toBe(true);
	});

	test.each([
		[
			"no tmux and no lingering systemd",
			LINUX.map((l) => (l === "TMUX yes" ? "TMUX no" : l)),
			`Not switched on. ${NO_KEEPER_MESSAGE}.`,
		],
		[
			"no curl or wget",
			LINUX.map((l) => (l.startsWith("FETCH") ? "FETCH none" : l)),
			"Not switched on. VS Code server needs curl or wget on the machine to download it; install one of them and try again.",
		],
		[
			"not Linux (its own word for itself is left out)",
			["OS <img src=x>", "ARCH x86_64", ...LINUX.slice(2)],
			"Not switched on. VS Code server runs on Linux on x86_64 or arm64 only.",
		],
		[
			"a refusal of the script (its words are left out)",
			["ERR NOHOME visit evil.example.com"],
			"the home directory of the user cannot be used",
		],
		["no answer", ["Welcome to web-02"], "web-02 gave no answer"],
	])("refused: %s", async (_, lines, message) => {
		const t = setup();
		const { id } = await withKey(t);
		t.answers.check = () => [...lines, ...(lines.length > 2 ? ["OK d"] : [])];
		await expect(t.vs.enable(id, WHO)).rejects.toMatchObject({ message });
		expect(t.vs.view(id).on).toBe(false);
		expect(t.keyCalls()).toEqual([]);
	});

	// the connection may have been lost after the server had written the line
	test("a key line that may or may not have been changed leaves it off, and is remembered", async () => {
		const t = setup();
		const { id } = await withKey(t);
		t.driver.hosts["192.168.1.50"] = {
			password: PASSWORD,
			forwarding: "fails",
		};
		await expect(t.vs.enable(id, WHO)).rejects.toThrow();
		expect(t.vs.view(id)).toEqual({
			on: false,
			left: true,
			note: "neod could not finish switching VS Code on. neod's line in authorized_keys on web-02 may already allow port forwarding.",
		});
		expect(t.actions()).toEqual([["vscode.server.enable", "failed"]]);
		// a removal that leaves neod's key there still narrows the line
		t.driver.hosts["192.168.1.50"] = { password: PASSWORD };
		t.driver.calls.length = 0;
		await expect(
			t.service.remove({ id, removeKeyFromServer: false }, WHO),
		).resolves.toMatchObject({ message: null });
		expect(t.keyCalls()).toEqual([false]);
	});

	test("a failure while it is on already leaves it on", async () => {
		const t = setup();
		const { id } = await withKey(t);
		await t.vs.enable(id, WHO);
		t.driver.hosts["192.168.1.50"] = {
			password: PASSWORD,
			forwarding: "fails",
		};
		await expect(t.vs.enable(id, WHO)).rejects.toThrow();
		expect(t.vs.view(id)).toEqual({ on: true, left: false, note: null });
	});

	test.each(["absent", "link", "edited"] as const)(
		"a key line neod did not change (%s) is on, and said",
		async (outcome) => {
			const t = setup();
			const { id } = await withKey(t);
			t.driver.hosts["192.168.1.50"] = {
				password: PASSWORD,
				forwarding: outcome,
			};
			const view = await t.vs.enable(id, WHO);
			expect(view.on).toBe(true);
			expect(view.note).toContain("web-02");
		},
	);

	test.each([
		[
			"a refused password",
			{ passwordRefusedAt: 1, passwordRefusedReason: "password" as const },
		],
		[
			"a changed host key",
			{ lastOk: false, lastText: hostKeyChangedText("web-02"), lastAt: 1 },
		],
	])("nothing is started with %s", async (name, patch) => {
		const t = setup();
		const { id } =
			name === "a refused password" ? await t.withPassword() : await withKey(t);
		t.store.update(id, patch);
		t.driver.calls.length = 0;
		await expect(t.vs.enable(id, WHO)).rejects.toThrow(
			"neod asks nothing of web-02 until its sign-in is settled",
		);
		expect(t.scripts).toEqual([]);
		expect(t.driver.calls).toEqual([]);
		expect(t.vs.machine(id)?.unusable).toContain("VS Code is off");
	});

	test("a silent server is not switched usable: the reason says it does not answer", async () => {
		const t = setup();
		const { id } = await withKey(t);
		await t.vs.enable(id, WHO);
		t.sessions.push({ target: id, answering: { state: "silent" } });
		expect(t.vs.machine(id)).toMatchObject({
			unusable: "web-02 does not answer at the moment.",
			// the owner's press may still try it
			server: { away: true, off: false, pressable: true },
		});
	});
});

describe("switching off", () => {
	test("stops VS Code, removes what neod installed and takes forwarding off the key line", async () => {
		const t = setup();
		const { id } = await withKey(t);
		await t.vs.enable(id, WHO);
		t.instances.add(id);
		t.scripts.length = 0;
		await expect(t.vs.disable(id, WHO)).resolves.toEqual({
			on: false,
			left: false,
			note: null,
		});
		expect(t.did).toEqual([`stop ${id}`]);
		expect(t.scripts.map((s) => [s.script, s.savedServer])).toEqual([
			[REMOVE_SCRIPT, true],
		]);
		expect(t.keyCalls()).toEqual([true, false]);
		expect(lineOf(t, id)).toMatch(/^restrict,pty ssh-ed25519 /);
		expect(t.switches.get(id)).toBeUndefined();
		expect(t.actions().at(-1)).toEqual(["vscode.server.disable", "removed"]);
		// again: nothing to do, nothing asked
		await t.vs.disable(id, WHO);
		expect(t.scripts).toHaveLength(1);
	});

	test("while the server is away: off at once, nothing asked, and removable later", async () => {
		const t = setup();
		const { id } = await withKey(t);
		await t.vs.enable(id, WHO);
		t.instances.add(id);
		t.scripts.length = 0;
		t.sessions.push({ target: id, answering: { state: "silent" } });
		const view = await t.vs.disable(id, WHO);
		expect(view).toMatchObject({ on: false, left: true });
		expect(view.note).toContain("~/.local/share/neo/code-server");
		expect(view.note).toContain("may still allow port forwarding");
		expect(t.did).toEqual([`drop ${id}`]);
		expect(t.scripts).toEqual([]);
		expect(t.keyCalls()).toEqual([true]);
		// no forward and no forwarding line from now on
		expect(t.vs.machine(id)?.server?.off).toBe(true);
		expect(lineOf(t, id)).toMatch(/^restrict,pty ssh-ed25519 /);
		t.sessions.length = 0;
		await expect(t.vs.disable(id, WHO)).resolves.toMatchObject({
			left: false,
		});
		expect(t.keyCalls()).toEqual([true, false]);
		expect(t.switches.get(id)).toBeUndefined();
	});

	test("a removal that fails keeps the section saying so", async () => {
		const t = setup();
		const { id } = await withKey(t);
		await t.vs.enable(id, WHO);
		t.setUnreachable(true);
		await expect(t.vs.disable(id, WHO)).resolves.toMatchObject({ left: true });
		expect(t.actions().at(-1)).toEqual(["vscode.server.disable", "failed"]);
	});

	test("what was there before the switch stays; the key line is still narrowed", async () => {
		const t = setup();
		const { id } = await withKey(t);
		t.answers.check = () => [...LINUX, "PRESENT yes", "OK detected"];
		await t.vs.enable(id, WHO);
		t.scripts.length = 0;
		const view = await t.vs.disable(id, WHO);
		expect(t.scripts).toEqual([]);
		expect(t.keyCalls()).toEqual([true, false]);
		expect(view).toMatchObject({ on: false, left: false });
		expect(view.note).toContain("so it stays there");
		// and on again it is still not neod's to remove
		await t.vs.enable(id, WHO);
		await t.vs.disable(id, WHO);
		expect(t.scripts.map((s) => s.script)).toEqual([CHECK_SERVER_SCRIPT]);
	});

	test("switching on again after neod's own leftovers does not take them for somebody else's", async () => {
		const t = setup();
		const { id } = await withKey(t);
		await t.vs.enable(id, WHO);
		t.setUnreachable(true);
		await t.vs.disable(id, WHO);
		t.setUnreachable(false);
		t.answers.check = () => [...LINUX, "PRESENT yes", "OK detected"];
		await t.vs.enable(id, WHO);
		expect(t.switches.get(id)).toEqual({ on: true });
	});
});

describe("key installs and changes of the sign-in keep the options of the switch", () => {
	test("installing the key and changing from a password to a key write the forwarding line while on", async () => {
		const t = setup();
		const { id } = await withKey(t);
		await t.service.installKey({ id, password: PASSWORD }, WHO);
		await t.vs.enable(id, WHO);
		await t.service.installKey({ id, password: PASSWORD }, WHO);
		await t.vs.disable(id, WHO);
		await t.service.installKey({ id, password: PASSWORD }, WHO);
		expect(
			t.driver.calls
				.filter((c) => c.op === "installKey")
				.map((c) => c.forwarding),
		).toEqual([false, true, false]);

		const other = await t.withPassword({
			name: "db-01",
			address: "192.168.1.51",
			trustedFingerprint: hostKey("b").fingerprint,
		});
		await t.vs.enable(other.id, WHO);
		await t.service.useKeyInstead(other.id, WHO);
		expect(
			t.driver.calls.filter((c) => c.op === "installKey").at(-1),
		).toMatchObject({ address: "192.168.1.51", forwarding: true });
	});
});

describe("the shared connection", () => {
	// sshd reads a key line's options at sign-in, so one that stays open would keep the old ones
	test("is ended when neod's key line changed, both ways", async () => {
		const t = setup();
		const { id } = await withKey(t);
		await t.vs.enable(id, WHO);
		expect(t.resets).toEqual([`${id} after 1`]);
		await t.vs.disable(id, WHO);
		// only after what has to run there (the removal) has run
		expect(t.resets).toEqual([`${id} after 1`, `${id} after 2`]);
		// a right taken away cuts nobody off: a connection that Claude Code holds stays
		expect(t.resetOptions).toEqual([undefined, { unlessHeld: true }]);
	});

	// the server's "ok" also says that nothing had to change: nothing is ended then, and no open card is closed
	test("stays when the line allowed the forward already", async () => {
		const t = setup();
		const { id } = await withKey(t);
		t.answers.check = () => [...LINUX, "OK detected", "FORWARDS yes"];
		await t.vs.enable(id, WHO);
		expect(t.scripts[0]?.args).toEqual([`neod-${id}`]);
		expect(t.resets).toEqual([]);
		expect(t.vs.view(id).on).toBe(true);
		expect(
			t.rows().find((r) => r.action === "vscode.server.enable")?.detail,
		).toMatchObject({ keyLine: "unchanged" });
	});

	test("is ended after a switch-on that broke off, although the line allows the forward by now", async () => {
		const t = setup();
		const { id } = await withKey(t);
		t.driver.hosts["192.168.1.50"] = {
			password: PASSWORD,
			forwarding: "fails",
		};
		await expect(t.vs.enable(id, WHO)).rejects.toThrow();
		t.driver.hosts["192.168.1.50"] = { password: PASSWORD };
		t.answers.check = () => [...LINUX, "OK detected", "FORWARDS yes"];
		await t.vs.enable(id, WHO);
		expect(t.resets).toHaveLength(1);
		// and only once
		await t.vs.enable(id, WHO);
		expect(t.resets).toHaveLength(1);
	});

	test("stays when no key line was changed", async () => {
		const t = setup();
		const { id } = await t.service.add(
			t.addInput({ signIn: { kind: "password", password: PASSWORD } }),
			WHO,
		);
		await t.vs.enable(id, WHO);
		await t.vs.disable(id, WHO);
		expect(t.resets).toEqual([]);
	});
});

// Claude Code holds the server and waits out a pause: a script is refused until somebody signs in
describe("while another holder's connection is down", () => {
	test("switching on and off sign in first, and let go again", async () => {
		const t = setup();
		const { id } = await withKey(t);
		t.line.down = true;
		await expect(t.vs.enable(id, WHO)).resolves.toMatchObject({ on: true });
		t.line.down = true;
		await expect(t.vs.disable(id, WHO)).resolves.toMatchObject({
			on: false,
			left: false,
		});
		expect(t.scripts.map((s) => s.script)).toEqual([
			CHECK_SERVER_SCRIPT,
			REMOVE_SCRIPT,
		]);
		expect(t.line.held).toBe(0);
		expect(t.line.connects).toBe(2);
	});

	test("a sign-in that fails is what the owner is told, and nothing is run", async () => {
		const t = setup();
		const { id } = await withKey(t);
		t.line.refuse = "web-02 did not answer in time";
		await expect(t.vs.enable(id, WHO)).rejects.toThrow(
			"web-02 did not answer in time",
		);
		expect(t.scripts).toEqual([]);
		expect(t.line.held).toBe(0);
	});
});

// Minor 4: the same account may be somebody else's too
describe("folders somebody else may use", () => {
	test("stay when the server says so, and the section says it", async () => {
		const t = setup();
		const { id } = await withKey(t);
		await t.vs.enable(id, WHO);
		t.answers.remove = () => ["OK kept"];
		t.scripts.length = 0;
		const view = await t.vs.disable(id, WHO);
		expect(t.scripts[0]?.args).toEqual([id]);
		expect(view).toMatchObject({ on: false, left: false });
		expect(view.note).toContain("so it stays there");
		expect(view.note).toContain("another saved server");
		expect(t.switches.get(id)).toEqual({ on: false, shared: true });
		// the key line is this entry's own, and is narrowed all the same
		expect(t.keyCalls()).toEqual([true, false]);
		expect(t.actions().at(-1)).toEqual(["vscode.server.disable", "kept"]);
	});

	test("are told when the server is removed from neod", async () => {
		const t = setup();
		const { id } = await withKey(t);
		await t.vs.enable(id, WHO);
		t.answers.remove = () => ["OK kept"];
		const result = await t.service.remove(
			{ id, removeKeyFromServer: false },
			WHO,
		);
		expect(result.message).toContain("so it stays there");
	});
});

describe("removing the server", () => {
	test("takes VS Code off first, then neod's key", async () => {
		const t = setup();
		const { id } = await withKey(t);
		await t.vs.enable(id, WHO);
		t.scripts.length = 0;
		t.driver.calls.length = 0;
		await expect(
			t.service.remove({ id, removeKeyFromServer: true }, WHO),
		).resolves.toEqual({ keyRemoved: true, message: null });
		expect(t.scripts.map((s) => s.script)).toEqual([REMOVE_SCRIPT]);
		expect(t.driver.calls.map((c) => c.op)).toEqual([
			"keyForwarding",
			"removeKey",
		]);
		expect(t.switches.get(id)).toBeUndefined();
	});

	test("an away one is removed all the same, and what may still be there is said", async () => {
		const t = setup();
		const { id } = await withKey(t);
		await t.vs.enable(id, WHO);
		t.setUnreachable(true);
		const result = await t.service.remove(
			{ id, removeKeyFromServer: false },
			WHO,
		);
		expect(result.message).toContain("VS Code server may still be on web-02");
		expect(t.store.get(id)).toBeUndefined();
		expect(t.switches.get(id)).toBeUndefined();
	});

	test("one that never had it on is asked nothing", async () => {
		const t = setup();
		const { id } = await withKey(t);
		await t.service.remove({ id, removeKeyFromServer: false }, WHO);
		expect(t.scripts).toEqual([]);
		expect(t.driver.calls.map((c) => c.op)).not.toContain("keyForwarding");
	});
});
