// Whether a failed request to the model can have arrived. It is counted against the month unless it surely did not: a
// request that never left this machine costs nothing, and where that cannot be told it stays counted.

/** No connection, or none whose other end could be trusted: the request was not sent over it. */
const UNSENT = new Set([
	// no connection
	"ECONNREFUSED",
	"ENOTFOUND",
	"EAI_AGAIN",
	"ENETUNREACH",
	"EHOSTUNREACH",
	"EADDRNOTAVAIL",
	"UND_ERR_CONNECT_TIMEOUT",
	// the handshake
	"ERR_TLS_HANDSHAKE_TIMEOUT",
	"ERR_TLS_CERT_ALTNAME_INVALID",
	"ERR_SSL_WRONG_VERSION_NUMBER",
	"ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION",
	"ERR_SSL_SSLV3_ALERT_HANDSHAKE_FAILURE",
	// the certificate
	"CERT_HAS_EXPIRED",
	"CERT_NOT_YET_VALID",
	"CERT_REVOKED",
	"CERT_REJECTED",
	"CERT_UNTRUSTED",
	"CERT_SIGNATURE_FAILURE",
	"CERT_CHAIN_TOO_LONG",
	"DEPTH_ZERO_SELF_SIGNED_CERT",
	"SELF_SIGNED_CERT_IN_CHAIN",
	"UNABLE_TO_VERIFY_LEAF_SIGNATURE",
	"UNABLE_TO_GET_ISSUER_CERT",
	"UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
	"HOSTNAME_MISMATCH",
	"INVALID_CA",
	"INVALID_PURPOSE",
]);
/** A hang-up while the handshake was still going has the code of any hang-up, and these words. */
const BEFORE_TLS = "before secure TLS connection was established";

/** `error`: what `fetch` threw. */
export function neverSent(error: unknown): boolean {
	const cause = (
		error as { cause?: { code?: string; message?: string } } | null
	)?.cause;
	return (
		UNSENT.has(cause?.code ?? "") || (cause?.message ?? "").includes(BEFORE_TLS)
	);
}
