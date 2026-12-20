import type {
	ActivityRange,
	HardwareFacts,
	HardwareLive,
	HardwareSeries,
} from "@neo/shared";
import {
	keepPreviousData,
	type QueryClient,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { neoCode } from "@/lib/errors";
import { meQueryKey } from "@/lib/session";
import { useSharedSubscription } from "@/lib/shared-subscription";
import { trpcClient } from "@/lib/trpc";
import { useInFrontInterval } from "@/lib/visible-interval";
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
 */
let buffer: HardwareLive[] = [];
const LIVE_WINDOW_MS = 5 * 60_000;
/** A silence this long between two readings starts the live line again (readings come every few seconds). */
const LIVE_GAP_MS = 30_000;
/** The kept readings that are not older than the live window at `now`. */
const freshReadings = (now = Date.now()) =>
	(buffer = buffer.filter((r) => now - r.at <= LIVE_WINDOW_MS));
/** Forgets the kept readings (tests). */
export const resetHardwareBuffer = () => {
	buffer = [];
};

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
	const queryClient = useQueryClient();
	const visible = useVisible();
	return useSharedSubscription<HardwareLiveState>(
		enabled && visible ? "activity.hardware.live" : null,
		(set) => {
			let subscription: { unsubscribe: () => void } | undefined;
			let retry: ReturnType<typeof setTimeout> | undefined;
			let hadData = false;
			const kept = freshReadings();
			if (kept.length > 0)
				set((s) => ({ ...s, latest: kept.at(-1) ?? null, recent: kept }));
			const subscribe = () => {
				subscription = trpcClient.activity.hardware.live.subscribe(undefined, {
					onData(reading) {
						hadData = true;
						const before = freshReadings(reading.at);
						// A pause of the page leaves a gap: the line must not join the old readings to the new ones across it.
						const gap =
							(before.at(-1)?.at ?? reading.at) + LIVE_GAP_MS < reading.at;
						buffer = [...(gap ? [] : before), reading].slice(-LIVE_KEEP);
						set({ conn: "live", latest: reading, recent: buffer });
					},
					onConnectionStateChange({ state }) {
						if (state !== "connecting" || !hadData) return;
						set((s) =>
							s.conn === "reconnecting" ? s : { ...s, conn: "reconnecting" },
						);
					},
					onError(error) {
						set((s) => ({ ...s, conn: "reconnecting" }));
						if (endIfUnauthenticated(queryClient, error)) return;
						// Hardware metrics are not on this host: asking again would never help.
						if (neoCode(error) === "NOT_FOUND") return;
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
	const interval = useInFrontInterval(30_000, [
		"activity",
		"hardware",
		"facts",
	]);
	return useQuery({
		queryKey: ["activity", "hardware", "facts"],
		queryFn: (): Promise<HardwareFacts> =>
			trpcClient.activity.hardware.facts.query(),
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
	const key = ["activity", "hardware", "series", range, names.join(",")];
	const interval = useInFrontInterval(60_000, key);
	return useQuery({
		queryKey: key,
		queryFn: async (): Promise<HardwareSeries> => {
			const answers = await Promise.all(
				chunkNames(names).map((chunk) =>
					trpcClient.activity.hardware.series.query({ names: chunk, range }),
				),
			);
			return answers.flat();
		},
		enabled: enabled && names.length > 0,
		// a range switch keeps the old charts (dimmed) until the new ones are there
		placeholderData: keepPreviousData,
		refetchInterval: interval,
		retry: retryOther,
	});
}
