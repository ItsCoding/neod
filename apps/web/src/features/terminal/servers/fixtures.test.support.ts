import type { SshServerView } from "@neo/shared";

export const NOW = Date.UTC(2026, 11, 23, 12, 0, 0);

const KEY = {
	kind: "key",
	source: "own",
	fingerprint: "SHA256:keykeykeykeykeykeykeykeykeykeykeykeykeykey1",
	publicLine: "restrict,pty ssh-ed25519 AAAAC3NzaC1 neod-srv-00000001",
	installedAt: NOW - 3_600_000,
} as const;

/** A saved server with a key that was reached two minutes ago; `over` changes what a test is about. */
export const server = (over: Partial<SshServerView> = {}): SshServerView => ({
	id: "srv-00000001",
	name: "web-02",
	address: "192.168.1.50",
	port: 22,
	user: "user",
	jumpId: null,
	colour: "blue",
	group: null,
	hostKey: {
		type: "ED25519",
		fingerprint: "SHA256:hosthosthosthosthosthosthosthosthosthost001",
		trustedAt: NOW - 86_400_000,
	},
	signIn: { ...KEY },
	refused: null,
	keep: "auto",
	tmux: true,
	last: { at: NOW - 120_000, ok: true },
	usedAsJumpBy: [],
	sessions: 0,
	...over,
});

export const keySignIn = (
	over: Partial<Extract<SshServerView["signIn"], { kind: "key" }>> = {},
): SshServerView["signIn"] => ({ ...KEY, ...over });

export const passwordSignIn = (
	savedAt: number | null = NOW - 86_400_000,
): SshServerView["signIn"] => ({ kind: "password", savedAt });

export const bastion = (over: Partial<SshServerView> = {}): SshServerView =>
	server({
		id: "srv-000000b0",
		name: "bastion",
		address: "bastion.example.com",
		user: "jumper",
		colour: "gray",
		usedAsJumpBy: ["srv-00000001"],
		...over,
	});
