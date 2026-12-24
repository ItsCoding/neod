import * as D from "@radix-ui/react-dialog";
import { type ReactNode, useRef } from "react";
import { type SignedIn, SignInFlow } from "./SignInFlow";

/**
 * A cover over the whole desktop, and the topmost modal layer for Radix: a dialog that is open below (with what is typed in it)
 * stays, but holds neither the pointer nor the focus. A plain element over such a dialog takes no click and no key.
 */
export function Cover({
	label,
	children,
}: {
	label: string;
	children: ReactNode;
}) {
	const cover = useRef<HTMLDivElement>(null);
	const stay = (event: Event) => event.preventDefault();
	return (
		<D.Root open>
			{/* on `body`: what a dialog below hid from screen readers must not hold the cover */}
			<D.Portal>
				{/* for its scroll lock only: the lock of a dialog below would otherwise hold the cover's own scrolling */}
				<D.Overlay asChild>
					<div style={{ display: "contents" }}>
						<D.Content
							asChild
							aria-describedby={undefined}
							onEscapeKeyDown={stay}
							onInteractOutside={stay}
							onOpenAutoFocus={(event) => {
								event.preventDefault();
								// a dialog below may have taken back what the field's own autofocus got
								const element = cover.current;
								(element?.querySelector("input") ?? element)?.focus();
							}}
						>
							<div
								ref={cover}
								role="dialog"
								aria-modal="true"
								className="auth-overlay"
								tabIndex={-1}
							>
								<D.Title asChild>
									<span hidden>{label}</span>
								</D.Title>
								{children}
							</div>
						</D.Content>
					</div>
				</D.Overlay>
			</D.Portal>
		</D.Root>
	);
}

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
		<Cover label="Signed out">
			<SignInFlow
				variant="signed-out"
				notice={notice}
				onSignedIn={onSignedIn}
			/>
		</Cover>
	);
}
