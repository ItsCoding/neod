import { type SignedIn, SignInFlow } from "./SignInFlow";

/**
 * The sign-in over a desktop whose session ended (idle, expired, another network, a revoked device). The desktop stays mounted
 * underneath, so every open window keeps its state; this covers it, blurred, until the owner signs in again.
 */
export function LockScreen({
	notice,
	onSignedIn,
}: {
	/** Why the session ended, when the server said so ("Sign in again: you are on Tailscale now."). */
	notice?: string;
	onSignedIn: (me: SignedIn) => void;
}) {
	return (
		<div
			role="dialog"
			aria-modal="true"
			aria-label="Signed out"
			className="auth-overlay"
			tabIndex={-1}
		>
			<SignInFlow
				variant="signed-out"
				notice={notice}
				onSignedIn={onSignedIn}
			/>
		</div>
	);
}
