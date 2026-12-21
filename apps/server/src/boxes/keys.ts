import {
	createHash,
	createHmac,
	randomBytes,
	timingSafeEqual,
} from "node:crypto";
import {
	type BoxCheck,
	type BoxReady,
	boxCheckMessage,
	boxReadyMessage,
} from "@neo/shared";
import { generateEd25519 } from "../secrets/sshkey.js";
import type { SecretStore } from "../secrets/store.js";

// The keys and the secret of an adoption. Box 1 makes two key pairs for each box: the control key (the agent) and the terminal
// key (a shell). Private keys live only in the secret store, under `box/<id>/ssh` and `box/<id>/terminal`; the public halves go
// into the setup script. The secret of an adoption is 32 random bytes shown once inside the command; only its SHA-256 is stored.

export const controlKeyName = (id: string): string => `box/${id}/ssh`;
export const terminalKeyName = (id: string): string => `box/${id}/terminal`;

/** `ssh-ed25519 AAAA...` without the comment: the installer's key file takes no more. */
export const plainPublicKey = (publicKey: string): string =>
	publicKey.split(" ").slice(0, 2).join(" ");

export interface BoxKeys {
	control: { privateKey: string; publicKey: string };
	terminal: { privateKey: string; publicKey: string };
}

export function makeBoxKeys(): BoxKeys {
	const control = generateEd25519("neo-agent");
	const terminal = generateEd25519("neo-terminal");
	return {
		control: {
			privateKey: control.privateKey,
			publicKey: plainPublicKey(control.publicKey),
		},
		terminal: {
			privateKey: terminal.privateKey,
			publicKey: plainPublicKey(terminal.publicKey),
		},
	};
}

export function saveBoxKeys(
	secrets: SecretStore,
	id: string,
	keys: BoxKeys,
): void {
	secrets.put(controlKeyName(id), keys.control.privateKey);
	secrets.put(terminalKeyName(id), keys.terminal.privateKey);
}

export function deleteBoxKeys(secrets: SecretStore, id: string): void {
	secrets.delete(controlKeyName(id));
	secrets.delete(terminalKeyName(id));
}

/** The control key of a box, for the transport of its connection; null when it is not there. */
export function loadControlKey(
	secrets: SecretStore,
	id: string,
): string | null {
	return secrets.get(controlKeyName(id))?.reveal() ?? null;
}

/** A fresh secret: 64 hex digits. */
export const newAdoptionSecret = (): string => randomBytes(32).toString("hex");

/** What box 1 stores of a secret, and what the script derives from it: SHA-256 of the 64 digits as text, hex. */
export const hashSecret = (secret: string): string =>
	createHash("sha256").update(secret).digest("hex");

/**
 * The HMAC that proves the box knew the secret. It is keyed with the stored hash (hex text), because box 1 keeps nothing but the
 * hash; whoever can read the hash can read the whole database. The script computes the same with `openssl dgst -sha256 -hmac`.
 */
export const readyHmac = (
	secretHash: string,
	ready: Pick<BoxReady, "machineId" | "port" | "hostKey">,
): string =>
	createHmac("sha256", secretHash).update(boxReadyMessage(ready)).digest("hex");

/** The proof of the pre-flight `check`: the same key as `readyHmac`, over a message of its own. */
export const checkHmac = (
	secretHash: string,
	check: Pick<BoxCheck, "machineId">,
): string =>
	createHmac("sha256", secretHash).update(boxCheckMessage(check)).digest("hex");

/** Constant-time comparison of two hex HMACs. */
export function hmacMatches(expected: string, given: string): boolean {
	const a = Buffer.from(expected, "utf8");
	const b = Buffer.from(given, "utf8");
	return a.length === b.length && timingSafeEqual(a, b);
}

/** The id of an adoption and of the box it makes: `box-` and 8 hex digits. */
export const newBoxId = (): string => `box-${randomBytes(4).toString("hex")}`;
