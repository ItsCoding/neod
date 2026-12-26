import type {
	ActivityRange,
	BoxId,
	HardwareFacts,
	HardwareLive,
	HardwareSeries,
} from "@neo/shared";
import {
	type QueryClient,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { neoCode } from "@/lib/errors";
import { meQueryKey } from "@/lib/session";
import { useSharedSubscription } from "@/lib/shared-subscription";
import { trpcClient } from "@/lib/trpc";
import { useInFrontInterval } from "@/lib/visible-interval";
import { boxInput, useBoxId } from "../box-context";
import { readBoxes } from "../useActivityBox";
import { useVisible } from "../useVisible";
import { chunkNames, LIVE_KEEP } from "./series";

export type Connection = "connecting" | "live" | "reconnecting";
export type HardwareLiveState = {
	conn: Connection;
	/** The newest reading, null before the first. */
	latest: HardwareLive | null;
	/** The last readings (at most `LIVE_KEEP`), oldest first: the data of the "Live" range. */
	recent: HardwareLive[];
};
const CONNECTING: HardwareLiveState = {
	conn: "connecting",
	latest: null,
	recent: [],
};
const RETRY_MS = 5_000;

/**
 * The readings of the last five minutes, kept outside the page: a visit to another tab and back (or another app) finds the live
 * charts as they were instead of starting empty. A reading older than the live window is dropped when the feed starts again.
 * Each computer has its own.
 */
const buffers = new Map<BoxId, HardwareLive[]>();
const LIVE_WINDOW_MS = 5 * 60_000;
/** A silence this long between two readings starts the live line again (readings come every few seconds). */
const LIVE_GAP_MS = 30_000;
/** The kept readings of a computer that are not older than the live window at `now`. */
const freshReadings = (box: BoxId, now = Date.now()) => {
	const fresh = (buffers.get(box) ?? []).filter(
		(r) => now - r.at <= LIVE_WINDOW_MS,
	);
	buffers.set(box, fresh);
	return fresh;
};
/** Forgets the kept readings (tests). */
export const resetHardwareBuffer = () => buffers.clear();

function endIfUnauthenticated(queryClient: QueryClient, error: unknown) {
	if (neoCode(error) === "UNAUTHENTICATED") {
		void queryClient.invalidateQueries({ queryKey: meQueryKey });
		return true;
	}
	return false;
}

/**
 * The hardware readings (`activity.hardware.live`: the newest reading first, then one per round). One subscription is shared by
 * the Hardware tab and the Overview tiles. It exists only while a consumer wants it and the page is visible: a hidden page
 * holds none, so the server drops back to its slow cadence.
 */
export function useHardwareLive(enabled = true): HardwareLiveState {
	const box = useBoxId();
	const queryClient = useQueryClient();
	const visible = useVisible();
	return useSharedSubscription<HardwareLiveState>(
		enabled && visible
			? box === "local"
				? "activity.hardware.live"
				: `activity.hardware.live:${box}`
			: null,
		(set, refused) => {
			let subscription: { unsubscribe: () => void } | undefined;
			let retry: ReturnType<typeof setTimeout> | undefined;
			let hadData = false;
			const kept = freshReadings(box);
			const newest = kept.at(-1);
			// a box that went quiet meanwhile must not have its last reading stand in for a current one
			if (newest && (box === "local" || Date.now() - newest.at <= LIVE_GAP_MS))
				set((s) => ({ ...s, latest: newest, recent: kept }));
			const subscribe = () => {
				const input = box === "local" ? undefined : { box };
				subscription = trpcClient.activity.hardware.live.subscribe(input, {
					onData(reading) {
						hadData = true;
						const before = freshReadings(box, reading.at);
						// A pause of the page leaves a gap: the line must not join the old readings to the new ones across it.
						const gap =
							(before.at(-1)?.at ?? reading.at) + LIVE_GAP_MS < reading.at;
						const recent = [...(gap ? [] : before), reading].slice(-LIVE_KEEP);
						buffers.set(box, recent);
						set({ conn: "live", latest: reading, recent });
					},
					onConnectionStateChange({ state }) {
						if (state !== "connecting" || !hadData) return;
						set((s) =>
							s.conn === "reconnecting" ? s : { ...s, conn: "reconnecting" },
						);
					},
					onError(error) {
						// the box was removed: nothing of it stays
						if (box !== "local" && neoCode(error) === "NOT_FOUND") {
							buffers.delete(box);
							set(CONNECTING);
							readBoxes(queryClient);
							return;
						}
						set((s) => ({ ...s, conn: "reconnecting" }));
						if (endIfUnauthenticated(queryClient, error)) return;
						// Hardware metrics are not on this host: asking again would never help.
						if (neoCode(error) === "NOT_FOUND") return;
						// Refused by the access policy: asked again only once this network may do more.
						if (neoCode(error) === "FORBIDDEN") return refused();
						retry = setTimeout(subscribe, RETRY_MS);
					},
				});
			};
			subscribe();
			return () => {
				clearTimeout(retry);
				subscription?.unsubscribe();
			};
		},
		CONNECTING,
	);
}

const retryOther = (failures: number, error: unknown) =>
	neoCode(error) !== "UNAUTHENTICATED" &&
	neoCode(error) !== "NOT_FOUND" &&
	failures < 3;

/** The power profile, the CPU model and why a source has no numbers. A hidden page does not refresh it. */
export function useHardwareFacts(enabled = true) {
	const box = useBoxId();
	const queryKey = ["activity", "hardware", "facts", box];
	const interval = useInFrontInterval(30_000, queryKey);
	return useQuery({
		queryKey,
		queryFn: (): Promise<HardwareFacts> =>
			box === "local"
				? trpcClient.activity.hardware.facts.query()
				: trpcClient.activity.hardware.facts.query({ box }),
		enabled,
		refetchInterval: interval,
		retry: retryOther,
	});
}

/**
 * Saved history of the named series. The server answers 32 names at most, so a longer list goes in groups. The tier behind a
 * range moves a minute at a time: a refresh every minute while the page is visible is all it needs.
 */
export function useHardwareSeries(
	names: readonly string[],
	range: ActivityRange,
	enabled = true,
) {
	const box = useBoxId();
	const key = ["activity", "hardware", "series", range, names.join(","), box];
	const interval = useInFrontInterval(60_000, key);
	return useQuery({
		queryKey: key,
		queryFn: async (): Promise<HardwareSeries> => {
			const answers = await Promise.all(
				chunkNames(names).map((chunk) =>
					trpcClient.activity.hardware.series.query({
						names: chunk,
						range,
						...boxInput(box),
					}),
				),
			);
			return answers.flat();
		},
		enabled: enabled && names.length > 0,
		// a range switch keeps the old charts (dimmed) until the new ones are there; another computer's are never kept
		placeholderData: (before, query) =>
			query?.queryKey.at(-1) === box ? before : undefined,
		refetchInterval: interval,
		retry: retryOther,
	});
}
