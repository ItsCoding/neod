/**
 * `crypto.randomUUID` exists only in secure contexts (HTTPS or localhost), and the panel is plain HTTP on the LAN until
 * the owner has set up names and a certificate. `getRandomValues` works everywhere, so fill the gap with a v4 UUID.
 */
export function installRandomUUID(): void {
	if (typeof crypto.randomUUID === "function") return;
	crypto.randomUUID = () => {
		const b = crypto.getRandomValues(new Uint8Array(16));
		b[6] = ((b[6] ?? 0) & 0x0f) | 0x40;
		b[8] = ((b[8] ?? 0) & 0x3f) | 0x80;
		const h = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
		return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
	};
}
