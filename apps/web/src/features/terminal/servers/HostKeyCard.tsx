/** The key file on the server the fingerprint can be compared with. */
function keyFile(type: string): string {
	const kind = /ecdsa/i.test(type)
		? "ecdsa"
		: /rsa/i.test(type)
			? "rsa"
			: "ed25519";
	return `/etc/ssh/ssh_host_${kind}_key.pub`;
}

/** The host key a server answered with, to be compared before it is trusted (design section 4, step 2). */
export function HostKeyCard({
	name,
	type,
	fingerprint,
}: {
	name: string;
	type: string;
	fingerprint: string;
}) {
	return (
		<div className="srv-hk">
			<b>{name} answered with this host key</b>
			<span className="dim">{type}</span>
			<code className="srv-fp">{fingerprint}</code>
			<p className="dim">
				Compare it with <code>ssh-keygen -lf {keyFile(type)}</code> on the
				server.
			</p>
		</div>
	);
}
