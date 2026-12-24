import { Kv } from "@/components/ui/kv";
import { SectionHead } from "@/components/ui/page-header";
import type { useHostInfo } from "@/lib/host";

type HostInfo = NonNullable<ReturnType<typeof useHostInfo>["data"]>;

/** "3 days, 4 hours", "3 hours, 5 minutes", "5 minutes". */
export function formatUptime(seconds: number): string {
	const days = Math.floor(seconds / 86_400);
	const hours = Math.floor((seconds % 86_400) / 3_600);
	const minutes = Math.floor((seconds % 3_600) / 60);
	const plural = (n: number, word: string) =>
		`${n} ${word}${n === 1 ? "" : "s"}`;
	if (days > 0) return `${plural(days, "day")}, ${plural(hours, "hour")}`;
	if (hours > 0)
		return `${plural(hours, "hour")}, ${plural(minutes, "minute")}`;
	return plural(minutes, "minute");
}

/** The platform name the server reports for a development host, in words ("darwin" is macOS); a distribution's own name stays. */
const OS_NAME: Record<string, string> = {
	darwin: "macOS",
	linux: "Linux",
	win32: "Windows",
	freebsd: "FreeBSD",
};
export const osName = (os: string): string => OS_NAME[os.toLowerCase()] ?? os;

/** The facts of this server on Settings > About: host name, OS, kernel, time zone and uptime (`host.info`). */
export function ServerCard({ host }: { host: HostInfo }) {
	return (
		<section aria-label="This server">
			<SectionHead title="This server" />
			<div className="card card-b">
				<Kv
					items={[
						{ k: "Host name", value: host.hostname, mono: true },
						{ k: "Operating system", value: osName(host.os) },
						{ k: "Kernel", value: host.kernel, mono: true },
						{ k: "Time zone", value: host.timeZone },
						{ k: "Uptime", value: formatUptime(host.uptimeSeconds) },
					]}
				/>
			</div>
		</section>
	);
}
