// Which question of ssh the saved password answers (design D5b). Pure. The forms are OpenSSH's (`sshconnect2.c`): the password
// method asks `<user>@<host>'s password: ` (`userauth_passwd`), keyboard-interactive shows the server's text as
// `(<user>@<host>) <text>` (`input_userauth_info_req`), and the host is the one ssh was given, in lower case. The server chooses
// the text after that prefix, so only a few exact forms are answered; the prompt never decides whose password is sent.

export type PromptKind = "password" | "otp" | "change" | "other";

export interface PromptHop {
	user: string;
	address: string;
}

const escaped = (text: string): string =>
	text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The server's own text of a keyboard-interactive prompt of this hop; null when the prompt has not ssh's prefix for it. */
function serverText(prompt: string, hop: PromptHop): string | null {
	// the user exactly, the address without case
	const user = `(${hop.user}@`;
	const address = `${hop.address}) `;
	if (!prompt.startsWith(user)) return null;
	const rest = prompt.slice(user.length);
	return rest.slice(0, address.length).toLowerCase() === address.toLowerCase()
		? rest.slice(address.length)
		: null;
}

/** ssh's own prompt of the password method for this hop. */
function ownPrompt(prompt: string, hop: PromptHop): boolean {
	const user = `${hop.user}@`;
	return (
		prompt.startsWith(user) &&
		prompt.slice(user.length).toLowerCase() ===
			`${hop.address.toLowerCase()}'s password: `
	);
}

/** `Password:`, `<user>'s password:`, `Password for <user>:`, case and spaces aside; the user's name exactly. */
function plainQuestion(text: string, user: string): boolean {
	if (/[\r\n]/.test(text)) return false;
	const asked = text.trim().replace(/\s+/g, " ").replace(/ ?:$/, ":");
	const lower = asked.toLowerCase();
	if (lower === "password:") return true;
	if (asked.startsWith(user) && lower.slice(user.length) === "'s password:")
		return true;
	return (
		lower.startsWith("password for ") &&
		asked.slice("password for ".length) === `${user}:`
	);
}

const CHANGE = /\b(old|current|new|retype|expired)\b/;
const CODE =
	/verification code|one[- ]time|\botp\b|passcode|\btoken\b|\bduo\b|authenticator/;

export function classifyPrompt(prompt: string, hop: PromptHop): PromptKind {
	const text = serverText(prompt, hop);
	// the exact forms first: a user may be called `new` or `token`
	if (text === null ? ownPrompt(prompt, hop) : plainQuestion(text, hop.user))
		return "password";
	// the words are looked for in what is asked, not in the account's own name
	const own = new RegExp(`${escaped(hop.user)}@${escaped(hop.address)}`, "gi");
	const words = (text ?? prompt).replace(own, " ").toLowerCase();
	if (CHANGE.test(words) && words.includes("password")) return "change";
	if (CODE.test(words)) return "otp";
	return "other";
}

/** What was asked, for the owner to read: without ssh's prefix, printable, at most 80 characters. */
export function questionOf(prompt: string, hop: PromptHop): string {
	return (serverText(prompt, hop) ?? prompt)
		.trim()
		.replace(/[^\x20-\x7e]/g, "?")
		.slice(0, 80);
}
