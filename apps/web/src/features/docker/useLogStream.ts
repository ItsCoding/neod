import type { ContainerId, LogEvent, LogLine, StackName } from "@neo/shared";
import { useEffect, useMemo, useState } from "react";
import { useRetryWhenAllowed } from "@/lib/allowed-more";
import { neoCode } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";

/** The most lines kept in the browser; older ones fall off the top. */
export const MAX_LINES = 5000;

const keyOf = (l: LogLine) => `${l.container}:${l.seq}`;

/** Appends `incoming` to `prev`: a line seen before is dropped, the result is in time order (ties by sequence). */
export function mergeLines(prev: LogLine[], incoming: LogLine[]): LogLine[] {
	if (incoming.length === 0) return prev;
	const seen = new Set(prev.map(keyOf));
	const fresh = incoming.filter((l) => !seen.has(keyOf(l)));
	if (fresh.length === 0) return prev;
	const all = [...prev, ...fresh];
	const last = prev.at(-1);
	const inOrder = fresh.every((l, i) => {
		const before = i === 0 ? last : fresh[i - 1];
		return (
			!before || before.at < l.at || (before.at === l.at && before.seq <= l.seq)
		);
	});
	if (!inOrder) all.sort((a, b) => a.at - b.at || a.seq - b.seq);
	return all.length > MAX_LINES ? all.slice(all.length - MAX_LINES) : all;
}

export type LogLink = "connecting" | "live" | "reconnecting";

/**
 * `docker.logs.stream` of a stack (or some of its containers). A `snapshot` event replaces the lines, so a reconnect
 * cannot show a line twice; `lines` events are merged in time order across containers; `skipped` counts the lines the
 * server dropped to keep up. `enabled: false` holds the subscription (a hidden window); enabling it again starts a new
 * one, whose snapshot replaces the lines.
 */
export function useLogStream({
	stack,
	containers,
	tail = 500,
	enabled = true,
}: {
	/** A stack: its containers, including the ones a redeploy starts. Give this or `containers`. */
	stack?: StackName;
	containers?: ContainerId[];
	tail?: number;
	enabled?: boolean;
}) {
	const [lines, setLines] = useState<LogLine[]>([]);
	const [skipped, setSkipped] = useState(0);
	const [ended, setEnded] = useState<string[]>([]);
	const [problems, setProblems] = useState<string[]>([]);
	const [link, setLink] = useState<LogLink>("connecting");
	const containerKey = containers?.join(",") ?? "";
	const [attempt, refused] = useRetryWhenAllowed();
	// biome-ignore lint/correctness/useExhaustiveDependencies: `containerKey` stands for `containers`, `attempt` runs it again
	useEffect(() => {
		if (!enabled) return;
		setLines([]);
		setSkipped(0);
		setEnded([]);
		setProblems([]);
		setLink("connecting");
		const subscription = trpcClient.docker.logs.stream.subscribe(
			{ stack, tail, ...(containers ? { containers } : {}) },
			{
				onData: (event: LogEvent) => {
					setLink("live");
					if (event.kind === "snapshot") {
						setLines(mergeLines([], event.lines));
						setProblems(event.problems ?? []);
						setEnded([]);
					} else if (event.kind === "lines") {
						setLines((prev) => mergeLines(prev, event.lines));
					} else if (event.kind === "skipped") {
						setSkipped((n) => n + event.count);
					} else {
						setEnded((prev) =>
							prev.includes(event.container)
								? prev
								: [...prev, event.container],
						);
					}
				},
				onError: (error: unknown) => {
					setLink("reconnecting");
					if (neoCode(error) === "FORBIDDEN") refused();
				},
			},
		);
		return () => subscription.unsubscribe();
	}, [stack, tail, containerKey, enabled, attempt, refused]);
	return useMemo(
		() => ({ lines, skipped, ended, link, problems }),
		[lines, skipped, ended, link, problems],
	);
}
