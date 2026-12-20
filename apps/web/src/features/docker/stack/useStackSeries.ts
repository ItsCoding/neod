import type { StackDetail } from "@neo/shared";
import { useEffect, useRef, useState } from "react";

export const SERIES_POINTS = 60;
const SAMPLE_MS = 5000;

export type Sample = { at: number; cpu: number | null; mem: number | null };

/**
 * The last hour of a stack's CPU and memory, kept in the browser: a point is added every time `stacks.watch` brings new
 * readings (the detail is merged on each event) and every five seconds so a quiet stack still draws a line. There is
 * no stored history on the wire yet, so the range control shows what this page has seen.
 */
export function useStackSeries(
	stack: Pick<StackDetail, "cpuPercent" | "memoryBytes">,
) {
	const [samples, setSamples] = useState<Sample[]>(() => [
		{ at: Date.now(), cpu: stack.cpuPercent, mem: stack.memoryBytes },
	]);
	const latest = useRef(stack);
	latest.current = stack;
	const push = (s: Pick<StackDetail, "cpuPercent" | "memoryBytes">) =>
		setSamples((prev) =>
			[
				...prev,
				{ at: Date.now(), cpu: s.cpuPercent, mem: s.memoryBytes },
			].slice(-SERIES_POINTS),
		);
	// biome-ignore lint/correctness/useExhaustiveDependencies: a new reading is a new sample
	useEffect(() => {
		push(stack);
	}, [stack.cpuPercent, stack.memoryBytes]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: the timer reads the latest stack through the ref
	useEffect(() => {
		const timer = setInterval(() => push(latest.current), SAMPLE_MS);
		return () => clearInterval(timer);
	}, []);
	return samples;
}
