import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { TOKEN_SCOPE_HELP, TokenDialog } from "./TokenDialog";
import { TokenKinds } from "./TokenKinds";

/**
 * The only thing Settings > Cloudflare shows until a token is saved: what the token needs and the button that adds it. The
 * tunnel, the Access policy and the public addresses all work through that token, so their forms come after it.
 */
export function TokenStep() {
	const [adding, setAdding] = useState(false);
	return (
		<section aria-label="Connect Cloudflare">
			<Card
				title="Connect Cloudflare"
				subtitle="Add an API token first. The tunnel, the Access policy and the public addresses are set up through it."
				actions={
					<Button
						variant="primary"
						size="sm"
						icon="key"
						onClick={() => setAdding(true)}
					>
						Add token…
					</Button>
				}
			>
				<div className="stack-16">
					<p>
						In the Cloudflare dashboard create <TokenKinds /> with these
						permissions:
					</p>
					<ul className="set-ul">
						{TOKEN_SCOPE_HELP.map((scope) => (
							<li key={scope}>{scope}</li>
						))}
					</ul>
					<p className="help">
						neod checks the token before it keeps it, and never shows it again.
					</p>
				</div>
			</Card>
			{adding ? (
				<TokenDialog rotate={false} onClose={() => setAdding(false)} />
			) : null}
		</section>
	);
}
