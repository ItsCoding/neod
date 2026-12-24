import { FILES } from "@neo/shared";
import { getCsrfToken } from "@/lib/session";

/** An upload the server refused or that broke off. `code` is the server's files error code (`EXISTS`, `TOO_LARGE`, ...). */
export class UploadError extends Error {
	constructor(
		message: string,
		readonly status: number,
		readonly code?: string,
	) {
		super(message);
		this.name = "UploadError";
	}
}

/** Cloudflare accepts request bodies of about 100 MB; a bigger file only gets through on the LAN or over Tailscale. */
const CLOUDFLARE_BODY_LIMIT = 100_000_000;
const LOCAL_NAME = /(^localhost$|\.(ts\.net|local|lan|internal|home\.arpa)$)/;

/** True when the page was opened by a public name (https, not an address, not a LAN or Tailscale name): it may be a tunnel. */
export function maybeViaTunnel(
	location: Pick<Location, "protocol" | "hostname">,
) {
	const host = location.hostname;
	return (
		location.protocol === "https:" &&
		host.includes(".") &&
		!/^[\d.]+$/.test(host) &&
		!host.includes(":") &&
		!LOCAL_NAME.test(host)
	);
}

/** What to add to a failed upload when its size and the address suggest the Cloudflare body limit. */
export function tunnelHint(size: number, status: number): string {
	if (size < CLOUDFLARE_BODY_LIMIT * 0.95) return "";
	if (status !== 0 && status !== 413) return "";
	if (status === 0 && !maybeViaTunnel(window.location)) return "";
	return " A Cloudflare tunnel accepts about 100 MB per request: open neod by its LAN or Tailscale address to upload larger files.";
}

/**
 * `PUT /api/files/upload`: the file is the body, streamed by the browser, with progress. Resolves when the file is in
 * place on the host. Aborting the signal stops the transfer; the host removes what it had received.
 */
export function sendUpload(input: {
	dir: string;
	name: string;
	overwrite: boolean;
	file: Blob;
	/** What names a place that is not this server: a machine, a saved server, or a session on one and this device. */
	where?: {
		session?: string;
		device?: string;
		server?: string;
		machine?: string;
	};
	onProgress?: (loaded: number) => void;
	signal?: AbortSignal;
}): Promise<void> {
	return new Promise((resolve, reject) => {
		const xhr = new XMLHttpRequest();
		const query = new URLSearchParams({
			dir: input.dir,
			name: input.name,
			overwrite: input.overwrite ? "1" : "0",
		});
		if (input.where?.session) query.set("session", input.where.session);
		if (input.where?.device) query.set("device", input.where.device);
		if (input.where?.server) query.set("server", input.where.server);
		if (input.where?.machine) query.set("machine", input.where.machine);
		xhr.open("PUT", `${FILES.UPLOAD_PATH}?${query}`);
		xhr.setRequestHeader("content-type", "application/octet-stream");
		const token = getCsrfToken();
		if (token) xhr.setRequestHeader("x-neo-csrf", token);
		xhr.upload.onprogress = (event) => input.onProgress?.(event.loaded);
		xhr.onload = () => {
			if (xhr.status >= 200 && xhr.status < 300) return resolve();
			let body: { error?: string; code?: string } = {};
			try {
				body = JSON.parse(xhr.responseText);
			} catch {
				// Not JSON (a proxy's page): the status says enough.
			}
			reject(
				new UploadError(
					(body.error ?? `The upload failed (${xhr.status})`) +
						tunnelHint(input.file.size, xhr.status),
					xhr.status,
					body.code,
				),
			);
		};
		xhr.onerror = () =>
			reject(
				new UploadError(
					`The connection broke off.${tunnelHint(input.file.size, 0)}`,
					0,
				),
			);
		xhr.onabort = () => reject(new UploadError("Cancelled", 0, "ABORTED"));
		const abort = () => xhr.abort();
		if (input.signal?.aborted)
			return reject(new UploadError("Cancelled", 0, "ABORTED"));
		input.signal?.addEventListener("abort", abort, { once: true });
		xhr.onloadend = () => input.signal?.removeEventListener("abort", abort);
		xhr.send(input.file);
	});
}
