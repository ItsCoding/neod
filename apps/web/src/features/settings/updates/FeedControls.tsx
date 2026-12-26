import type { NeoUpdateState, UpdateChannel } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ConfirmDialog } from "@/components/ui/dialog";
import { RadioCards, Switch } from "@/components/ui/fields";
import { useToast } from "@/components/ui/toast";
import {
	ConfirmCancelledError,
	useRetryAfterConfirm,
} from "@/features/auth/ConfirmDialog";
import { trpcClient } from "@/lib/trpc";
import { errorText } from "../format";
import { neoUpdateKey } from "./neoUpdateQueries";
import {
	CHANNEL_LINE,
	CHANNEL_NAME,
	isLessStable,
	UPDATE_CHANNELS,
} from "./releaseText";

/**
 * The channel and the automatic look. A move to a less stable channel asks first; a move to a more stable one never downgrades
 * (the card says that neod stays on its version), so it needs no question.
 */
export function FeedControls({ feed }: { feed: NeoUpdateState["feed"] }) {
	const queryClient = useQueryClient();
	const retryAfterConfirm = useRetryAfterConfirm();
	const toast = useToast();
	const [asking, setAsking] = useState<UpdateChannel | null>(null);

	const setChannel = async (channel: UpdateChannel) => {
		await retryAfterConfirm(() =>
			trpcClient.neoUpdate.setChannel.mutate({ channel }),
		);
		await queryClient.invalidateQueries({ queryKey: neoUpdateKey });
	};
	const pick = (value: string) => {
		const channel = value as UpdateChannel;
		if (channel === feed.channel) return;
		if (isLessStable(feed.channel, channel)) {
			setAsking(channel);
			return;
		}
		setChannel(channel).catch((error) => {
			if (!(error instanceof ConfirmCancelledError))
				toast("Could not change the channel", {
					kind: "error",
					sub: errorText(error),
				});
		});
	};
	const setAuto = async (autoCheck: boolean) => {
		try {
			await retryAfterConfirm(() =>
				trpcClient.neoUpdate.setAutoCheck.mutate({ autoCheck }),
			);
			await queryClient.invalidateQueries({ queryKey: neoUpdateKey });
		} catch (error) {
			if (!(error instanceof ConfirmCancelledError))
				toast("Could not change the setting", {
					kind: "error",
					sub: errorText(error),
				});
		}
	};

	return (
		<div className="stack-16">
			<fieldset className="upd-channel">
				<legend className="t13 b">Channel</legend>
				<RadioCards
					name="neo-update-channel"
					value={feed.channel}
					onValueChange={pick}
					options={UPDATE_CHANNELS.map((channel) => ({
						value: channel,
						title: CHANNEL_NAME[channel],
						desc: CHANNEL_LINE[channel],
					}))}
				/>
			</fieldset>
			<Switch
				label="Check for new builds automatically"
				desc="neod asks GitHub for new builds twice a day. GitHub sees your internet address and which build files are asked for."
				checked={feed.autoCheck}
				onChange={(event) => void setAuto(event.target.checked)}
			/>
			{asking ? (
				<ConfirmDialog
					open
					onOpenChange={(open) => {
						if (!open) setAsking(null);
					}}
					title={`Switch to the ${CHANNEL_NAME[asking]} channel?`}
					confirmLabel={`Switch to ${CHANNEL_NAME[asking]}`}
					message={
						<>
							{CHANNEL_NAME[asking]} builds are less tested than the{" "}
							{CHANNEL_NAME[feed.channel]} ones. neod asks GitHub for them at
							once and offers them here; nothing is installed until you press
							Update now. Database migrations only go forward, so going back to
							a more stable channel later does not take neod back to an older
							version.
						</>
					}
					onConfirm={() => setChannel(asking)}
				/>
			) : null}
		</div>
	);
}
