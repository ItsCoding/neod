import {
	type IsoImage,
	READY_SYSTEMS,
	ReadyArch,
	type ReadySystem,
	type ReadySystemId,
	readyImageName,
} from "@neo/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { messageOf } from "@/features/machines/detail/queries";
import { boxOfImage, isWhole } from "@/features/machines/library/image-boxes";
import { isoListKey } from "@/features/machines/queries";
import { formatDate } from "@/lib/format";
import { trpcClient } from "@/lib/trpc";
import { useInFrontInterval } from "@/lib/visible-interval";

// Ready systems: images that the makers of a system offer, which start without an installer. The page asks neod only; neod asks a
// maker's server when the owner presses Download.

const readyListKey = ["iso", "ready"] as const;
const readyJobsKey = ["jobs", "ready-systems"] as const;
const JOBS_REFRESH_MS = 5000;
const DAY_MS = 24 * 3_600_000;

/** What the box can run, with the maker's list neod used last and the builds in the library. */
export function useReadySystems(box: string | undefined, enabled = true) {
	return useQuery({
		queryKey: [...readyListKey, box ?? "local"],
		queryFn: () => trpcClient.iso.ready.list.query(box ? { box } : undefined),
		enabled,
	});
}

export const systemOf = (id: string): ReadySystem | undefined =>
	READY_SYSTEMS.find((s) => s.id === id);

/** What a library name is a build of, and for which processor (`readyImageName`, whatever its day). */
function buildOfFile(
	name: string,
): { id: ReadySystemId; arch: ReadyArch } | undefined {
	const bare = name.replace(/-\d{8}(\.[a-z0-9]+)$/, "$1");
	if (bare === name) return undefined;
	for (const system of READY_SYSTEMS)
		for (const arch of ReadyArch.options)
			if (readyImageName(system, arch, "").replace(/-(\.)/, "$1") === bare)
				return { id: system.id, arch };
	return undefined;
}

export const systemOfFile = (name: string): ReadySystemId | undefined =>
	buildOfFile(name)?.id;

/** The newest build of a ready system for a processor that a machine can be made from; of the same build the copy on this server. */
export function newestBuild(
	isos: readonly IsoImage[],
	id: string | null,
	arch: ReadyArch,
): IsoImage | undefined {
	return isos
		.filter(
			(i) =>
				i.origin?.kind === "ready" &&
				i.origin.ref === id &&
				isWhole(i) &&
				!i.unavailable &&
				(buildOfFile(i.name)?.arch ?? arch) === arch,
		)
		.sort(
			(a, b) =>
				(b.origin?.makerDate ?? "").localeCompare(a.origin?.makerDate ?? "") ||
				Number(boxOfImage(a) !== "local") - Number(boxOfImage(b) !== "local") ||
				(b.addedAt ?? 0) - (a.addedAt ?? 0),
		)[0];
}

/** "17 Dec 2026", from the maker's `yyyy-mm-dd`. */
export const makerDay = (day: string): string =>
	formatDate(Date.parse(`${day}T12:00:00Z`), "UTC");

/** "today", "1 day old", "12 days old". */
export function ageOf(day: string, now = Date.now()): string {
	const days = Math.floor((now - Date.parse(`${day}T00:00:00Z`)) / DAY_MS);
	return days < 1 ? "today" : days === 1 ? "1 day old" : `${days} days old`;
}

export interface ReadyFetches {
	/** The download of a system that runs, or was started here and has ended, by the system's id. */
	jobOf(id: string): string | undefined;
	/** It runs now, so it cannot be started again. */
	isRunning(id: string): boolean;
	errorOf(id: string): string | undefined;
	start(id: ReadySystemId): Promise<void>;
	/** A download is over: reads again what it changed. */
	ended(jobId: string): void;
}

/** Downloads of ready systems to one box: those started here, and those that run already (started before, or in another window). */
export function useReadyFetches(
	box: string | undefined,
	enabled = true,
): ReadyFetches {
	const queryClient = useQueryClient();
	const [started, setStarted] = useState<Record<string, string>>({});
	const [errors, setErrors] = useState<Record<string, string>>({});
	const [over, setOver] = useState<readonly string[]>([]);
	const running = useQuery({
		queryKey: readyJobsKey,
		queryFn: async () =>
			await trpcClient.jobs.list.query({ active: true, kind: "iso.download" }),
		enabled,
		refetchInterval: useInFrontInterval(JOBS_REFRESH_MS, readyJobsKey),
	});
	const key = (id: string) => `${box ?? "local"}/${id}`;
	const note = (id: string, text: string) =>
		setErrors((all) => ({ ...all, [key(id)]: text }));
	const jobOf = (id: string) =>
		started[key(id)] ??
		// a job does not say its box: one that was not started here is shown for this server
		(box
			? undefined
			: running.data?.find((j) => systemOfFile(j.target ?? "") === id)?.id);
	return {
		jobOf,
		isRunning(id) {
			const jobId = jobOf(id);
			return jobId !== undefined && !over.includes(jobId);
		},
		errorOf: (id) => errors[key(id)] || undefined,
		async start(id) {
			note(id, "");
			try {
				const { jobId } = await trpcClient.iso.ready.get.mutate({
					id,
					...(box ? { box } : {}),
				});
				setStarted((all) => ({ ...all, [key(id)]: jobId }));
			} catch (failure) {
				note(id, messageOf(failure, "The download could not be started."));
			}
		},
		ended(jobId) {
			setOver((all) => [...all, jobId]);
			void queryClient.invalidateQueries({ queryKey: isoListKey });
			void queryClient.invalidateQueries({ queryKey: readyListKey });
			void queryClient.invalidateQueries({ queryKey: readyJobsKey });
		},
	};
}
