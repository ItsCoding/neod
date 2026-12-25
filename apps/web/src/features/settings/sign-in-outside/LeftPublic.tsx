import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { useToast } from "@/components/ui/toast";
import { useFeatures } from "@/lib/features";
import { trpcClient } from "@/lib/trpc";
import { useRemoveAtCloudflare } from "./CloudflareMethod";
import { TakeDownDialog } from "./dialogs";
import { outsideOn } from "./model";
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
	const { data: method } = useCloudflareMethod(
		features !== undefined && !outsideOn(features),
	);
	const removeAtCloudflare = useRemoveAtCloudflare();
	if (features === undefined || outsideOn(features)) return null;
	const name = status.data?.name ?? status.data?.broken;
	const made = method?.byNeod ? method : undefined;
	if (!status.data || !name) return null;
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
					method={
						made
							? {
									held: !!made.held,
									remove: () => removeAtCloudflare(!!made.held),
								}
							: undefined
					}
					onClose={() => setAsking(false)}
					takeDown={async () => {
						await trpcClient.signInProvider.unpublish.mutate();
						await client.invalidateQueries({ queryKey: outsideKey });
						setAsking(false);
						toast("The sign-in page is down", { kind: "success" });
					}}
				/>
			) : null}
		</>
	);
}
