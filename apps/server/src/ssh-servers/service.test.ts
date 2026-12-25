import {
	hostKeyChangedText,
	PasswordRefusal,
	SshServerView,
} from "@neo/shared";
import { afterEach, describe, expect, test, vi } from "vitest";
import { generateKey } from "../vault/keys.js";
import {
	everything,
	formsOf,
	hostKey,
	JUMP_PASSWORD,
	PASSWORD,
	servers,
	WHO,
} from "./test-support.js";

const open: Array<() => void> = [];
afterEach(() => {
	for (const close of open.splice(0)) close();
});
const setup = () => {
	const t = servers();
	open.push(t.close);
	return t;
};

const WRONG = "Wrong user or password.";
const sent = (t: ReturnType<typeof setup>) =>
	t.driver.calls.flatMap((c) => c.sent.map((s) => s.password));

describe("add", () => {
	test("asks the server again and stores the key whose fingerprint was confirmed", async () => {
		const t = setup();
		const view = await t.service.add(t.addInput(), WHO);
		expect(SshServerView.parse(view)).toEqual(view);
		expect(view).toMatchObject({
			name: "web-02",
			address: "192.168.1.50",
			port: 22,
			user: "user",
			jumpId: null,
			colour: "blue",
			group: null,
			keep: "auto",
			hostKey: {
				type: "ssh-ed25519",
				fingerprint: hostKey("a").fingerprint,
				trustedAt: t.clock.now,
			},
			signIn: { kind: "key", source: "own", installedAt: null },
			refused: null,
			sessions: 0,
			usedAsJumpBy: [],
		});
		if (view.signIn.kind !== "key") throw new Error("key");
		expect(view.signIn.publicLine).toMatch(
			new RegExp(`^restrict,pty ssh-ed25519 \\S+ neod-${view.id}$`),
		);
		expect(t.store.require(view.id).hostKey).toBe(hostKey("a").key);
		expect(t.driver.calls.map((c) => c.op)).toEqual(["probe"]);
		expect(t.auditLines()).toEqual([
			"ssh-server.add web-02 user@192.168.1.50:22",
		]);
		expect(t.service.list()).toEqual([view]);
		expect(t.service.get(view.id)).toEqual(view);
		expect(t.service.publicKey(view.id).publicLine).toBe(
			view.signIn.publicLine,
		);
	});

	test("another host key than the one confirmed saves nothing", async () => {
		const t = setup();
		const input = t.addInput();
		t.driver.hosts["192.168.1.50"] = { letter: "z", password: PASSWORD };
		await expect(t.service.add(input, WHO)).rejects.toThrow(
			"web-02 now answers with another host key; check again.",
		);
		await expect(
			t.service.add(
				{ ...input, signIn: { kind: "password", password: PASSWORD } },
				WHO,
			),
		).rejects.toThrow("check again");
		expect(t.store.list()).toEqual([]);
		expect(t.secrets.list("ssh-servers/")).toEqual([]);
		// the password was not sent to a computer whose key was not confirmed
		expect(sent(t)).toEqual([]);
	});

	test("an unreachable server is told as that", async () => {
		const t = setup();
		t.driver.hosts["192.168.1.50"] = { unreachable: true };
		await expect(t.service.add(t.addInput(), WHO)).rejects.toThrow(
			"web-02 (192.168.1.50:22) cannot be reached: connection timed out.",
		);
		expect(t.store.list()).toEqual([]);
	});

	test("with a password: the login is tried first, and the password is saved only when it worked", async () => {
		const t = setup();
		await expect(t.withPassword({}, "not-it")).rejects.toMatchObject({
			code: "INVALID",
			message: WRONG,
		});
		expect(t.store.list()).toEqual([]);
		expect(t.secrets.list("ssh-servers/")).toEqual([]);
		const view = await t.withPassword();
		expect(view.signIn).toEqual({ kind: "password", savedAt: t.clock.now });
		expect(view.tmux).toBe(true);
		expect(view.last).toEqual({ at: t.clock.now, ok: true });
		expect(t.passwords.getter(view.id, 1)()).toBe(PASSWORD);
		expect(t.auditLines()).toEqual([
			"ssh-server.add web-02 user@192.168.1.50:22",
			"ssh-server.password-set web-02",
		]);
		// each try has a gate of its own: a wrong one never blocks the next
		const gates = t.driver.calls
			.filter((c) => c.op === "test")
			.map((c) => c.gate);
		expect(gates).toHaveLength(2);
		expect(new Set(gates).size).toBe(2);
		for (const gate of gates) expect(gate).toMatch(/^try\//);
	});

	test("any other refusal says its own sentence and saves nothing", async () => {
		const t = setup();
		t.driver.hosts["192.168.1.50"] = { refuse: "otp" };
		await expect(t.withPassword()).rejects.toThrow(
			"web-02 asks for a one-time code at every login. neod does not answer such questions and did not send your password to it.",
		);
		expect(t.store.list()).toEqual([]);
		expect(t.auditLines()).toEqual([]);
	});

	test("five wrong passwords in ten minutes, then no sixth is sent", async () => {
		const t = setup();
		for (let i = 0; i < 5; i += 1)
			await expect(t.withPassword({}, "not-it")).rejects.toThrow(WRONG);
		await expect(t.withPassword()).rejects.toMatchObject({
			code: "FORBIDDEN",
			message: "Too many wrong passwords. Wait a few minutes and try again.",
		});
		expect(sent(t)).toHaveLength(5);
		t.clock.now += 10 * 60_000;
		await expect(t.withPassword()).resolves.toMatchObject({ name: "web-02" });
	});

	test("a server that hangs up after the password says that, saves nothing, and the try counts", async () => {
		const t = setup();
		t.driver.hosts["192.168.1.50"] = { refuse: "closed" };
		for (let i = 0; i < 5; i += 1)
			await expect(t.withPassword()).rejects.toMatchObject({
				message:
					"The connection to web-02 ended after the password was sent, and neod saw no sign that the login worked. The password may be wrong, or the connection broke.",
			});
		await expect(t.withPassword()).rejects.toThrow("Too many wrong passwords.");
		expect(sent(t)).toHaveLength(5);
		expect(t.store.list()).toEqual([]);
	});

	test("a password that was right does not count", async () => {
		const t = setup();
		for (let i = 0; i < 7; i += 1) await t.withPassword({ name: `s${i}` });
		expect(t.store.list()).toHaveLength(7);
	});

	test("a taken name is told before anything is sent", async () => {
		const t = setup();
		await t.service.add(t.addInput(), WHO);
		t.driver.calls.length = 0;
		await expect(t.withPassword({ name: "WEB-02" })).rejects.toThrow(
			"A server named WEB-02 is already saved.",
		);
		expect(t.driver.calls).toEqual([]);
	});

	test("with a key of Security & keys: its line, and no key of its own", async () => {
		const t = setup();
		const view = await t.service.add(
			t.addInput({
				signIn: { kind: "key", key: { source: "vault", id: "work" } },
			}),
			WHO,
		);
		expect(view.signIn).toMatchObject({
			kind: "key",
			source: "vault",
			vaultKeyName: "work",
		});
		expect(t.secrets.list("ssh-servers/")).toEqual([]);
		await t.service.installKey({ id: view.id, password: PASSWORD }, WHO);
		expect(t.store.require(view.id).keyInstalledAt).toBe(t.clock.now);
		t.db.$client.prepare("delete from ssh_key").run();
		// the list still works when the key is gone
		expect(t.service.get(view.id).signIn).toMatchObject({
			source: "vault",
			fingerprint: null,
			publicLine: null,
		});
		await expect(t.service.test(view.id)).resolves.toMatchObject({
			ok: false,
			error:
				"The key chosen for web-02 is gone. Choose another in Servers › web-02 › Sign-in.",
		});
		const chosen = t.service.chooseKey(
			{ id: view.id, key: { source: "own" } },
			WHO,
		);
		expect(chosen.signIn).toMatchObject({
			source: "own",
			fingerprint: expect.stringMatching(/^SHA256:/),
			// it is not on the server yet
			installedAt: null,
		});
		expect(t.auditLines()).toContainEqual(
			expect.stringMatching(/^ssh-server\.key-choose SHA256:/),
		);
		// only for a key that is gone
		expect(() =>
			t.service.chooseKey({ id: view.id, key: { source: "own" } }, WHO),
		).toThrow("web-02 has its key.");
	});

	test.each(["test", "installKey"] as const)(
		"another key chosen while %s runs is not said to be installed",
		async (how) => {
			const t = setup();
			const view = await t.service.add(
				t.addInput({
					signIn: { kind: "key", key: { source: "vault", id: "work" } },
				}),
				WHO,
			);
			const signIn = t.driver.test.bind(t.driver);
			vi.spyOn(t.driver, "test").mockImplementationOnce(async (ep, report) => {
				const facts = await signIn(ep, report);
				t.db.$client.prepare("delete from ssh_key").run();
				t.service.chooseKey({ id: view.id, key: { source: "own" } }, WHO);
				return facts;
			});
			if (how === "test")
				await expect(t.service.test(view.id)).resolves.toMatchObject({
					ok: true,
				});
			else
				await expect(
					t.service.installKey({ id: view.id, password: PASSWORD }, WHO),
				).rejects.toThrow("The sign-in of web-02 was changed.");
			expect(t.store.require(view.id).keyInstalledAt).toBeNull();
		},
	);

	test("a key that is gone can be replaced by another of Security & keys; not on a server with a password", async () => {
		const t = setup();
		const view = await t.service.add(
			t.addInput({
				signIn: { kind: "key", key: { source: "vault", id: "work" } },
			}),
			WHO,
		);
		const choose = (id: string, name: string) =>
			t.service.chooseKey({ id, key: { source: "vault", id: name } }, WHO);
		expect(() => choose(view.id, "work")).toThrow("web-02 has its key.");
		t.db.$client.prepare("delete from ssh_key").run();
		generateKey(t.vault, WHO, { name: "spare" });
		expect(() => choose(view.id, "nope")).toThrow();
		expect(choose(view.id, "spare").signIn).toMatchObject({
			source: "vault",
			vaultKeyName: "spare",
		});
		const other = await t.withPassword({ name: "other" });
		expect(() => choose(other.id, "spare")).toThrow(
			"other signs in with a saved password.",
		);
	});

	test("behind a jump host; a jump host has no jump of its own", async () => {
		const t = setup();
		const jump = await t.bastion();
		const web = await t.service.add(t.addInput({ jumpId: jump.id }), WHO);
		expect(web.jumpId).toBe(jump.id);
		expect(t.service.get(jump.id).usedAsJumpBy).toEqual([web.id]);
		await expect(
			t.service.add(t.addInput({ name: "db-01", jumpId: web.id }), WHO),
		).rejects.toThrow("web-02 has a jump host of its own");
		await expect(
			t.service.add(t.addInput({ name: "db-01", jumpId: "srv-00000000" }), WHO),
		).rejects.toThrow("There is no such server");
	});

	test("a jump host that goes while the server behind it is being added: nothing is added", async () => {
		const t = setup();
		const jump = await t.bastion();
		const probe = t.driver.probe.bind(t.driver);
		t.driver.probe = async (...call) => {
			const answer = await probe(...call);
			await t.service.remove({ id: jump.id, removeKeyFromServer: false }, WHO);
			return answer;
		};
		await expect(
			t.service.add(t.addInput({ jumpId: jump.id }), WHO),
		).rejects.toThrow("There is no such server");
		expect(t.service.list()).toEqual([]);
	});
});

describe("who waits to sign in", () => {
	test("is told when the saved password is changed, tried again or removed, and when the server is", async () => {
		const t = servers();
		const web = await t.withPassword();
		const told = () => t.driver.changed.splice(0);
		told();
		await t.service.setPassword({ id: web.id, password: PASSWORD }, WHO);
		expect(told()).toEqual([web.id]);
		t.service.retryPassword(web.id, WHO);
		expect(told()).toEqual([web.id]);
		await t.service.update({ id: web.id, port: 2222 }, WHO);
		expect(told()).toEqual([web.id]);
		t.service.removePassword(web.id, WHO);
		expect(told()).toEqual([web.id]);
		await t.service.remove({ id: web.id, removeKeyFromServer: false }, WHO);
		expect(told()).toEqual([web.id]);
	});

	test("a test carries what its caller leaves by", async () => {
		const t = servers();
		const web = await t.withPassword();
		const caller = new AbortController();
		await t.service.test(web.id, WHO, caller.signal);
		expect(t.driver.signals.at(-1)).toBe(caller.signal);
	});
});

describe("probe", () => {
	test("the host key and the methods, or why not", async () => {
		const t = setup();
		await expect(
			t.service.probe({ address: "192.168.1.50", port: 22, user: "user" }),
		).resolves.toEqual({
			reachable: true,
			hostKey: {
				type: "ssh-ed25519",
				fingerprint: hostKey("a").fingerprint,
			},
			authMethods: ["publickey", "password"],
			error: null,
		});
		await expect(
			t.service.probe({ address: "192.168.1.99", port: 22, user: "user" }),
		).resolves.toEqual({
			reachable: false,
			hostKey: null,
			authMethods: [],
			error:
				"192.168.1.99 (192.168.1.99:22) cannot be reached: connection timed out. Check that it is on and that no firewall drops the connection.",
		});
		expect(t.auditLines()).toEqual([]);
	});

	test("through a jump host whose password was refused: nothing is started", async () => {
		const t = setup();
		const jump = await t.bastion();
		t.store.update(jump.id, {
			passwordRefusedAt: 1,
			passwordRefusedReason: "password",
		});
		t.driver.calls.length = 0;
		const result = await t.service.probe({
			address: "192.168.1.50",
			port: 22,
			user: "user",
			jumpId: jump.id,
		});
		expect(result.error).toMatch(
			/^bastion refused the saved password for jumper\./,
		);
		expect(t.driver.calls).toEqual([]);
	});
});

describe("the refused mark", () => {
	test.each(PasswordRefusal.options)(
		"%s: marked on the server whose password it was, written once, and nothing more is started",
		async (reason) => {
			const t = setup();
			const view = await t.withPassword();
			t.driver.hosts["192.168.1.50"] = {
				refuse: reason,
			};
			await expect(t.service.test(view.id)).resolves.toMatchObject({
				ok: false,
				stage: "auth",
			});
			const row = t.store.require(view.id);
			expect(row).toMatchObject({
				passwordRefusedAt: t.clock.now,
				passwordRefusedReason: reason,
				lastOk: false,
			});
			expect(row.lastText).toBeTruthy();
			const marked = t.service.get(view.id);
			expect(marked.refused).toMatchObject({ reason, by: "dest" });
			expect(marked.last).toMatchObject({ ok: false, text: row.lastText });
			t.driver.calls.length = 0;
			await t.service.test(view.id);
			await t.service.test(view.id);
			await t.service.remove({ id: view.id, removeKeyFromServer: false }, WHO);
			expect(t.driver.calls).toEqual([]);
			expect(
				t.auditLines().filter((l) => l.includes("password-refused")),
			).toEqual([`ssh-server.password-refused ${reason} web-02`]);
		},
	);

	test("a jump host's: on its row, for every server behind it; entering it once frees them all", async () => {
		const t = setup();
		const jump = await t.bastion();
		const web = await t.withPassword({ jumpId: jump.id });
		const db1 = await t.service.add(
			t.addInput({
				name: "db-01",
				address: "192.168.1.51",
				jumpId: jump.id,
			}),
			WHO,
		);
		t.driver.hosts["bastion.example.com"] = {
			password: "changed-there",
			letter: "j",
		};
		await expect(t.service.test(web.id)).resolves.toMatchObject({
			ok: false,
			error: expect.stringMatching(
				/^bastion refused the saved password for jumper\./,
			),
		});
		expect(t.store.require(jump.id).passwordRefusedReason).toBe("password");
		expect(t.store.require(web.id).passwordRefusedReason).toBeNull();
		expect(t.service.get(web.id).refused).toMatchObject({ by: "jump" });
		expect(t.service.get(db1.id).refused).toMatchObject({ by: "jump" });
		expect(t.service.get(jump.id).refused).toMatchObject({ by: "dest" });
		t.driver.calls.length = 0;
		await t.service.test(web.id);
		await t.service.test(db1.id);
		await expect(
			t.service.setPassword({ id: web.id, password: PASSWORD }, WHO),
		).rejects.toThrow(/^bastion refused the saved password/);
		expect(t.driver.calls).toEqual([]);
		await t.service.setPassword(
			{ id: jump.id, password: "changed-there" },
			WHO,
		);
		for (const id of [web.id, db1.id])
			expect(t.service.get(id).refused).toBeNull();
		await expect(t.service.test(web.id)).resolves.toMatchObject({ ok: true });
	});

	test("a connection resolved before an address change and a new password gets nothing, and its late refusal marks nothing", async () => {
		const t = setup();
		const view = await t.withPassword();
		const before = t.connections.endpoint(t.store.require(view.id));
		await t.service.update({ id: view.id, address: "192.168.1.51" }, WHO);
		await t.service.trustHostKey(
			{ id: view.id, fingerprint: hostKey("b").fingerprint },
			WHO,
		);
		await t.service.setPassword({ id: view.id, password: PASSWORD }, WHO);
		const signIn = before.endpoint.signIn;
		if (signIn.kind !== "password") throw new Error("password");
		expect(signIn.password()).toBeNull();
		before.report({ hop: "dest", result: "refused", reason: "password" });
		expect(t.service.get(view.id).refused).toBeNull();
		expect(
			t.auditLines().filter((l) => l.includes("password-refused")),
		).toEqual([]);
	});

	test("retry clears the mark without a new value, and the login is tried again", async () => {
		const t = setup();
		const view = await t.withPassword();
		t.driver.hosts["192.168.1.50"] = { refuse: "otp" };
		await t.service.test(view.id);
		t.driver.hosts["192.168.1.50"] = { password: PASSWORD };
		const after = t.service.retryPassword(view.id, WHO);
		expect(after.refused).toBeNull();
		await expect(t.service.test(view.id)).resolves.toMatchObject({ ok: true });
		expect(t.auditLines()).toContain("ssh-server.password-retry web-02");
	});

	// the mark shows on every server behind the jump host: "try again" there is about the jump's password
	test("retry on a server behind a marked jump host clears the jump's mark", async () => {
		const t = setup();
		const jump = await t.bastion();
		const web = await t.service.add(t.addInput({ jumpId: jump.id }), WHO);
		t.store.update(jump.id, {
			passwordRefusedAt: 1,
			passwordRefusedReason: "otp",
		});
		expect(t.service.retryPassword(web.id, WHO).refused).toBeNull();
		expect(t.service.get(jump.id).refused).toBeNull();
		expect(t.auditLines()).toContain("ssh-server.password-retry bastion");
	});

	// the page says since when a server has not been reached, not when it was last tried
	test("a server that keeps failing is dated by the first failure", async () => {
		const t = setup();
		const view = await t.service.add(t.addInput(), WHO);
		const refusedKey = "web-02 refused neod's key for user.";
		t.connections.noteLast(view.id, false, refusedKey);
		t.clock.now += 30_000;
		// another kind of failure has its own beginning: "not reachable since" is not the key's date
		const since = t.clock.now;
		t.connections.noteLast(view.id, false, "web-02 did not answer in time");
		t.clock.now += 30_000;
		const refused =
			"web-02 (192.168.1.50:22) cannot be reached: connection refused.";
		t.connections.noteLast(view.id, false, refused);
		expect(t.service.get(view.id).last).toEqual({
			at: since,
			ok: false,
			text: refused,
		});
		t.clock.now += 1_000;
		t.connections.noteLast(view.id, true, null);
		expect(t.service.get(view.id).last).toEqual({ at: t.clock.now, ok: true });
	});
});

describe("setPassword and removePassword", () => {
	test("a wrong new password keeps the old one; the right one replaces it", async () => {
		const t = setup();
		const view = await t.withPassword();
		await expect(
			t.service.setPassword({ id: view.id, password: "not-it" }, WHO),
		).rejects.toThrow(WRONG);
		expect(t.passwords.getter(view.id, 1)()).toBe(PASSWORD);
		expect(t.service.get(view.id).refused).toBeNull();
		t.driver.hosts["192.168.1.50"] = { password: "newer" };
		t.clock.now += 1000;
		const set = await t.service.setPassword(
			{ id: view.id, password: "newer" },
			WHO,
		);
		expect(set.signIn).toEqual({ kind: "password", savedAt: t.clock.now });
		expect(t.passwords.getter(view.id, 2)()).toBe("newer");
	});

	test("a server that signed in with a key switches to the password", async () => {
		const t = setup();
		const view = await t.service.add(t.addInput(), WHO);
		const set = await t.service.setPassword(
			{ id: view.id, password: PASSWORD },
			WHO,
		);
		expect(set.signIn.kind).toBe("password");
		expect(t.auditLines()).toContain("ssh-server.password-set web-02");
	});

	test("it is not sent before the host key is trusted", async () => {
		const t = setup();
		const view = await t.service.add(t.addInput(), WHO);
		await t.service.update({ id: view.id, port: 2222 }, WHO);
		t.driver.calls.length = 0;
		await expect(
			t.service.setPassword({ id: view.id, password: PASSWORD }, WHO),
		).rejects.toThrow("Trust web-02's host key first (Servers › web-02).");
		expect(t.driver.calls).toEqual([]);
	});

	test("a password tried while the address was changed is not saved for the new one", async () => {
		const t = setup();
		const view = await t.withPassword();
		const real = t.driver.test.bind(t.driver);
		t.driver.test = async (ep, report) => {
			const facts = await real(ep, report);
			await t.service.update({ id: view.id, address: "192.168.1.51" }, WHO);
			return facts;
		};
		await expect(
			t.service.setPassword({ id: view.id, password: PASSWORD }, WHO),
		).rejects.toThrow("The sign-in of web-02 was changed. Try again.");
		expect(t.passwords.has(view.id)).toBe(false);
	});

	test("removing it: not signed in, and the tabs are let go", async () => {
		const t = setup();
		const view = await t.withPassword();
		const gone = t.service.removePassword(view.id, WHO);
		expect(gone.signIn).toEqual({ kind: "password", savedAt: null });
		expect(t.passwords.has(view.id)).toBe(false);
		expect(t.events).toContain(`close ${view.id}`);
		await expect(t.service.test(view.id)).resolves.toMatchObject({
			ok: false,
			error:
				"neod is not signed in to web-02. Enter the password or set up a key (Servers › web-02 › Sign-in).",
		});
		expect(t.auditLines()).toContain("ssh-server.password-removed web-02");
	});
});

describe("update", () => {
	const cleared =
		"The saved password and the trusted host key of web-02 are cleared; check the server again.";

	test("a new address clears the saved password and the trusted host key, and says so", async () => {
		const t = setup();
		const view = await t.withPassword();
		const result = await t.service.update(
			{ id: view.id, address: "192.168.1.51" },
			WHO,
		);
		expect(result.cleared).toEqual({ hostKey: true, password: true });
		expect(result.message).toBe(cleared);
		expect(result.server).toMatchObject({
			address: "192.168.1.51",
			hostKey: null,
			tmux: null,
			signIn: { kind: "password", savedAt: null },
		});
		expect(t.passwords.has(view.id)).toBe(false);
		expect(t.store.require(view.id).hostKey).toBeNull();
		expect(t.events).toContain(`close ${view.id}`);
		expect(t.auditLines()).toContain("ssh-server.edit web-02");
	});

	test("a new address, port, user or jump host ends the sessions neod keeps; a new name does not", async () => {
		const t = setup();
		const jump = await t.bastion();
		const view = await t.withPassword();
		const ended = () => t.events.filter((e) => e === `kept ${view.id}`).length;
		await t.service.update({ id: view.id, name: "web-03" }, WHO);
		expect(ended()).toBe(0);
		for (const change of [
			{ address: "192.168.1.51" },
			{ port: 2222 },
			{ user: "other" },
			{ jumpId: jump.id },
			{ jumpId: null },
		])
			await t.service.update({ id: view.id, ...change }, WHO);
		expect(ended()).toBe(5);
	});

	test("a new port does the same", async () => {
		const t = setup();
		const view = await t.withPassword();
		const result = await t.service.update({ id: view.id, port: 2222 }, WHO);
		expect(result.cleared).toEqual({ hostKey: true, password: true });
	});

	test("a new user clears the saved password and the installed mark, not the host key", async () => {
		const t = setup();
		const view = await t.withPassword();
		const result = await t.service.update({ id: view.id, user: "admin" }, WHO);
		expect(result.cleared).toEqual({ hostKey: false, password: true });
		expect(result.message).toBe(
			"The saved password of web-02 is cleared; check the server again.",
		);
		expect(result.server.hostKey).not.toBeNull();

		const key = await t.service.add(t.addInput({ name: "k" }), WHO);
		await t.service.installKey({ id: key.id, password: PASSWORD }, WHO);
		expect(t.store.require(key.id).keyInstalledAt).toBe(t.clock.now);
		await t.service.update({ id: key.id, user: "admin" }, WHO);
		expect(t.store.require(key.id).keyInstalledAt).toBeNull();
	});

	test("a new jump host, name, colour or group clears nothing", async () => {
		const t = setup();
		const jump = await t.bastion();
		const view = await t.withPassword();
		const result = await t.service.update(
			{ id: view.id, jumpId: jump.id, colour: "red", group: "Home" },
			WHO,
		);
		expect(result.cleared).toEqual({ hostKey: false, password: false });
		expect(result.message).toBeNull();
		expect(result.server).toMatchObject({
			jumpId: jump.id,
			colour: "red",
			group: "Home",
		});
		expect(t.passwords.has(view.id)).toBe(true);
		const renamed = await t.service.update(
			{ id: view.id, name: "web-03", jumpId: null, group: null },
			WHO,
		);
		expect(renamed.server).toMatchObject({
			name: "web-03",
			jumpId: null,
			group: null,
		});
		expect(t.passwords.has(view.id)).toBe(true);
	});

	test("a jump host that would have a jump of its own is refused", async () => {
		const t = setup();
		const jump = await t.bastion();
		const web = await t.withPassword({ jumpId: jump.id });
		await expect(
			t.service.update({ id: jump.id, jumpId: web.id }, WHO),
		).rejects.toThrow("web-02 has a jump host of its own");
		const other = await t.service.add(t.addInput({ name: "other" }), WHO);
		await expect(
			t.service.update({ id: jump.id, jumpId: other.id }, WHO),
		).rejects.toThrow("bastion is the jump host of web-02.");
		await expect(
			t.service.update({ id: web.id, jumpId: web.id }, WHO),
		).rejects.toThrow("A server cannot be its own jump host.");
	});
});

describe("trustHostKey", () => {
	test("stores the new key only when it is what the server offers now, and keeps the saved password", async () => {
		const t = setup();
		const view = await t.withPassword();
		t.driver.hosts["192.168.1.50"] = { letter: "n", password: PASSWORD };
		await expect(t.service.test(view.id)).resolves.toMatchObject({
			ok: false,
			stage: "host-key",
			error: expect.stringMatching(
				/^web-02 answered with a different host key than the one you trusted\./,
			),
		});
		expect(t.auditLines()).toContain(
			`ssh-server.host-key-refused ${hostKey("n").fingerprint}`,
		);
		await expect(
			t.service.trustHostKey(
				{ id: view.id, fingerprint: hostKey("m").fingerprint },
				WHO,
			),
		).rejects.toThrow("web-02 now answers with another host key; check again.");
		expect(t.store.require(view.id).hostKey).toBe(hostKey("a").key);
		const trusted = await t.service.trustHostKey(
			{ id: view.id, fingerprint: hostKey("n").fingerprint },
			WHO,
		);
		expect(trusted.hostKey?.fingerprint).toBe(hostKey("n").fingerprint);
		// the session list asks the server again now, not after its wait
		expect(t.events).toContain(`again ${view.id}`);
		expect(t.passwords.getter(view.id, 1)()).toBe(PASSWORD);
		expect(t.auditLines()).toContain(
			`ssh-server.trust-host-key ${hostKey("n").fingerprint}`,
		);
		await expect(t.service.test(view.id)).resolves.toMatchObject({ ok: true });
	});
});

describe("trustHostKey of a jump host", () => {
	test("clears what the servers behind it say of its old key, and nothing else", async () => {
		const t = setup();
		const jump = await t.bastion();
		const web = await t.service.add(t.addInput({ jumpId: jump.id }), WHO);
		const db = await t.service.add(
			t.addInput({ name: "db-01", address: "192.168.1.51", jumpId: jump.id }),
			WHO,
		);
		// web-02 has been failing for two hours; its last sentence is about the jump host's key
		t.connections.noteLast(web.id, false, "web-02 did not answer in time");
		t.clock.now += 7_200_000;
		t.connections.noteLast(web.id, false, hostKeyChangedText("bastion"));
		t.connections.noteLast(db.id, false, "db-01 did not answer in time");
		const untouched = t.service.get(db.id).last;
		t.driver.hosts["bastion.example.com"] = {
			letter: "n",
			password: JUMP_PASSWORD,
		};
		t.events.length = 0;
		await t.service.trustHostKey(
			{ id: jump.id, fingerprint: hostKey("n").fingerprint },
			WHO,
		);
		expect(t.service.get(web.id).last).toBeNull();
		expect(t.service.get(db.id).last).toEqual(untouched);
		// asked again at once, not after its wait
		expect(t.events).toContain(`again ${web.id}`);
	});
});

describe("installKey", () => {
	test("puts the key on with the account's password, which is not kept", async () => {
		const t = setup();
		const view = await t.service.add(t.addInput(), WHO);
		const after = await t.service.installKey(
			{ id: view.id, password: PASSWORD },
			WHO,
		);
		expect(after.signIn).toMatchObject({
			kind: "key",
			installedAt: t.clock.now,
		});
		if (view.signIn.kind !== "key") throw new Error("key");
		expect(t.auditLines()).toContain(
			`ssh-server.key-install ${view.signIn.fingerprint} ok`,
		);
		expect(t.passwords.has(view.id)).toBe(false);
	});

	test("is not told as done when the key does not sign in afterwards", async () => {
		const t = setup();
		const view = await t.service.add(t.addInput(), WHO);
		t.driver.hosts["192.168.1.50"] = { password: PASSWORD, keyRefused: true };
		await expect(
			t.service.installKey({ id: view.id, password: PASSWORD }, WHO),
		).rejects.toThrow(
			/^neod put its key on web-02, but the key did not sign in\. web-02 refused neod's key for user\./,
		);
		expect(t.service.get(view.id).signIn).toMatchObject({ installedAt: null });
		// the server's row says why, whatever it was (another host key is met here first)
		expect(t.service.get(view.id).last).toMatchObject({
			ok: false,
			text: expect.stringContaining("web-02 refused neod's key for user."),
		});
		expect(t.auditLines().at(-1)).toMatch(/failed \(UNAVAILABLE\)$/);
	});

	test("wrong passwords are limited, and audited as failed", async () => {
		const t = setup();
		const view = await t.service.add(t.addInput(), WHO);
		for (let i = 0; i < 5; i += 1)
			await expect(
				t.service.installKey({ id: view.id, password: "not-it" }, WHO),
			).rejects.toThrow(WRONG);
		await expect(
			t.service.installKey({ id: view.id, password: PASSWORD }, WHO),
		).rejects.toThrow("Too many wrong passwords.");
		expect(sent(t)).toHaveLength(5);
		expect(
			t.auditLines().filter((l) => l.endsWith("failed (INVALID)")),
		).toHaveLength(5);
		// another client has its own count
		await expect(
			t.service.installKey(
				{ id: view.id, password: PASSWORD },
				{ ...WHO, ip: "192.168.1.11" },
			),
		).resolves.toMatchObject({ name: "web-02" });
	});

	test("a server that hangs up at the key setup counts the same", async () => {
		const t = setup();
		const view = await t.service.add(t.addInput(), WHO);
		t.driver.hosts["192.168.1.50"] = { password: PASSWORD, refuse: "closed" };
		for (let i = 0; i < 5; i += 1)
			await expect(
				t.service.installKey({ id: view.id, password: PASSWORD }, WHO),
			).rejects.toThrow("The connection to web-02 ended after the password");
		await expect(
			t.service.installKey({ id: view.id, password: PASSWORD }, WHO),
		).rejects.toThrow("Too many wrong passwords.");
		expect(sent(t)).toHaveLength(5);
	});

	test("a server with a saved password is told to use a key instead", async () => {
		const t = setup();
		const view = await t.withPassword();
		await expect(
			t.service.installKey({ id: view.id, password: PASSWORD }, WHO),
		).rejects.toThrow(
			'web-02 signs in with a saved password. Choose "Use a key instead".',
		);
	});

	test("key operations on the same address, port and user run one after the other", async () => {
		const t = setup();
		const a = await t.service.add(t.addInput({ name: "a" }), WHO);
		const b = await t.service.add(t.addInput({ name: "b" }), WHO);
		const c = await t.service.add(
			t.addInput({ name: "c", address: "192.168.1.51" }),
			WHO,
		);
		let inside = 0;
		const seen: number[] = [];
		const release: Array<() => void> = [];
		t.driver.onInstall = () =>
			new Promise<void>((resolve) => {
				inside += 1;
				seen.push(inside);
				release.push(() => {
					inside -= 1;
					resolve();
				});
			});
		const all = [a, b, c].map((s) =>
			t.service.installKey({ id: s.id, password: PASSWORD }, WHO),
		);
		const settle = () => new Promise((r) => setTimeout(r, 10));
		await settle();
		// a and c are on their way, b waits for a
		expect(t.driver.calls.filter((x) => x.op === "installKey")).toHaveLength(2);
		release.shift()?.();
		await settle();
		expect(t.driver.calls.filter((x) => x.op === "installKey")).toHaveLength(3);
		for (const next of release.splice(0)) next();
		await Promise.all(all);
		expect(Math.max(...seen)).toBe(2);
	});

	test.each([
		["address", { address: "192.168.1.60" }],
		["port", { port: 2222 }],
		["user", { user: "other" }],
	])(
		"what waits behind another is not done when the %s changed meanwhile: a typed password is sent nowhere",
		async (_what, to) => {
			const t = setup();
			const a = await t.service.add(t.addInput({ name: "a" }), WHO);
			const b = await t.service.add(t.addInput({ name: "b" }), WHO);
			let release = () => {};
			t.driver.onInstall = () =>
				new Promise<void>((resolve) => {
					release = resolve;
				});
			t.driver.calls.length = 0;
			const first = t.service.installKey({ id: a.id, password: PASSWORD }, WHO);
			const second = [
				t.service.installKey({ id: b.id, password: PASSWORD }, WHO),
				t.service.remove({ id: b.id, removeKeyFromServer: true }, WHO),
			].map((waiting) => waiting.catch((error: Error) => error.message));
			await new Promise((r) => setTimeout(r, 10));
			await t.service.update({ id: b.id, ...to }, WHO);
			t.driver.onInstall = undefined;
			release();
			await first;
			const refusal =
				"b's address, port or user was changed while this waited. Nothing was sent; try again.";
			expect(await Promise.all(second)).toEqual([refusal, refusal]);
			// the one that was on its way: its install, and the login with its key
			expect(t.driver.calls.map((c) => c.op)).toEqual(["installKey", "test"]);
			expect(t.service.get(b.id).name).toBe("b");
		},
	);
});

describe("useKeyInstead", () => {
	test("installs with the saved password, logs in with the key, and only then forgets the password", async () => {
		const t = setup();
		const view = await t.withPassword();
		t.driver.calls.length = 0;
		const after = await t.service.useKeyInstead(view.id, WHO);
		expect(after.signIn).toMatchObject({
			kind: "key",
			source: "own",
			installedAt: t.clock.now,
		});
		expect(t.driver.calls.map((c) => [c.op, c.signIn])).toEqual([
			["installKey", "password"],
			["test", "key"],
		]);
		expect(t.driver.calls[0]?.gate).toBe(`${view.id}/1`);
		expect(t.passwords.has(view.id)).toBe(false);
		expect(t.auditLines()).toEqual(
			expect.arrayContaining([
				expect.stringMatching(/^ssh-server\.key-install SHA256:\S+ ok$/),
				"ssh-server.password-removed web-02",
			]),
		);
	});

	test("the password stays when the install fails, and when the key does not log in", async () => {
		const t = setup();
		const view = await t.withPassword();
		t.driver.onInstall = () => Promise.reject(new Error("disk full"));
		await expect(t.service.useKeyInstead(view.id, WHO)).rejects.toThrow(
			"disk full",
		);
		expect(t.service.get(view.id).signIn.kind).toBe("password");
		expect(t.passwords.has(view.id)).toBe(true);
		t.driver.onInstall = undefined;
		t.driver.hosts["192.168.1.50"] = {
			password: PASSWORD,
			keyRefused: true,
		};
		await expect(t.service.useKeyInstead(view.id, WHO)).rejects.toThrow(
			/^neod put its key on web-02, but the key did not sign in, so the saved password stays\. web-02 refused neod's key for user\./,
		);
		expect(t.service.get(view.id).signIn.kind).toBe("password");
		expect(t.passwords.has(view.id)).toBe(true);
	});

	test("the account's password refused: the mark is set, and it is not offered again", async () => {
		const t = setup();
		const view = await t.withPassword();
		t.driver.hosts["192.168.1.50"] = { password: "changed-there" };
		await expect(t.service.useKeyInstead(view.id, WHO)).rejects.toThrow(
			/^web-02 refused the saved password for user\./,
		);
		expect(t.service.get(view.id).refused).toMatchObject({
			reason: "password",
			by: "dest",
		});
		t.driver.calls.length = 0;
		await expect(t.service.useKeyInstead(view.id, WHO)).rejects.toThrow(
			/refused the saved password/,
		);
		expect(t.driver.calls).toEqual([]);
	});

	test("a password changed while the key was tried is not thrown away", async () => {
		const t = setup();
		const view = await t.withPassword();
		const test = t.driver.test.bind(t.driver);
		t.driver.test = async (ep, report) => {
			if (ep.signIn.kind === "key") t.passwords.save(view.id, "newer");
			return test(ep, report);
		};
		await expect(t.service.useKeyInstead(view.id, WHO)).rejects.toThrow(
			"The sign-in of web-02 was changed. Try again.",
		);
		expect(t.passwords.getter(view.id, 2)()).toBe("newer");
		expect(t.service.get(view.id).signIn.kind).toBe("password");
	});
});

describe("test", () => {
	test("tells what it found and remembers it", async () => {
		const t = setup();
		const view = await t.service.add(t.addInput(), WHO);
		t.driver.hosts["192.168.1.50"] = { tmux: false };
		await expect(t.service.test(view.id)).resolves.toEqual({
			ok: true,
			stage: "done",
			tmux: false,
			sftp: true,
			system: "Linux 6.12.0",
			error: null,
		});
		expect(t.service.get(view.id)).toMatchObject({
			tmux: false,
			last: { ok: true },
			signIn: { installedAt: t.clock.now },
		});
		t.driver.hosts["192.168.1.50"] = { unreachable: true };
		await expect(t.service.test(view.id)).resolves.toMatchObject({
			ok: false,
			stage: "reach",
			error:
				"web-02 (192.168.1.50:22) cannot be reached: connection timed out. Check that it is on and that no firewall drops the connection.",
		});
		expect(t.service.get(view.id).last).toMatchObject({ ok: false });
	});

	test("counts the running sessions of the list", async () => {
		const t = setup();
		const view = await t.service.add(t.addInput(), WHO);
		t.running.push(
			{ target: view.id, state: "running" },
			{ target: view.id, state: "ended" },
			{ target: "host", state: "running" },
		);
		expect(t.service.get(view.id).sessions).toBe(1);
	});
});

describe("remove", () => {
	test("a jump host in use is kept", async () => {
		const t = setup();
		const jump = await t.bastion();
		await t.withPassword({ jumpId: jump.id });
		await t.service.add(t.addInput({ name: "db-01", jumpId: jump.id }), WHO);
		await expect(
			t.service.remove({ id: jump.id, removeKeyFromServer: false }, WHO),
		).rejects.toThrow(
			"bastion is the jump host of db-01 and web-02. Change those first.",
		);
		expect(t.store.list()).toHaveLength(3);
	});

	test("ends the sessions, then forgets the key, the password and the row", async () => {
		const t = setup();
		const view = await t.service.add(t.addInput(), WHO);
		await t.service.setPassword({ id: view.id, password: PASSWORD }, WHO);
		await expect(
			t.service.remove({ id: view.id, removeKeyFromServer: false }, WHO),
		).resolves.toEqual({ keyRemoved: false, message: null });
		expect(t.events.at(-1)).toBe(`end ${view.id} keys=2 row=yes`);
		expect(t.secrets.list("ssh-servers/")).toEqual([]);
		expect(t.store.list()).toEqual([]);
		expect(t.auditLines().at(-1)).toBe("ssh-server.remove web-02");
	});

	test("takes neod's line off the server when asked, before the key is forgotten", async () => {
		const t = setup();
		const view = await t.service.add(t.addInput(), WHO);
		await expect(
			t.service.remove({ id: view.id, removeKeyFromServer: true }, WHO),
		).resolves.toEqual({ keyRemoved: true, message: null });
		expect(t.driver.calls.at(-1)).toMatchObject({
			op: "removeKey",
			signIn: "key",
		});
		expect(t.auditLines().at(-1)).toBe("ssh-server.remove key removed web-02");
	});

	test("a key that signed in but whose line was not found is not called removed", async () => {
		const t = setup();
		const view = await t.service.add(t.addInput(), WHO);
		t.driver.hosts["192.168.1.50"] = { remove: "absent" };
		await expect(
			t.service.remove({ id: view.id, removeKeyFromServer: true }, WHO),
		).resolves.toEqual({
			keyRemoved: false,
			message: `neod signed in to web-02 with its key, but authorized_keys of user holds no line that ends in neod-${view.id}. The server takes the key from another place: remove it there.`,
		});
		expect(t.store.list()).toEqual([]);
	});

	test("with a saved password and no line: only that there is none", async () => {
		const t = setup();
		const view = await t.service.add(t.addInput(), WHO);
		await t.service.setPassword({ id: view.id, password: PASSWORD }, WHO);
		t.driver.hosts["192.168.1.50"] = { password: PASSWORD, remove: "absent" };
		await expect(
			t.service.remove({ id: view.id, removeKeyFromServer: true }, WHO),
		).resolves.toEqual({
			keyRemoved: false,
			message: `authorized_keys of user on web-02 holds no line that ends in neod-${view.id}.`,
		});
	});

	test("when it cannot be taken off, the server is removed and the result says why", async () => {
		const t = setup();
		const view = await t.service.add(t.addInput(), WHO);
		t.driver.hosts["192.168.1.50"] = { unreachable: true };
		const result = await t.service.remove(
			{ id: view.id, removeKeyFromServer: true },
			WHO,
		);
		expect(result.keyRemoved).toBe(false);
		expect(result.message).toBe(
			`neod's key was not removed from web-02. web-02 (192.168.1.50:22) cannot be reached: connection timed out. Check that it is on and that no firewall drops the connection. Remove the line that ends in neod-${view.id} from authorized_keys there.`,
		);
		expect(t.store.list()).toEqual([]);
	});
});

describe("secrets", () => {
	test("no password and no private key is in a view, a result, an error, a log line, the audit or a row", async () => {
		const t = setup();
		const out: unknown[] = [];
		const outcomes: string[] = [];
		for (const way of ["log", "info", "warn", "error", "debug"] as const)
			vi.spyOn(console, way).mockImplementation((...said) => {
				out.push(said.map(String));
			});
		const run = async (call: () => unknown) => {
			try {
				const result = await call();
				out.push(result);
				outcomes.push(
					result !== null && typeof result === "object" && "ok" in result
						? `ok: ${result.ok}`
						: "done",
				);
			} catch (error) {
				outcomes.push((error as Error).message);
				out.push([
					(error as Error).message,
					(error as Error).stack,
					JSON.stringify(error),
				]);
			}
		};
		await run(() => t.bastion());
		const jump = t.store.list()[0];
		if (!jump) throw new Error("no jump");
		await run(() => t.withPassword({ jumpId: jump.id }, "pw-WRONG-PLANTED"));
		await run(() => t.withPassword({ jumpId: jump.id }));
		const web = t.store.list().find((r) => r.name === "web-02");
		if (!web) throw new Error("no server");
		await run(() => t.service.add(t.addInput({ name: "k" }), WHO));
		const k = t.store.list().find((r) => r.name === "k");
		if (!k) throw new Error("no key server");
		const privateKey = t.keys.privateOf(k);
		await run(() =>
			t.service.installKey({ id: k.id, password: "pw-WRONG-PLANTED" }, WHO),
		);
		await run(() =>
			t.service.installKey({ id: k.id, password: PASSWORD }, WHO),
		);
		await run(() => t.service.probe({ ...web, jumpId: jump.id } as never));
		await run(() => t.service.list());
		await run(() => t.service.get(k.id));
		await run(() => t.service.publicKey(k.id));
		await run(() => t.service.test(web.id));
		await run(() =>
			t.service.setPassword({ id: web.id, password: "pw-WRONG-PLANTED" }, WHO),
		);
		await run(() => t.service.useKeyInstead(web.id, WHO));
		t.driver.hosts["bastion.example.com"] = { refuse: "other", letter: "j" };
		await run(() => t.service.test(k.id));
		await run(() => t.service.test(web.id));
		await run(() =>
			t.service.update({ id: web.id, address: "192.168.1.51" }, WHO),
		);
		await run(() =>
			t.service.remove({ id: k.id, removeKeyFromServer: true }, WHO),
		);
		vi.restoreAllMocks();
		// a call that fails early would prove nothing: each one did what it is here for
		const wrong = "Wrong user or password.";
		expect(outcomes).toEqual([
			...["done", wrong, "done", "done", wrong, "done"],
			// probe, list, get, public key, the test of web-02
			...["done", "done", "done", "done", "ok: true"],
			...[wrong, "done"],
			// with the jump host refusing: the server without one still signs in
			...["ok: true", "ok: false", "done", "done"],
		]);
		const text = JSON.stringify(out) + JSON.stringify(t.rows());
		const stored = everything(t.db);
		const bodies = [
			PASSWORD,
			JUMP_PASSWORD,
			"pw-WRONG-PLANTED",
			// a line of the middle of the private key: the whole text would never match once it is escaped
			privateKey.split("\n")[2] ?? "",
		];
		expect(bodies[3]?.length).toBeGreaterThan(20);
		for (const secret of bodies)
			for (const form of formsOf(secret)) {
				expect(text).not.toContain(form);
				expect(stored).not.toContain(form);
			}
	});
});

// What neod holds open, or was allowed, for a server belongs to the way it is reached by (`way.ts`): the session list hears of
// every server whose way a change made another one, the servers behind a jump host included.
describe("another way to a server", () => {
	const ways = (t: ReturnType<typeof setup>) => {
		const found = t.events
			.filter((e) => e.startsWith("way "))
			.map((e) => e.slice(4))
			.sort();
		t.events.length = 0;
		return found;
	};

	/** A jump host with two servers behind it, and one that is reached directly. */
	const behind = async (t: ReturnType<typeof setup>) => {
		const jump = (await t.bastion()).id;
		const web = (
			await t.service.add(t.addInput({ jumpId: jump, name: "web-02" }), WHO)
		).id;
		const db = (
			await t.service.add(
				t.addInput({ name: "db-01", address: "192.168.1.51", jumpId: jump }),
				WHO,
			)
		).id;
		await t.service.add(t.addInput({ name: "direct" }), WHO);
		t.events.length = 0;
		return { jump, web, db };
	};

	test("a moved jump host, and its newly trusted key: the servers behind it too", async () => {
		const t = setup();
		const { jump, web, db } = await behind(t);
		t.driver.hosts["bastion2.example.com"] = {
			letter: "n",
			password: JUMP_PASSWORD,
		};
		await t.service.update({ id: jump, address: "bastion2.example.com" }, WHO);
		expect(ways(t)).toEqual([jump, web, db].sort());
		await t.service.trustHostKey(
			{ id: jump, fingerprint: hostKey("n").fingerprint },
			WHO,
		);
		expect(ways(t)).toEqual([jump, web, db].sort());
	});

	test("a jump host with another user, or another saved password", async () => {
		const t = setup();
		const { jump, web, db } = await behind(t);
		t.clock.now += 1_000;
		await t.service.setPassword({ id: jump, password: JUMP_PASSWORD }, WHO);
		expect(ways(t)).toEqual([jump, web, db].sort());
		await t.service.update({ id: jump, user: "other" }, WHO);
		expect(ways(t)).toEqual([jump, web, db].sort());
	});

	test("another address, port, user, jump host or sign-in of one server", async () => {
		const t = setup();
		const jump = (await t.bastion()).id;
		const { id } = await t.withPassword();
		t.events.length = 0;
		for (const change of [
			{ address: "192.168.1.51" },
			{ port: 2222 },
			{ user: "other" },
			{ jumpId: jump },
			{ jumpId: null },
		]) {
			await t.service.update({ id, ...change }, WHO);
			expect(ways(t)).toEqual([id]);
		}
	});

	test("a saved password that is replaced, removed or given up for a key", async () => {
		const t = setup();
		const { id } = await t.withPassword();
		t.events.length = 0;
		t.clock.now += 1_000;
		await t.service.setPassword({ id, password: PASSWORD }, WHO);
		expect(ways(t)).toEqual([id]);
		await t.service.useKeyInstead(id, WHO);
		expect(ways(t)).toEqual([id]);
		t.clock.now += 1_000;
		await t.service.setPassword({ id, password: PASSWORD }, WHO);
		expect(ways(t)).toEqual([id]);
		t.service.removePassword(id, WHO);
		expect(ways(t)).toEqual([id]);
	});

	test("nothing for a change that leaves the way as it was", async () => {
		const t = setup();
		const { jump, web } = await behind(t);
		await t.service.update(
			{ id: jump, name: "bastion-2", colour: "red", group: "Home" },
			WHO,
		);
		await t.service.update({ id: web, name: "web-03", keep: "neod" }, WHO);
		t.clock.now += 1_000;
		t.service.retryPassword(jump, WHO);
		await t.service.trustHostKey(
			{ id: web, fingerprint: hostKey("a").fingerprint },
			WHO,
		);
		await t.service.installKey({ id: web, password: PASSWORD }, WHO);
		await t.service.test(web);
		expect(ways(t)).toEqual([]);
	});
});
