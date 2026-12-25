import { parseRecoveryKey } from "../statelock/recovery.js";

// The rules of the password that the owner chooses for the in-place encryption (docs/encrypt-in-place.md), the same as `conv_ask_new_password` of
// install/tools/state-lock/common.sh: 12 to 512 characters (UTF-16 units, as the lock page counts them), at most 900 bytes as the page and the socket
// carry it (UTF-8 with the JSON escapes), Unicode normal form C (no path normalises what is typed later). Two more, because the password reaches
// `cryptsetup` as one line on a shell's stdin: no control characters (a newline would cut it), and not the form of a recovery key (the unlock would
// read it as one and send the 56 characters instead). The page, the console, the ssh menu and the opener all ask this one function. Node built-ins and
// preboot files only.

export const NEW_PASSWORD_MIN = 12;
export const NEW_PASSWORD_MAX = 512;
export const NEW_PASSWORD_MAX_BYTES = 900;

export type NewPasswordProblem =
	| "too-short"
	| "too-long"
	| "too-many-bytes"
	| "control-characters"
	| "not-nfc"
	| "recovery-key-form";

/** The first rule that a password breaks, or null. */
export function checkNewPassword(pw: string): NewPasswordProblem | null {
	if (pw.length < NEW_PASSWORD_MIN) return "too-short";
	if (pw.length > NEW_PASSWORD_MAX) return "too-long";
	// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this rule is about
	if (/[\u0000-\u001f\u007f]/.test(pw)) return "control-characters";
	if (Buffer.byteLength(JSON.stringify(pw)) - 2 > NEW_PASSWORD_MAX_BYTES)
		return "too-many-bytes";
	if (pw.normalize("NFC") !== pw) return "not-nfc";
	if (parseRecoveryKey(pw) !== null) return "recovery-key-form";
	return null;
}

/** What the person at the page, the console or ssh is told. Never the password. */
export function newPasswordProblemText(p: NewPasswordProblem): string {
	switch (p) {
		case "too-short":
			return `The password needs at least ${NEW_PASSWORD_MIN} characters.`;
		case "too-long":
			return `The password may have at most ${NEW_PASSWORD_MAX} characters.`;
		case "too-many-bytes":
			return `The password takes more than ${NEW_PASSWORD_MAX_BYTES} bytes (a quote or a backslash counts twice, and so does every character outside plain ASCII). Use a shorter one.`;
		case "control-characters":
			return "The password may not contain control characters.";
		case "not-nfc":
			return "The password is not in Unicode normal form C (an accented letter typed as a base letter plus a mark). Type the letters as single characters, or use another password.";
		case "recovery-key-form":
			return "That password has the form of a recovery key. Choose another one.";
	}
}
