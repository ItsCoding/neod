import {
	hostKeyChangedText,
	PasswordRefusal,
	passwordRefusalText,
} from "@neo/shared";
import { describe, expect, test } from "vitest";
import {
	bastion,
	keySignIn,
	NOW,
	passwordSignIn,
	server,
} from "./fixtures.test.support";
import { serverState } from "./server-state";

const of = (s: ReturnType<typeof server>, ...others: (typeof s)[]) =>
	serverState(s, [s, ...others], NOW);

const failed = (text: string) => ({ at: NOW - 60_000, ok: false, text });

const LINES: Record<PasswordRefusal, string> = {
	password: "Saved password refused: not signed in",
	otp: "Asks for a one-time code: not signed in",
	change: "Password expired: not signed in",
	other: "Asks a question at login: not signed in",
	"not-offered": "Takes no passwords: not signed in",
	closed: "Login not confirmed: not signed in",
	silent: "No answer at login: not signed in",
};

const SIGN_INS = { key: keySignIn(), password: passwordSignIn() };

describe("a saved password that neod does not try", () => {
	const cases = PasswordRefusal.options.flatMap((reason) =>
		(["key", "password"] as const).flatMap((kind) =>
			(["dest", "jump"] as const)
				// a key server has no password of its own to refuse
				.filter((by) => by === "jump" || kind === "password")
				.map((by) => [reason, kind, by] as const),
		),
	);

	test.each(cases)("%s, signing in with a %s, by %s", (reason, kind, by) => {
		const jump = bastion({
			signIn: passwordSignIn(),
			refused: by === "jump" ? { at: NOW - 60_000, reason, by: "dest" } : null,
		});
		const view = server({
			signIn: SIGN_INS[kind],
			jumpId: jump.id,
			refused: { at: NOW - 60_000, reason, by },
			// whatever the last try came to, the mark is what is said
			last: failed("web-02 (192.168.1.50:22) cannot be reached: x."),
		});
		const state = of(view, jump);
		expect(state).toMatchObject({
			condition: "refused",
			dot: "error",
			blocked: true,
			line: by === "jump" ? `bastion: ${LINES[reason]}` : LINES[reason],
			text:
				by === "jump"
					? passwordRefusalText(reason, "bastion", "jumper")
					: passwordRefusalText(reason, "web-02", "user"),
			subject: by === "jump" ? jump.id : view.id,
			row: ["enter-password", "retry-password"],
		});
	});
});

describe("what a server's row says", () => {
	test("reached, with how long ago", () => {
		expect(of(server())).toMatchObject({
			condition: "reached",
			dot: "running",
			line: "Reached 2 min ago",
			text: null,
			blocked: false,
			row: ["open", "files"],
		});
	});

	test("never used", () => {
		expect(of(server({ last: null }))).toMatchObject({
			condition: "unused",
			dot: "neutral",
			line: "Not used yet",
			row: ["open", "files"],
		});
	});

	test.each([
		[
			"web-02 (192.168.1.50:22) cannot be reached: connection timed out.",
			"connection timed out",
		],
		["web-02 did not answer in time", "did not answer in time"],
		[
			"The jump host bastion cannot be reached: connection refused.",
			"the jump host bastion: connection refused",
		],
	])("not reachable: %s", (text, reason) => {
		const state = of(server({ last: failed(text) }));
		expect(state).toMatchObject({
			condition: "unreachable",
			dot: "error",
			text,
			blocked: false,
			row: ["open", "files"],
		});
		expect(state.line).toMatch(
			new RegExp(`^Not reachable since .+: ${reason}$`),
		);
	});

	test("a changed host key blocks and asks to be reviewed", () => {
		const text = hostKeyChangedText("web-02");
		expect(of(server({ last: failed(text) }))).toMatchObject({
			condition: "host-key-changed",
			dot: "error",
			line: "Host key changed: not connected",
			text,
			blocked: true,
			subject: "srv-00000001",
			row: ["review-host-key"],
		});
	});

	test("a changed host key of the jump host is the jump host's to review", () => {
		const jump = bastion();
		const state = of(
			server({
				jumpId: jump.id,
				last: failed(hostKeyChangedText("bastion")),
			}),
			jump,
		);
		expect(state).toMatchObject({
			condition: "host-key-changed",
			subject: jump.id,
		});
	});

	// The date is the first failure's, the sentence the newest one's: web-02 failing since 09:00, the key of bastion trusted at
	// 10:00, another key of bastion met at 11:00. What neod says is shown; trusting a key clears it on the server.
	test("a changed key of the jump host is said however long the server has been failing", () => {
		const jump = bastion({
			hostKey: {
				type: "ED25519",
				fingerprint: "SHA256:newnew",
				trustedAt: NOW - 7_200_000,
			},
		});
		const view = server({
			jumpId: jump.id,
			last: {
				at: NOW - 10_800_000,
				ok: false,
				text: hostKeyChangedText("bastion"),
			},
		});
		expect(of(view, jump)).toMatchObject({
			condition: "host-key-changed",
			blocked: true,
			subject: jump.id,
		});
	});

	test("no trusted host key: its own, or the jump host's", () => {
		expect(of(server({ hostKey: null }))).toMatchObject({
			condition: "host-key-untrusted",
			line: "Host key not trusted yet",
			text: "Trust web-02's host key first (Servers › web-02).",
			blocked: true,
			row: ["review-host-key"],
		});
		const jump = bastion({ hostKey: null });
		expect(of(server({ jumpId: jump.id }), jump)).toMatchObject({
			condition: "host-key-untrusted",
			line: "bastion: Host key not trusted yet",
			text: "Trust bastion's host key first (Servers › bastion).",
			subject: jump.id,
		});
	});

	test("no saved password", () => {
		expect(of(server({ signIn: passwordSignIn(null) }))).toMatchObject({
			condition: "not-signed-in",
			dot: "warn",
			line: "Not signed in",
			text: "neod is not signed in to web-02. Enter the password or set up a key (Servers › web-02 › Sign-in).",
			blocked: true,
			row: ["enter-password"],
		});
	});

	test("the chosen key of Security & keys is gone", () => {
		const signIn = keySignIn({
			source: "vault",
			fingerprint: null,
			publicLine: null,
		});
		expect(of(server({ signIn }))).toMatchObject({
			condition: "key-gone",
			line: "The chosen key is gone: not signed in",
			text: "The key chosen for web-02 is gone. Choose another in Servers › web-02 › Sign-in.",
			blocked: true,
			row: ["choose-key"],
		});
	});

	test("neod's key is not on the server yet", () => {
		const signIn = keySignIn({ installedAt: null });
		for (const last of [
			null,
			failed(
				"web-02 refused neod's key for user. Add the key on the server (Servers › web-02 › Sign-in) or set it up with the password.",
			),
		])
			expect(of(server({ signIn, last }))).toMatchObject({
				condition: "key-missing",
				dot: "warn",
				line: "neod's key is not on the server yet",
				blocked: false,
				row: ["set-up-key"],
			});
		// a key that was already there signs in, installed by neod or not
		expect(of(server({ signIn })).condition).toBe("reached");
	});

	test.each([
		"web-02 refused neod's key for user. Add the key on the server (Servers › web-02 › Sign-in) or set it up with the password.",
		"web-02 does not accept keys for user, only a password. Sign in with a saved password, or enable public key login on the server (PubkeyAuthentication yes) and set up neod's key.",
	])("a key that was refused: %s", (text) => {
		expect(of(server({ last: failed(text) }))).toMatchObject({
			condition: "key-refused",
			dot: "error",
			line: "neod's key was refused",
			text,
			row: ["set-up-key", "open"],
		});
	});

	test("another failure is told as it is", () => {
		expect(of(server({ last: failed("Something else.") }))).toMatchObject({
			condition: "failed",
			dot: "error",
			text: "Something else.",
			row: ["open", "files"],
		});
	});
});
