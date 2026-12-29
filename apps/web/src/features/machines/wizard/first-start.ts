import {
	type CreateMachineInput,
	FirstStartPassword,
	FirstStartUser,
	type IsoImage,
	type OsFamily,
	SshPublicKey,
} from "@neo/shared";
import type { WizardState } from "@/features/machines/wizard/state";

// What the owner gives a new system for its first start. The password is not in the wizard's state: the wizard holds it apart, sends it
// once and forgets it.

/** A key neod keeps, as the wizard offers it. */
export type KnownKey = { name: string; publicKey: string; isDefault: boolean };

/** The choice "paste a key" and the choice "no key" of the key list; a name of a key never has a colon. */
export const PASTE = ":paste";
export const NO_KEY = ":none";

/** The key list's choice: what the owner picked, else neod's default key, else a key to paste. */
export function keyChoice(
	state: Pick<WizardState, "keyFrom">,
	keys: readonly KnownKey[],
): string {
	const { keyFrom } = state;
	if (keyFrom === PASTE || keyFrom === NO_KEY) return keyFrom;
	const known = keys.find((k) => k.name === keyFrom);
	return (known ?? keys.find((k) => k.isDefault) ?? keys[0])?.name ?? PASTE;
}

/** The public key that is given, empty for none. */
export function chosenKey(
	state: Pick<WizardState, "keyFrom" | "pastedKey">,
	keys: readonly KnownKey[],
): string {
	const choice = keyChoice(state, keys);
	if (choice === NO_KEY) return "";
	if (choice === PASTE) return state.pastedKey.trim();
	return keys.find((k) => k.name === choice)?.publicKey.trim() ?? "";
}

/** Whether the new system gets a user: a ready system always; an image when the owner says so, one of a ready system by itself. */
export const givesUser = (
	state: Pick<WizardState, "source" | "os" | "withUser">,
	image: IsoImage | undefined,
): boolean =>
	state.source === "ready" ||
	(state.source === "import" &&
		state.os === "linux" &&
		(state.withUser ?? image?.origin?.kind === "ready"));

/** Whether a copy gets an identity of its own when the owner said nothing: as the server decides it. */
export const ownIdentityByDefault = (family: OsFamily | undefined): boolean =>
	family === "linux";

export function userError(user: string): string | null {
	if (user === "root")
		return "root is not possible: these systems keep it locked. Your user can do everything with sudo.";
	return FirstStartUser.safeParse(user).success
		? null
		: "Use lowercase letters, digits, dashes and underscores, 32 at most. It starts with a letter.";
}

export function keyError(key: string): string | null {
	if (/PRIVATE KEY/.test(key))
		return "That is a private key. Keep it to yourself, and paste the line of the file that ends in .pub.";
	return SshPublicKey.safeParse(key).success
		? null
		: "That is not a public SSH key. It is one line and starts with ssh-ed25519 or ssh-rsa, for example.";
}

export function passwordError(password: string): string | null {
	if (password.length < 8) return "Use at least 8 characters.";
	return FirstStartPassword.safeParse(password).success
		? null
		: "This password is too long, or has a character that cannot be typed.";
}

/** Said when a job that failed took the password with it. */
export const PASSWORD_AGAIN = "Type the password again";

/** Why the step may not be left yet, or null. `passwordLost`: there was a password, and the owner has not said to go on without it. */
export function firstStartError(
	state: Pick<WizardState, "user" | "keyFrom" | "pastedKey">,
	keys: readonly KnownKey[],
	password: string,
	passwordLost = false,
): string | null {
	if (state.user === "") return "Enter the name to sign in with.";
	const user = userError(state.user);
	if (user) return user;
	const key = chosenKey(state, keys);
	if (key) {
		const problem = keyError(key);
		if (problem) return problem;
	}
	if (password) return passwordError(password);
	if (passwordLost)
		return `${PASSWORD_AGAIN}${key ? ", or use only the key" : ""}.`;
	return key
		? null
		: "Choose an SSH key or set a password. Without one nobody can sign in.";
}

/** How the owner will sign in, in words: it depends on what is given. */
export function signInText(user: string, key: boolean, password: boolean) {
	const who = user || "The user";
	if (key && password)
		return `${who} signs in over SSH with the key. The password is for the console and for sudo.`;
	if (key)
		return `${who} signs in over SSH with the key, and sudo asks for no password. The console has no sign-in without a password.`;
	if (password)
		return `${who} signs in at the console and over SSH with the password, and sudo asks for it.`;
	return "Without a key and without a password nobody can sign in.";
}

/** The part of `machines.create` for the first start. */
export function firstStartInput(
	state: Pick<WizardState, "user" | "keyFrom" | "pastedKey" | "guestAgent">,
	keys: readonly KnownKey[],
	password: string,
): NonNullable<CreateMachineInput["firstStart"]> {
	const sshKey = chosenKey(state, keys);
	return {
		user: state.user,
		...(sshKey ? { sshKey } : {}),
		...(password ? { password } : {}),
		guestAgent: state.guestAgent,
	};
}
