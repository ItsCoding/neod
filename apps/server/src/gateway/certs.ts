import { connect } from "node:tls";
import { plainLine } from "@neo/shared";

export interface CertProbe {
	/** The issuer's common name (or organisation), one line. */
	issuer: string;
	notAfter: number;
	/** The DNS names the certificate covers. */
	sans: string[];
}

export interface ProbeOptions {
	/** Verify the chain against this CA (PEM) and the name, and answer null if it does not hold. Without it the
	 * certificate that is served is reported as it is: this is a status probe against the host's own address. */
	ca?: string;
	port?: number;
	timeoutMs?: number;
}

/**
 * What certificate a TLS listener serves for a name: connects to `address` with the SNI `servername` and reads the
 * certificate of the handshake. Null when there is no handshake (no certificate yet: strict SNI makes Caddy refuse a name
 * it has no certificate for), or the chain does not verify when a CA is given.
 */
export function probeCertificate(
	address: string,
	servername: string,
	opts: ProbeOptions = {},
): Promise<CertProbe | null> {
	return new Promise((resolve) => {
		const socket = connect({
			host: address,
			port: opts.port ?? 443,
			servername,
			rejectUnauthorized: opts.ca !== undefined,
			...(opts.ca === undefined ? {} : { ca: opts.ca }),
			timeout: opts.timeoutMs ?? 5_000,
			// the probe is about the certificate; no protocol after the handshake
			ALPNProtocols: [],
		});
		let done = false;
		const finish = (value: CertProbe | null) => {
			if (done) return;
			done = true;
			socket.destroy();
			resolve(value);
		};
		socket.once("secureConnect", () => {
			const cert = socket.getPeerCertificate();
			if (!cert || !cert.valid_to) return finish(null);
			const sans = (cert.subjectaltname ?? "")
				.split(",")
				.map((part) => part.trim())
				.filter((part) => part.startsWith("DNS:"))
				.map((part) => plainLine(part.slice(4)));
			const issuer = Array.isArray(cert.issuer?.CN)
				? cert.issuer.CN[0]
				: (cert.issuer?.CN ?? cert.issuer?.O ?? "unknown");
			finish({
				issuer: plainLine(String(issuer)),
				notAfter: Date.parse(cert.valid_to),
				sans,
			});
		});
		socket.once("error", () => finish(null));
		socket.once("timeout", () => finish(null));
	});
}

/** True when a certificate covers `name`: an exact SAN, or a wildcard SAN for exactly one more label. */
export function coversName(sans: string[], name: string): boolean {
	return sans.some((san) => {
		if (san === name) return true;
		if (!san.startsWith("*.")) return false;
		const rest = san.slice(2);
		const dot = name.indexOf(".");
		return dot > 0 && name.slice(dot + 1) === rest;
	});
}
