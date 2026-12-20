/**
 * A hint, not a check: whether the text looks like a network (`10.9.0.0/16`, `fd00::/64`). The server decides what it accepts
 * (and refuses ranges so wide that most of the Internet would count as the LAN).
 */
export function isNetworkRange(text: string): boolean {
	const m = /^([0-9a-fA-F:.]+)\/(\d{1,3})$/.exec(text);
	if (!m) return false;
	const [, address = "", prefixText = ""] = m;
	const prefix = Number(prefixText);
	if (address.includes(":")) {
		return (
			prefix <= 128 &&
			/^[0-9a-fA-F:]+$/.test(address) &&
			address.split("::").length <= 2 &&
			address.split(":").length <= 9
		);
	}
	const parts = address.split(".");
	return (
		prefix <= 32 &&
		parts.length === 4 &&
		parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255)
	);
}
