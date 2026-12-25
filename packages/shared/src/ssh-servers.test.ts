import { describe, expect, test } from "vitest";
import { FilesWhere } from "./files.js";
import {
	isServerTarget,
	PasswordRefusal,
	SshServerAddInput,
	SshServerAddress,
	SshServerColour,
	SshServerId,
	SshServerInstallKeyInput,
	SshServerName,
	SshServerPassword,
	SshServerPasswordInput,
	SshServerPort,
	SshServerProbeInput,
	SshServerRemoveInput,
	SshServerTrustInput,
	SshServerUpdateInput,
	SshServerUser,
	serverFailureKind,
	sshTrouble,
	unreachableReason,
} from "./ssh-servers.js";
import { TerminalTarget } from "./terminal.js";

const ID = "srv-0a1b2c3d";
const FINGERPRINT = `SHA256:${"A".repeat(43)}`;
const accepts = (
	schema: { safeParse(v: unknown): { success: boolean } },
	v: unknown,
) => schema.safeParse(v).success;
const messageOf = (
	schema: {
		safeParse(v: unknown): {
			success: boolean;
			error?: { issues: { message: string }[] };
		};
	},
	v: unknown,
) => schema.safeParse(v).error?.issues[0]?.message;

describe("server ids", () => {
	test("srv- and eight hex digits, and nothing else", () => {
		expect(accepts(SshServerId, ID)).toBe(true);
		for (const not of [
			"srv-0a1b2c3",
			"srv-0a1b2c3d4",
			"srv-0A1B2C3D",
			// a server of Backups has twelve digits: never a terminal target
			"srv-0a1b2c3d4e5f",
			"box-0a1b2c3d",
			"web-02",
			"",
		]) {
			expect([not, accepts(SshServerId, not)]).toEqual([not, false]);
			expect(isServerTarget(not)).toBe(false);
		}
		expect(isServerTarget(ID)).toBe(true);
	});
});

describe("fields", () => {
	test.each(["web-02", "Web server (old)", "a".repeat(40), "Küche"])(
		"the name %j is accepted",
		(name) => {
			expect(accepts(SshServerName, name)).toBe(true);
		},
	);

	test.each(["", "   ", "a".repeat(41), "a\nb", "a\u0000", "a\u001bb"])(
		"the name %j is refused",
		(name) => {
			expect(accepts(SshServerName, name)).toBe(false);
		},
	);

	test.each([
		"192.168.1.50",
		"web-02",
		"bastion.example.com",
		"NAS-01.Example.com",
		"fd00::12",
		"::1",
	])("the address %j is accepted", (address) => {
		expect(accepts(SshServerAddress, address)).toBe(true);
	});

	test.each([
		"",
		"-oProxyCommand=x",
		"web 02",
		"user@web-02",
		"web-02:22",
		"fe80::1%eth0",
		"a'b",
		'a"b',
		"$HOME",
		"a\nb",
		"x".repeat(254),
	])("the address %j is refused, with the sentence", (address) => {
		expect(messageOf(SshServerAddress, address)).toBe(
			"Enter a host name or an IP address (no spaces, no % and not starting with -).",
		);
	});

	test("ports 1 to 65535", () => {
		for (const port of [1, 22, 65_535])
			expect(accepts(SshServerPort, port)).toBe(true);
		for (const port of [0, -1, 65_536, 22.5, "22", null])
			expect(messageOf(SshServerPort, port)).toBe(
				"Enter a port from 1 to 65535.",
			);
	});

	test.each([
		"user",
		"Admin",
		"user.name",
		"_svc",
		"user@example.com",
		"a-b",
		"u".repeat(64),
	])("the user %j is accepted", (user) => {
		expect(accepts(SshServerUser, user)).toBe(true);
	});

	test.each([
		"",
		"-l",
		"@user",
		"a b",
		"a'b",
		"a$b",
		"a\nb",
		"a%h",
		"u".repeat(65),
	])("the user %j is refused, with the sentence", (user) => {
		expect(messageOf(SshServerUser, user)).toBe(
			"Enter the user name on the server: letters, digits, . _ - and @, not starting with -.",
		);
	});

	test("the colours of the boxes", () => {
		expect(accepts(SshServerColour, "teal")).toBe(true);
		expect(accepts(SshServerColour, "black")).toBe(false);
	});

	test.each([
		"x",
		" spaces at both ends ",
		"quo\"te' $HOME \\ `x`",
		"tab\there",
		"ü".repeat(511),
		"a".repeat(1023),
	])("the password %j is accepted", (password) => {
		expect(SshServerPassword.parse(password)).toBe(password);
	});

	test.each([
		"",
		"a\nb",
		"a\rb",
		"a\u0000b",
		"a".repeat(1024),
		// 512 characters of two bytes each
		"ü".repeat(512),
	])("the password %j is refused, with the sentence", (password) => {
		expect(messageOf(SshServerPassword, password)).toBe(
			"A password can have up to 1023 bytes and no line break.",
		);
	});

	test("a refused password is in no message of the schema", () => {
		const password = `pw-PLANTED-7f3a9c${"x".repeat(1100)}`;
		const result = SshServerPasswordInput.safeParse({ id: ID, password });
		expect(result.success).toBe(false);
		expect(JSON.stringify(result.error?.issues)).not.toContain("PLANTED");
		expect(result.error?.message).not.toContain("PLANTED");
	});

	test("the reasons a saved password was refused", () => {
		expect(PasswordRefusal.options).toEqual([
			"password",
			"otp",
			"change",
			"other",
			"not-offered",
			"closed",
			"silent",
		]);
	});
});

describe("inputs", () => {
	const add = {
		name: "web-02",
		address: "192.168.1.50",
		port: 22,
		user: "user",
		trustedFingerprint: FINGERPRINT,
		signIn: { kind: "key", key: { source: "own" } },
	};

	test("add: with a key of its own, a key of the vault, or a password", () => {
		expect(accepts(SshServerAddInput, add)).toBe(true);
		expect(
			accepts(SshServerAddInput, {
				...add,
				jumpId: ID,
				colour: "green",
				group: "Home",
				keep: "neod",
				signIn: { kind: "key", key: { source: "vault", id: "my-key" } },
			}),
		).toBe(true);
		expect(
			accepts(SshServerAddInput, {
				...add,
				signIn: { kind: "password", password: "pw-PLANTED-7f3a9c" },
			}),
		).toBe(true);
	});

	test.each([
		{ signIn: undefined },
		{ signIn: { kind: "password" } },
		{ signIn: { kind: "password", password: "a\nb" } },
		{ signIn: { kind: "key" } },
		{ signIn: { kind: "key", key: { source: "vault" } } },
		{ signIn: { kind: "key", key: { source: "own", privateKey: "x" } } },
		{ trustedFingerprint: "SHA256:short" },
		{ jumpId: "srv-1" },
		{ keep: "tmux" },
		{ password: "beside the sign-in" },
	])("add refuses %j", (over) => {
		expect(accepts(SshServerAddInput, { ...add, ...over })).toBe(false);
	});

	test("probe", () => {
		const probe = { address: "192.168.1.50", port: 22, user: "user" };
		expect(accepts(SshServerProbeInput, probe)).toBe(true);
		expect(accepts(SshServerProbeInput, { ...probe, jumpId: ID })).toBe(true);
		expect(accepts(SshServerProbeInput, { ...probe, address: "-x" })).toBe(
			false,
		);
		expect(accepts(SshServerProbeInput, { ...probe, password: "x" })).toBe(
			false,
		);
	});

	test("update takes everything but the sign-in", () => {
		expect(accepts(SshServerUpdateInput, { id: ID })).toBe(true);
		expect(
			accepts(SshServerUpdateInput, {
				id: ID,
				name: "web-03",
				address: "192.168.1.51",
				port: 2222,
				user: "admin",
				jumpId: null,
				colour: "red",
				group: null,
				keep: "auto",
			}),
		).toBe(true);
		for (const over of [
			{ signIn: { kind: "password", password: "x" } },
			{ password: "x" },
			{ trustedFingerprint: FINGERPRINT },
		])
			expect(accepts(SshServerUpdateInput, { id: ID, ...over })).toBe(false);
	});

	test("trust, key install, password, remove", () => {
		expect(
			accepts(SshServerTrustInput, { id: ID, fingerprint: FINGERPRINT }),
		).toBe(true);
		expect(accepts(SshServerTrustInput, { id: ID, fingerprint: "x" })).toBe(
			false,
		);
		expect(
			accepts(SshServerInstallKeyInput, { id: ID, password: "secret" }),
		).toBe(true);
		expect(accepts(SshServerInstallKeyInput, { id: ID, password: "" })).toBe(
			false,
		);
		expect(
			accepts(SshServerRemoveInput, { id: ID, removeKeyFromServer: false }),
		).toBe(true);
		expect(accepts(SshServerRemoveInput, { id: ID })).toBe(false);
	});
});

describe("elsewhere", () => {
	test("a terminal target of a server has a colour and the name of its jump host", () => {
		const target = TerminalTarget.parse({
			id: ID,
			label: "web-02",
			kind: "server",
			colour: "blue",
			via: "bastion",
		});
		expect([target.colour, target.via]).toEqual(["blue", "bastion"]);
	});

	test("files of a server: never together with a session", () => {
		expect(FilesWhere.parse({ server: ID })).toEqual({ server: ID });
		expect(accepts(FilesWhere, { server: ID, session: "abcdefghij" })).toBe(
			false,
		);
		expect(accepts(FilesWhere, { server: "web-02" })).toBe(false);
	});
});

describe("the reason of a server that was not reached", () => {
	const mark = " cannot be reached: ";

	test.each([
		[
			"The jump host bastion cannot be reached: connection timed out.",
			"the jump host bastion: connection timed out",
		],
		[
			"bastion was reached, but web-02 cannot be reached from it: bastion could not open the connection.",
			"not reachable from the jump host",
		],
		["web-02 (fd00::12:22) cannot be reached: no route.", "no route"],
		// the advice after the reason is not part of it
		[
			"web-02 (192.168.1.50:22) cannot be reached: connection refused. Check that its ssh server is on and listens on its ssh port, and that no ban list (such as fail2ban) refuses this server.",
			"connection refused",
		],
		[
			"The jump host bastion cannot be reached: name not found. Check the address.",
			"the jump host bastion: name not found",
		],
		["web-02 did not answer in time", "did not answer in time"],
		// a name that holds the words: the last ones end a jump host's name, the first ones a server's
		[
			`The jump host a${mark}b cannot be reached: no route.`,
			`the jump host a${mark}b: no route`,
		],
		[
			`a${mark}b (web-02:22) cannot be reached: no route.`,
			`b (web-02:22)${mark}no route`,
		],
		// no jump host's name before the words
		["The jump host cannot be reached: no route.", "no route"],
	])("%j", (text, reason) => {
		expect(unreachableReason(text)).toBe(reason);
		expect(serverFailureKind(text)).toBe("unreachable");
	});

	test.each([
		"web-02 refused neod's key for user. Add the key on the server.",
		"web-02 (web-02:22) cannot be reached: no route",
		"web-02 (web-02:22) cannot be reached: .",
		"The jump host bastion cannot be reached: .",
		"ssh to web-02 failed: exit 1",
		"",
	])("no reason in %j", (text) => {
		expect(unreachableReason(text)).toBeNull();
	});

	test("a long text that repeats the words is read quickly", () => {
		const text = `The jump host ${mark.repeat(20_000)}`;
		const from = performance.now();
		expect(unreachableReason(text)).toBeNull();
		expect(performance.now() - from).toBeLessThan(500);
	});
});

describe("the advice of ssh trouble", () => {
	test("a reset of a connection in use is read from one line", () => {
		const reset = "the connection was reset while in use";
		expect(
			sshTrouble("client_loop: send disconnect: Connection reset by peer")
				?.reason,
		).toBe(reset);
		expect(
			sshTrouble(
				"Read from remote host 192.168.1.50: Connection reset by peer\r\n",
			)?.reason,
		).toBe(reset);
		// the words the other way round, or on two lines, are not ssh's line for it
		for (const said of [
			"Connection reset by 192.168.1.50 port 22, client_loop:",
			"client_loop: send disconnect\nConnection reset by 192.168.1.50 port 22",
		])
			expect(sshTrouble(said)?.reason).toBe("it closed the connection at once");
	});

	// long enough that a pattern which tries every start against the rest of the line does not end within the test's limit
	test("a long line that repeats the start of a reset is read to its end", () => {
		const hostile = "client_loop:".repeat(100_000);
		expect(sshTrouble(hostile)).toBeUndefined();
		expect(sshTrouble(`${hostile} connection reset`)?.reason).toBe(
			"the connection was reset while in use",
		);
	});

	test("a host key type that is gone is not called a cipher problem", () => {
		expect(
			sshTrouble(
				"Unable to negotiate with 192.168.1.50 port 22: no matching host key type found. Their offer: ssh-rsa",
			),
		).toMatchObject({
			reason: "no matching host key type",
			advice: expect.stringMatching(/host keys may have been changed/),
		});
	});

	test("a refused connection names a ban list too, and no port that the sentence may not name", () => {
		const advice = sshTrouble("connect: Connection refused")?.advice;
		expect(advice).toContain("ban list (such as fail2ban)");
		expect(advice).not.toContain("that port");
		expect(sshTrouble("No route to host")?.advice).not.toContain(
			"same network",
		);
	});
});
