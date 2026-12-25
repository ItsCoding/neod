import type { AssistantLeaveView } from "@neo/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useAppLogin } from "@/features/app-access/queries";
import { errorText } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";

// The apps the Assistant may be let into, as the chat and its pane read them. These are the gateway's calls, not a chat's, so
// they go to the server straight and not through `AssistantApi`.

export const accessKey = ["assistant-access"] as const;
export const leavesKey = [...accessKey, "leaves"] as const;

/** A leave ends by itself: what runs is read again while something shows it. */
const REREAD_MS = 30_000;

/** The leaves of the last 30 days, newest first. Not asked while sign-in to apps is off. */
export function useLeaves() {
	const enabled = useAppLogin();
	return useQuery({
		queryKey: leavesKey,
		queryFn: (): Promise<AssistantLeaveView[]> =>
			trpcClient.network.gateway.assistant.list.query(),
		enabled,
		refetchInterval: REREAD_MS,
	});
}

/** Ending a leave: no password, it is the careful direction. */
export function useEndLeave() {
	const client = useQueryClient();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const end = async (id: string) => {
		setBusy(true);
		setError(null);
		try {
			await trpcClient.network.gateway.assistant.end.mutate({ id });
			await client.invalidateQueries({ queryKey: accessKey });
		} catch (cause) {
			setError(errorText(cause, "The access could not be ended. Try again."));
		} finally {
			setBusy(false);
		}
	};
	return { end, busy, error };
}
