import { z } from "zod";
import { ResourceName } from "./ids.js";

const EpochMs = z.number().int().nonnegative();
const noControl = (value: string) => !/\p{Cc}/u.test(value);

export const SshKeyType = z.enum(["ed25519", "rsa", "ecdsa"]);
export type SshKeyType = z.infer<typeof SshKeyType>;

/** The public side of a vault key. The private key never leaves the server. */
export const SshKeyInfo = z.object({
	name: ResourceName,
	type: SshKeyType,
	/** OpenSSH style: `SHA256:` and 43 base64 characters. */
	fingerprint: z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/),
	publicKey: z.string().min(1),
	comment: z.string(),
	isDefault: z.boolean(),
	createdAt: EpochMs,
	lastUsedAt: EpochMs.nullable(),
});
export type SshKeyInfo = z.infer<typeof SshKeyInfo>;

export const KnownHost = z.object({
	host: z.string().min(1),
	port: z.number().int().min(1).max(65_535),
	keyType: z.string().min(1),
	fingerprint: z.string().min(1),
	firstSeenAt: EpochMs,
});
export type KnownHost = z.infer<typeof KnownHost>;

const Comment = z.string().max(200).refine(noControl, {
	message: "must not contain control characters",
});

export const GenerateKeyInput = z.object({
	name: ResourceName,
	comment: Comment.optional(),
});
export type GenerateKeyInput = z.infer<typeof GenerateKeyInput>;

/** OpenSSH or PKCS8 PEM. Sent once, never returned; the passphrase is never stored. */
export const ImportKeyInput = z.object({
	name: ResourceName,
	privateKey: z.string().min(1).max(65_536),
	passphrase: z.string().max(1024).optional(),
});
export type ImportKeyInput = z.infer<typeof ImportKeyInput>;

/** Input of `sshKeys.delete`, `.setDefault` and `.publicKey`. */
export const KeyNameInput = z.object({ name: ResourceName });
export type KeyNameInput = z.infer<typeof KeyNameInput>;

export const RemoveKnownHostInput = z.object({
	host: z
		.string()
		.min(1)
		.max(255)
		.regex(/^[^\s\p{Cc}]+$/u),
	port: KnownHost.shape.port,
});
export type RemoveKnownHostInput = z.infer<typeof RemoveKnownHostInput>;
