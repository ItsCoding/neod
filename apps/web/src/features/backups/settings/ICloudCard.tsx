import { ICLOUD_ITEM_ID } from "@neo/shared";
import { useState } from "react";
import { useGo } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { errorText } from "@/lib/errors";
import { AccountDialog } from "../icloud/AccountDialog";
import { useICloud } from "../icloud/queries";
import { itemHref } from "../shell/nav";

/** Settings: connect the Apple ID, or go to the item that is it. */
export function ICloudCard() {
	const go = useGo();
	const view = useICloud();
	const [connecting, setConnecting] = useState(false);
	const account = view.data?.account;
	return (
		<section aria-label="iCloud">
			<Card
				title="iCloud"
				subtitle="A copy of your Photos and Drive on a NAS share or this host. What is deleted in iCloud stays in the copy."
				actions={
					account ? (
						<Button size="sm" onClick={() => go(itemHref(ICLOUD_ITEM_ID))}>
							Open
						</Button>
					) : view.data?.available ? (
						<Button size="sm" icon="plus" onClick={() => setConnecting(true)}>
							Connect iCloud…
						</Button>
					) : undefined
				}
			>
				{view.isError ? (
					<Banner kind="error" title="Could not read the iCloud settings">
						{errorText(view.error)}
					</Banner>
				) : account ? (
					<p className="bk-help">
						{account.email} · {account.path}
					</p>
				) : view.data && !view.data.available ? (
					<p className="bk-help">{view.data.reason}</p>
				) : null}
			</Card>
			{/* stays open while the account appears: it goes on to test and to the item's page */}
			{connecting ? (
				<AccountDialog onClose={() => setConnecting(false)} />
			) : null}
		</section>
	);
}
