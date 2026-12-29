import { type ActivityBoxView, BoxId } from "@neo/shared";
import { type QueryClient, useQuery } from "@tanstack/react-query";
import { useLayoutEffect, useMemo, useRef } from "react";
import { neoCode } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";
import { useRefetchOnFront } from "@/lib/visible-interval";
import { activityChoice, type BoxChoice } from "./box-choice";
import type { ShownBox } from "./box-context";

export const activityBoxesKey = ["activity", "boxes"] as const;

/** Reads the computers again: something a box said does not fit what the list says of it. */
export const readBoxes = (queryClient: QueryClient): void => {
	void queryClient.invalidateQueries({ queryKey: activityBoxesKey });
};

/** With a second box: how soon the page learns that it went away or came back. */
const POLL_MS = 5_000;

/** This server and the boxes, with how current each one's numbers are. With one box it is read, not kept fresh. */
export function useActivityBoxes(enabled: boolean) {
	const front = useRefetchOnFront(activityBoxesKey);
	return useQuery({
		queryKey: activityBoxesKey,
		queryFn: (): Promise<ActivityBoxView[]> =>
			trpcClient.activity.boxes.query(),
		enabled,
		refetchInterval: (query) =>
			front && (query.state.data?.length ?? 0) > 1 ? POLL_MS : false,
		retry: (failures, error) =>
			neoCode(error) !== "UNAUTHENTICATED" &&
			neoCode(error) !== "NOT_FOUND" &&
			failures < 3,
	});
}

const NONE: ActivityBoxView[] = [];

/** Which computer a page of Activity shows. */
export const useActivityBox = (
	asked: Parameters<typeof useShownBox>[1],
): ReturnType<typeof useShownBox> => useShownBox(activityChoice, asked);

/**
 * Which computer a page shows, of an app with the choice `choice`. `address` is the box the page's address names; it wins when it is new, after that the choice
 * does (a click on the switch). A box that is not there is this server.
 */
export function useShownBox(
	choice: BoxChoice,
	{
		address,
		enabled,
		always = false,
	}: {
		address?: string;
		enabled: boolean;
		/** Read the list also while this server is chosen: the page draws the switch. */
		always?: boolean;
	},
): {
	/** The computer asked for, whether or not it is there. */
	asked: BoxId;
	/** The computer shown. */
	box: BoxId;
	/** The second computer shown; null for this server. */
	view: ShownBox | null;
	/** A box is asked for and not known yet: nothing of any computer is to be shown. */
	pending: boolean;
	/** The box asked for is not in the list that was just read: it was removed, or never was. */
	gone: boolean;
	/** The computers of the switch: none while there is only one. */
	boxes: ActivityBoxView[];
} {
	const chosen = choice.useChosen();
	const named = BoxId.safeParse(address).data;
	const applied = useRef<BoxId>(undefined);
	const asked =
		named !== undefined && applied.current !== named ? named : chosen;
	useLayoutEffect(() => {
		applied.current = named;
		if (named !== undefined) choice.choose(named);
	}, [named, choice]);

	const query = useActivityBoxes(enabled && (always || asked !== "local"));
	const found =
		asked === "local" ? undefined : query.data?.find((b) => b.box === asked);
	const hostName =
		query.data?.find((b) => b.box === "local")?.name ?? "this server";
	const view = useMemo(
		() => (found ? { ...found, hostName } : null),
		[found, hostName],
	);
	const pending =
		enabled && asked !== "local" && query.data === undefined && !query.isError;
	return {
		asked,
		box: view?.box ?? (pending ? asked : "local"),
		view,
		pending,
		// a list that is being read again, or could not be, says nothing yet
		gone: asked !== "local" && query.isSuccess && !query.isFetching && !found,
		boxes: (query.data?.length ?? 0) > 1 ? (query.data ?? NONE) : NONE,
	};
}
