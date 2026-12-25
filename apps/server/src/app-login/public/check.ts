// What answers at the public name of the sign-in, seen from this server: the discovery document and the keys, as Cloudflare
// and the apps ask for them. Nothing is sent but the two requests, and no redirect is followed.

export interface CheckResult {
	ok: boolean;
	/** The addresses that answered as they should. */
	answered: string[];
	/** What was not so; null when all is. */
	problem: string | null;
}

export async function checkPublicName(name: string): Promise<CheckResult> {
	const answered: string[] = [];
	const not = (problem: string) => ({ ok: false, answered, problem });
	for (const path of ["/.well-known/openid-configuration", "/jwks"]) {
		const url = `https://${name}${path}`;
		let answer: Response;
		try {
			answer = await fetch(url, {
				redirect: "manual",
				signal: AbortSignal.timeout(10_000),
			});
		} catch {
			return not(`${url}: no answer`);
		}
		const to = answer.headers.get("location") ?? "";
		if (URL.canParse(to) && new URL(to).host.endsWith(".cloudflareaccess.com"))
			// the address Cloudflare sends to carries tokens of its own: only that it is Access is said
			return not(
				"A Cloudflare Access sign-in page stands in front of the name. No Access policy may cover it, a wildcard one included.",
			);
		if (answer.status !== 200) return not(`${url}: ${answer.status}`);
		answered.push(`${url}: 200`);
	}
	return { ok: true, answered, problem: null };
}
