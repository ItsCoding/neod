import type { MachineDetail, MachineLogLine } from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Chips } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Empty } from "@/components/ui/empty";
import { Input } from "@/components/ui/fields";
import { type LogLine, LogViewer } from "@/components/ui/log-viewer";
import { Segmented } from "@/components/ui/segmented";
import { useFeatureIds } from "@/features/machines/detail/queries";
import { formatClock } from "@/features/machines/format";
import { useHostInfo } from "@/lib/host";
import { trpcClient } from "@/lib/trpc";
import { usePower } from "../useMachines";

type Source = "events" | "agent" | "qemu";
type Level = "all" | "warn" | "error";

const LINES = 500;
const REFRESH_MS = 5000;

const LEVELS: Record<Level, (line: MachineLogLine) => boolean> = {
	all: () => true,
	warn: (l) => l.level !== "info",
	error: (l) => l.level === "error",
};

const VIEW_LEVEL = { info: "INFO", warn: "WARN", error: "ERROR" } as const;

/** Events of the machine (what neo and libvirt did), the guest agent's messages and, with `machines.qemu-log`, the QEMU log; a text and level filter. */
export function LogsTab({ m }: { m: MachineDetail }) {
	const timeZone = useHostInfo().data?.timeZone;
	const power = usePower();
	const qemuLog = useFeatureIds().data?.includes("machines.qemu-log") === true;
	const [source, setSource] = useState<Source>("events");
	const [level, setLevel] = useState<Level>("all");
	const [filter, setFilter] = useState("");
	const running = m.state === "running";
	const agentOff = source === "agent" && !running;

	const logs = useQuery({
		queryKey: ["machines", "logs", m.name, source, LINES],
		queryFn: (): Promise<MachineLogLine[]> =>
			trpcClient.machines.logs.query({ name: m.name, source, lines: LINES }),
		enabled: !agentOff,
		refetchInterval: running ? REFRESH_MS : false,
	});

	const needle = filter.trim().toLowerCase();
	const all = logs.data ?? [];
	const shown = all.filter(
		(line) =>
			LEVELS[level](line) &&
			(needle === "" ||
				`${line.source} ${line.message}`.toLowerCase().includes(needle)),
	);
	const lines: LogLine[] = shown.map((line) => ({
		t: formatClock(line.at, timeZone, true),
		level: VIEW_LEVEL[line.level],
		msg: source === "events" ? `${line.source}: ${line.message}` : line.message,
	}));
	const title = {
		events: `${m.name} · events`,
		agent: `qemu-guest-agent · ${m.name}`,
		qemu: `qemu · ${m.name}`,
	}[source];

	return (
		<>
			<div className="mch-logbar">
				<Segmented
					label="Log source"
					size="md"
					value={source}
					onValueChange={(next) => setSource(next as Source)}
					options={[
						{ value: "events", label: "Events" },
						{ value: "agent", label: "Guest agent" },
						...(qemuLog ? [{ value: "qemu", label: "QEMU" }] : []),
					]}
				/>
				<div className="mch-logf">
					<Chips
						label="Level"
						value={level}
						onValueChange={(next) => setLevel(next as Level)}
						options={[
							{ value: "all", label: "All" },
							{ value: "warn", label: "Warnings" },
							{ value: "error", label: "Errors" },
						]}
					/>
					<div className="mch-search">
						<Input
							type="search"
							icon="search"
							aria-label="Filter lines"
							placeholder="Filter lines…"
							value={filter}
							onChange={(event) => setFilter(event.target.value)}
						/>
					</div>
				</div>
			</div>
			{agentOff ? (
				<Banner
					kind="info"
					title="Guest agent is not reachable"
					action={
						<Button
							size="sm"
							icon="play"
							onClick={() => void power(m.name, "start")}
						>
							Start machine
						</Button>
					}
				>
					{m.name} is stopped, so there is no agent to talk to. Start the
					machine to see its messages.
				</Banner>
			) : logs.isError ? (
				<Banner kind="error" title="Could not load the log">
					{logs.error instanceof Error ? logs.error.message : "Try again."}
				</Banner>
			) : lines.length > 0 ? (
				<LogViewer
					lines={lines}
					title={title}
					sub={`${lines.length} of ${all.length} lines${needle || level !== "all" ? " · filtered" : ""}`}
					height={440}
					follow={source !== "events"}
				/>
			) : (
				<Empty
					icon="search"
					title={all.length === 0 ? "Nothing logged yet" : "No lines match"}
					text={
						all.length === 0
							? "Lines show up here as the machine does things."
							: "Try another level or clear the search."
					}
					actions={
						all.length > 0 ? (
							<Button
								onClick={() => {
									setLevel("all");
									setFilter("");
								}}
							>
								Clear filters
							</Button>
						) : undefined
					}
				/>
			)}
		</>
	);
}
