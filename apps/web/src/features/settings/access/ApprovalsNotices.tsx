import { NETWORKS, offersDevices, type SignInRules } from "@neo/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useGo } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { trpcClient } from "@/lib/trpc";

const NOTE_KEY = ["approvals", "note"] as const;

const useNote = () =>
	useQuery({
		queryKey: NOTE_KEY,
		queryFn: () => trpcClient.approvals.note.query(),
		retry: false,
	});

/** Shown once after the update that switched approval from devices on for the home network. */
export function ApprovalsUpdateNote({ editable }: { editable: boolean }) {
	const note = useNote();
	const queryClient = useQueryClient();
	if (!note.data?.show) return null;
	const gotIt = async () => {
		await trpcClient.approvals.dismissNote.mutate();
		await queryClient.invalidateQueries({ queryKey: NOTE_KEY });
	};
	return (
		<div className="acc-note">
			<Banner
				kind="info"
				title="New: approve a browser from your devices"
				action={
					editable ? (
						<Button size="sm" onClick={() => void gotIt()}>
							Got it
						</Button>
					) : undefined
				}
			>
				It is on for your home network only. Change it under New browsers.
			</Banner>
		</div>
	);
}

/** Devices are offered somewhere and none of them would hear of a browser while neod is closed. */
export function NoPushWarning({ rules }: { rules: SignInRules }) {
	const note = useNote();
	const go = useGo();
	const offered = NETWORKS.some(
		(network) =>
			rules[network].allowed && offersDevices(rules[network].newDevices),
	);
	if (!offered || note.data?.pushDevices !== 0) return null;
	return (
		<Banner
			kind="warn"
			title="No device gets push messages"
			action={
				<Button size="sm" onClick={() => go("/settings/notifications")}>
					Turn on push
				</Button>
			}
		>
			A waiting browser still shows where neod is open.
		</Banner>
	);
}
