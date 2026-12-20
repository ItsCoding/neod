export const USER_TOKENS_URL = "https://dash.cloudflare.com/profile/api-tokens";
export const ACCOUNT_TOKENS_URL =
	"https://dash.cloudflare.com/?to=/:account/api-tokens";

function External({ href, children }: { href: string; children: string }) {
	return (
		<a href={href} target="_blank" rel="noopener noreferrer">
			{children}
		</a>
	);
}

/**
 * Where to create the token. neo accepts both kinds Cloudflare has: one that belongs to the user, and one that belongs
 * to the account (`cfat_...`).
 */
export function TokenKinds() {
	return (
		<>
			a{" "}
			<External href={USER_TOKENS_URL}>
				user token (My Profile &gt; API Tokens)
			</External>{" "}
			or an{" "}
			<External href={ACCOUNT_TOKENS_URL}>
				account token (Manage account &gt; Account API tokens)
			</External>
		</>
	);
}
