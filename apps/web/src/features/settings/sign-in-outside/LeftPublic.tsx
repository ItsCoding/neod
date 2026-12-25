import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { useToast } from "@/components/ui/toast";
import { useFeatures } from "@/lib/features";
import { trpcClient } from "@/lib/trpc";
import { CloudflareMethod, useSettleMethod } from "./CloudflareMethod";
import { TakeDownDialog } from "./dialogs";
import { outsideOn, removable } from "./model";
import { outsideKey, useCloudflareMethod } from "./queries";

/**
 * A public name that is left while the sign-in from outside is switched off: its own page is gone then, so the Cloudflare
 * page takes it down. Nothing is asked and nothing is shown while the feature is on.
 */
export function LeftPublic() {
	const features = useFeatures();
	const client = useQueryClient();
	const toast = useToast();
	const [asking, setAsking] = useState(false);
	const status = useQuery({
		queryKey: outsideKey,
		queryFn: () => trpcClient.signInProvider.status.query(),
		enabled: features !== undefined && !outsideOn(features),
	});
	const { data: method, refetch: reread } = useCloudflareMethod(
		features !== undefined && !outsideOn(features),
	);
	const settle = useSettleMethod();
	if (features === undefined || outsideOn(features)) return null;
	const name = status.data?.name ?? status.data?.broken;
	const made = removable(method);
	if (!status.data) return null;
	// wherever neod's login method is left, here is where it goes away: its own page is switched off
	const left = method?.byNeod ? (
		<CloudflareMethod
			status={status.data}
			method={method}
			retryRead={() => void reread()}
			leftOver
		/>
	) : null;
	if (!name) return left;
	return (
		<>
			<Banner
				kind="warn"
				title="The sign-in page still has a public name"
				action={
					<Button variant="danger" onClick={() => setAsking(true)}>
						Take down
					</Button>
				}
			>
				Signing in from outside is switched off, but {name} is still there.
			</Banner>
			{asking ? (
				<TakeDownDialog
					apps={status.data.apps.length}
					name={name}
					mayBeByHand={
						status.data.apps.some((app) => app.cloudflare) &&
						method?.state !== "not-set-up"
					}
					method={made}
					onClose={() => setAsking(false)}
					takeDown={async (fate) => {
						const kept = await settle(fate, !!made?.held);
						await trpcClient.signInProvider.unpublish.mutate();
						await client.invalidateQueries({ queryKey: outsideKey });
						setAsking(false);
						toast(
							kept.stays
								? "The sign-in page is down. The login method stays at Cloudflare."
								: "The sign-in page is down",
							{ kind: "success", sub: kept.why },
						);
					}}
				/>
			) : null}
			{left}
		</>
	);
}
