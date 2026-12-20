import { connect } from "node:net";
import { UNLOCK_SOCKET } from "./config.js";
import type { OpenRequest, OpenResponse } from "./open.js";

/**
 * One request line to the open socket and its one answer line. The caller (the lock page, the neo-unlock CLI) holds the
 * secret in `req` only for this call; nothing here logs it.
 */
export function sendOpenRequest(
	req: OpenRequest,
	path: string = UNLOCK_SOCKET,
	timeoutMs = 120_000,
): Promise<OpenResponse> {
	return new Promise((resolve, reject) => {
		const s = connect(path);
		let buf = "";
		const timer = setTimeout(() => s.destroy(new Error("timeout")), timeoutMs);
		s.on("connect", () => s.write(`${JSON.stringify(req)}\n`));
		s.on("data", (d) => {
			buf += d.toString("utf8");
			if (buf.length > 4096) s.destroy(new Error("too long"));
		});
		s.on("error", (e) => {
			clearTimeout(timer);
			reject(
				new Error(
					`the unlock socket is not reachable (${(e as NodeJS.ErrnoException).code ?? "error"})`,
				),
			);
		});
		s.on("close", () => {
			clearTimeout(timer);
			try {
				resolve(JSON.parse(buf) as OpenResponse);
			} catch {
				reject(new Error("no answer from the unlock service"));
			}
		});
	});
}
