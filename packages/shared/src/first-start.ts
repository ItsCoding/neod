import { z } from "zod";
import { EpochMs } from "./terminal.js";

/**
 * How far the first start of a machine is that neod set up: a new system that gets its name and user (`first`), or a copy that gets a
 * name, a machine ID and SSH host keys of its own (`identity`).
 */
export const FirstStart = z.object({
	kind: z.enum(["first", "identity"]),
	/** Who does it in the machine: cloud-init with the CD neod made, neod's script through the guest agent, or the owner. */
	way: z.enum(["cloud-init", "agent", "by-hand"]),
	state: z.enum([
		/** The machine has not started yet, or is at it. */
		"waiting",
		/** The machine had everything it needs, but could not tell that it is done. */
		"given",
		"confirmed",
		/** The owner has to run `commands` in the machine. */
		"by-hand",
		"failed",
	]),
	/** What the machine is a copy of (`identity`). */
	source: z.string().nullable(),
	/** The name to sign in with that the owner gave a new system (`first`). The key and the password are kept nowhere. */
	user: z.string().nullable(),
	givenAt: EpochMs.nullable(),
	doneAt: EpochMs.nullable(),
	/** Why it failed or cannot be done, for the owner. */
	reason: z.string().nullable(),
	/** What to run in the machine when the owner has to do it. */
	commands: z.array(z.string()),
});
export type FirstStart = z.infer<typeof FirstStart>;

/** The user a new system gets. Never root: cloud images keep root locked, and sudo is what the owner uses. */
export const FirstStartUser = z
	.string()
	.regex(
		/^[a-z_][a-z0-9_-]{0,31}$/,
		"a-z, 0-9, _ and -, not starting with a digit or -",
	)
	.refine((name) => name !== "root", { message: "not root" });
export type FirstStartUser = z.infer<typeof FirstStartUser>;

const KEY_TYPES = new Set([
	"ssh-ed25519",
	"ssh-rsa",
	"ecdsa-sha2-nistp256",
	"ecdsa-sha2-nistp384",
	"ecdsa-sha2-nistp521",
	"sk-ssh-ed25519@openssh.com",
	"sk-ecdsa-sha2-nistp256@openssh.com",
]);

/** Whether the base64 part of a key line is a key of the type the line names (every key begins with its own type). */
function isKeyOf(type: string, base64: string): boolean {
	if (!/^[A-Za-z0-9+/]{16,8192}={0,2}$/.test(base64)) return false;
	let bytes: string;
	try {
		bytes = atob(base64);
	} catch {
		return false;
	}
	const length = [0, 1, 2, 3].reduce(
		(sum, i) => sum * 256 + bytes.charCodeAt(i),
		0,
	);
	return length === type.length && bytes.slice(4, 4 + length) === type;
}

/**
 * One public key as `ssh-keygen` prints it: type, key and maybe a comment, on one line. No options before the type (they could say what a
 * sign-in runs), nothing else.
 */
export const SshPublicKey = z
	.string()
	.trim()
	.max(8400)
	.refine(
		(line) => {
			const [type = "", key = "", ...comment] = line.split(" ");
			return (
				KEY_TYPES.has(type) &&
				isKeyOf(type, key) &&
				/^[\x20-\x7e]{0,200}$/.test(comment.join(" "))
			);
		},
		{ message: "this is not a public SSH key" },
	);
export type SshPublicKey = z.infer<typeof SshPublicKey>;

export const FirstStartPassword = z
	.string()
	.min(8)
	.max(128)
	.refine((text) => !/\p{Cc}/u.test(text), {
		message: "must not contain control characters",
	})
	// `openssl passwd` cuts a longer one without a word, and the password as typed would not sign in
	.refine((text) => new TextEncoder().encode(text).length <= 256, {
		message: "must not be longer than 256 bytes",
	});

/**
 * What a new system is given at its first start. The password goes to the server once and is hashed there at once; nobody keeps it. A tool
 * (the Assistant, MCP) has no password to give: it uses `FirstStartKeyInput`.
 */
export const FirstStartKeyInput = z.strictObject({
	user: FirstStartUser,
	sshKey: SshPublicKey,
	/** Installs the QEMU guest agent at the first start (from the system's own package servers). */
	guestAgent: z.boolean().default(true),
});
export type FirstStartKeyInput = z.infer<typeof FirstStartKeyInput>;

export const FirstStartInput = FirstStartKeyInput.extend({
	sshKey: SshPublicKey.optional(),
	password: FirstStartPassword.optional(),
}).refine(
	(input) => input.sshKey !== undefined || input.password !== undefined,
	{
		message: "an SSH key or a password is needed",
	},
);
export type FirstStartInput = z.infer<typeof FirstStartInput>;
