import type { KeyRotated } from "@neo/shared";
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
	const [made, setMade] = useState<KeyRotated>();
	const [busy, setBusy] = useState(false);

	const change = async (immediately: boolean) => {
		setBusy(true);
		try {
			setMade(
				await retry(() =>
					trpcClient.appLogin.key.rotate.mutate({ immediately }),
				),
			);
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
			{made === undefined ? null : (
				<p className="gs-text" role="status">
					{made.oldLeaves === undefined
						? "New key made. It signs now. If you gave an app a copy of the list, give it the new one now."
						: `New key made. It signs from ${formatShortDateTime(made.signsFrom)}. A copied list has to be copied twice: now, and once more after ${formatShortDateTime(made.oldLeaves)}.`}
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
						{atOnce
							? "Change the pass key? The new key signs at once. An app that fetches the list gets it when it next fetches. If you gave an app a copy of the list, give it the new one."
							: "Change the pass key? An app that fetches the list gets the new key by itself; it starts to sign in an hour. A list you copied to an app by hand has to be copied twice: within that hour, and once more after the old key has left. Until an app has the new list it still accepts the old key."}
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
