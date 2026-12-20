import type { StackDetail } from "@neo/shared";
import { type UseQueryResult, useQuery } from "@tanstack/react-query";
import { trpcClient } from "@/lib/trpc";

// What the TV versions tab asks the server and how it words the answers.

export type MediaList = Awaited<ReturnType<typeof trpcClient.media.list.query>>;
export type MediaRow = MediaList["rows"][number];
export type MovePreview = Awaited<
	ReturnType<typeof trpcClient.media.movePreview.query>
>[number];

export const mediaKey = (stack: string) => ["media", stack] as const;
export const mediaSupportedKey = (stack: string) =>
	["media", stack, "supported"] as const;

const JELLYFIN_REPO =
	/(^|\/)(jellyfin\/jellyfin|linuxserver\/jellyfin)(:|@|$)/i;

/** A stack with a Jellyfin service by its image name: only these ask the server whether the tab applies. */
export const isJellyfinStack = (stack: StackDetail | undefined): boolean =>
	stack?.images.some((image) => JELLYFIN_REPO.test(image)) ?? false;

/** Whether the stack's page shows the TV versions tab. */
export function useMediaSupported(
	name: string,
	likely: boolean,
): UseQueryResult<{ supported: boolean; reason?: string }> {
	return useQuery({
		queryKey: mediaSupportedKey(name),
		queryFn: () => trpcClient.media.supported.query({ stack: name }),
		enabled: likely,
		staleTime: 30_000,
		retry: false,
	});
}

/** The stored scan; fetched again every two seconds while a scan or a conversion runs. */
export function useMediaList(name: string): UseQueryResult<MediaList> {
	return useQuery({
		queryKey: mediaKey(name),
		queryFn: () => trpcClient.media.list.query({ stack: name }),
		refetchInterval: (query) =>
			query.state.data?.scanJob || query.state.data?.convertJob ? 2000 : false,
	});
}

/** "38 min", "2 h 5 min", "under a minute". */
export function formatSeconds(seconds: number): string {
	const min = Math.round(seconds / 60);
	if (seconds < 60) return "under a minute";
	if (min < 120) return `${min} min`;
	return `${Math.floor(min / 60)} h ${min % 60} min`;
}

export const VERDICT_LABEL = {
	audio: "Audio fix",
	video: "Video fix",
	refused: "Cannot convert",
	plays: "Plays directly",
} as const;

/** A movie that can get a TV version now. */
export const canConvert = (r: MediaRow): boolean =>
	(r.verdict.kind === "audio" || r.verdict.kind === "video") &&
	(r.status === "needs" || r.status === "failed");

/** A movie the owner should look at: loose, capped, or its last conversion failed. */
export const hasWarning = (r: MediaRow): boolean =>
	r.loose || r.capped || r.status === "failed";

export const MOVE_WARNING =
	"Jellyfin sees a moved movie as a new item: watched state and metadata you edited by hand may be lost; fetched posters and info come back.";
