import type { ActivitySources } from "@neo/shared";
import { Banner } from "@/components/ui/banner";

// The hardware summary is shown by the Hardware tab itself (per-source detail), not by these banners.
type Source = Exclude<keyof ActivitySources, "hardware">;

const FIX: Record<Source, string> = {
	cgroups:
		"Per-machine and per-container numbers come from cgroup v2. On the host, `stat -fc %T /sys/fs/cgroup` prints cgroup2fs when it is mounted.",
	docker: "Container numbers come from Docker.",
	libvirt: "Machine disk and network numbers come from libvirt.",
};

const TITLE: Record<Source, string> = {
	cgroups: "No cgroup numbers",
	docker: "Docker numbers are not available",
	libvirt: "Machine numbers are not available",
};

/**
 * What is missing and why, for the sources a tab depends on. A source that answers (even with a note) shows nothing when it
 * is fine; a source that is off or failing becomes an explanation with the fix, never an error page.
 */
export function SourceNotes({
	sources,
	only,
}: {
	sources: ActivitySources | undefined;
	only: Source[];
}) {
	if (!sources) return null;
	return (
		<>
			{only.map((name) => {
				const s = sources[name];
				if (s.ok && !s.reason) return null;
				return (
					<Banner
						key={name}
						kind={s.ok ? "info" : "warn"}
						title={s.ok ? undefined : TITLE[name]}
					>
						{s.reason ?? ""} {s.ok ? "" : FIX[name]}
					</Banner>
				);
			})}
		</>
	);
}
