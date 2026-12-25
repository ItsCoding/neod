import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Dialog } from "@/components/ui/dialog";
import { Checkbox } from "@/components/ui/fields";
import { useToast } from "@/components/ui/toast";
import {
	ConfirmCancelledError,
	useRetryAfterConfirm,
} from "@/features/auth/ConfirmDialog";
import { errorText } from "@/lib/errors";
import { formatShortDateTime } from "@/lib/format";
import { trpcClient } from "@/lib/trpc";

/** The key neod signs with what it tells an app. */
export function KeyCard() {
	const toast = useToast();
	const retry = useRetryAfterConfirm();
	const [asking, setAsking] = useState(false);
	const [atOnce, setAtOnce] = useState(false);
	const [signsFrom, setSignsFrom] = useState<number>();
	const [busy, setBusy] = useState(false);

	const change = async (immediately: boolean) => {
		setBusy(true);
		try {
			const made = await retry(() =>
				trpcClient.appLogin.key.rotate.mutate({ immediately }),
			);
			setSignsFrom(made.signsFrom);
		} catch (cause) {
			if (!(cause instanceof ConfirmCancelledError))
				toast("Not done", { kind: "error", sub: errorText(cause) });
		} finally {
			setBusy(false);
		}
	};

	return (
		<Card title="Signed pass key" className="gs-card">
			<p className="gs-text">neod signs what it tells an app with this key.</p>
			<Button
				icon="key"
				loading={busy}
				disabled={busy}
				onClick={() => {
					// never carried over from the last time
					setAtOnce(false);
					setAsking(true);
				}}
			>
				Change key
			</Button>
			{signsFrom === undefined ? null : (
				<p className="gs-text" role="status">
					New key made. It signs from {formatShortDateTime(signsFrom)}. A copy
					of the list has to be given again.
				</p>
			)}
			<Dialog
				open={asking}
				onOpenChange={setAsking}
				title="Change key"
				icon="key"
				footer={
					<>
						<Button onClick={() => setAsking(false)}>Cancel</Button>
						<Button
							variant="primary"
							onClick={() => {
								// one dialog at a time: the password step comes after this one has closed
								setAsking(false);
								void change(atOnce);
							}}
						>
							Change key
						</Button>
					</>
				}
			>
				<div className="stack-16">
					<p className="gs-text">
						Change the pass key? An app that fetches the list gets the new key
						by itself; it starts to sign in an hour. If you gave an app a copy
						of the list, give it the new one. Until an app has the new list it
						still accepts the old key.
					</p>
					<Checkbox
						label="Change at once"
						desc="Use this if the old key may have leaked. An app with a copied list still accepts the old key until you give it the new one. An app may refuse you for a few minutes."
						checked={atOnce}
						onChange={(e) => setAtOnce(e.target.checked)}
					/>
				</div>
			</Dialog>
		</Card>
	);
}
