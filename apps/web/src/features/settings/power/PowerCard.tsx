import { type HostPowerAction, kernelHoldText } from "@neo/shared";
import { type ReactNode, useEffect, useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Kv } from "@/components/ui/kv";
import { useViewLevel } from "@/features/access/FullAccessOnly";
import { momentText } from "@/features/diskuse/format";
import { useFeatures } from "@/lib/features";
import { formatZoneDateTime } from "@/lib/format";
import { useHostInfo } from "@/lib/host";
import { formatUptime } from "../about/ServerCard";
import type { SettingsBox } from "../boxes/useSettingsBox";
import { useWake } from "../boxes/useWake";
import { useAptStatus } from "../updates/queries";
import { follow } from "./following";
import { NEEDS_FULL, PowerDialog } from "./PowerDialog";
import { PowerRunView } from "./PowerRunView";
import { isRunning, useImpact, usePowerStatus, useServices } from "./queries";

/** How long a run that went well is still told of. */
const TOLD_MS = 10 * 60_000;

/** Whether this server waits for a restart after its last updates. */
function RestartNeeded() {
	const { data } = useAptStatus();
	if (!data) return null;
	if (data.kernelHold) {
		const { title, detail } = kernelHoldText(data.kernelHold);
		return (
			<Banner kind="warn" title={title}>
				{detail}
			</Banner>
		);
	}
	if (!data.reboot.required) return null;
	const { packages } = data.reboot;
	return (
		<Banner kind="warn" title="A restart is needed">
			Updates that are installed take effect only after it
			{packages.length > 0 ? `: ${packages.join(", ")}` : ""}.
		</Banner>
	);
}

function NeededWord() {
	const { data, isError } = useAptStatus();
	if (isError) return "Not known";
	if (!data) return "…";
	if (data.kernelHold) return "Not advised now";
	return data.reboot.required ? "Yes" : "No";
}

/** Why a box does not answer, and the one thing that can be done about it from here. */
function Away({ box, off }: { box: SettingsBox; off: number | null }) {
	const timeZone = useHostInfo().data?.timeZone;
	const viewOnly = useViewLevel("settings");
	const wake = useWake();
	const { view, name } = box;
	if (!view) return null;
	if (view.link === "mismatch")
		return (
			<Banner kind="info" title={`${name} is on another release`}>
				{view.update && view.update.step !== "failed"
					? "neod is updating it now. It can be restarted when that is done."
					: "It can be restarted from here once it runs the same release. See Settings › Boxes."}
			</Banner>
		);
	const since = momentText(off ?? view.since, timeZone);
	return (
		<Banner
			kind={off === null ? "warn" : "info"}
			title={
				off !== null
					? `Switched off by you ${since}`
					: view.link === "refused"
						? `${name} was refused`
						: view.link === "connecting"
							? `Connecting to ${name}`
							: `${name} has been offline since ${since}`
			}
			action={
				view.link === "offline" && view.canWake ? (
					<Button
						variant="primary"
						size="sm"
						icon="zap"
						loading={wake.isPending}
						disabledReason={viewOnly ? NEEDS_FULL : undefined}
						onClick={() => wake.mutate(view)}
					>
						Wake {name}
					</Button>
				) : undefined
			}
		>
			{view.link === "refused"
				? `${view.reason ?? "It is not trusted any more"}. See Settings › Boxes.`
				: view.canWake
					? "neod can send it a wake signal, which works if its network card allows that. Otherwise press its power button."
					: "It can be restarted from here when it answers again. If it is switched off, press its power button."}
		</Banner>
	);
}

/** Settings > Power & services: since when a computer is on, whether it needs a restart, and the two buttons. */
export function PowerCard({ box }: { box: SettingsBox }) {
	const { id, name, own, online } = box;
	const features = useFeatures();
	const viewOnly = useViewLevel("settings");
	const timeZone = useHostInfo().data?.timeZone;
	const services = useServices(id).data;
	const status = usePowerStatus().data;
	const [asking, setAsking] = useState<HostPowerAction>();
	const waits =
		useImpact("local", "reboot", { enabled: own }).data?.unlock ?? null;
	const run = status?.run?.box === id ? status.run : undefined;
	const elsewhere =
		isRunning(status?.run) && status?.run?.box !== id ? status?.run : undefined;
	const expected = status?.expected.find((e) => e.box === id);

	// a page that was loaded while this server is on its way down
	useEffect(() => {
		if (run) follow(run);
	}, [run]);

	const startedAt = online ? services?.startedAt : null;
	const facts: { k: string; value: ReactNode }[] = [{ k: "Name", value: name }];
	if (startedAt)
		facts.push(
			{
				k: "Running for",
				value: formatUptime(Math.max(0, (Date.now() - startedAt) / 1000)),
			},
			{
				k: "Last start",
				value: timeZone
					? formatZoneDateTime(startedAt, timeZone)
					: momentText(startedAt, undefined),
			},
		);
	else if (online)
		facts.push({ k: "Last start", value: services ? "Not known" : "…" });
	const needed = own && features?.includes("updates");
	if (needed) facts.push({ k: "Restart needed", value: <NeededWord /> });
	else if (!own && online)
		facts.push({
			k: "Restart needed",
			value: `Not known: neod looks for that only on its own server`,
		});
	if (waits)
		facts.push({
			k: "At the start",
			value: "Waits for the password of its system disk",
		});

	const why = viewOnly
		? NEEDS_FULL
		: !online
			? `${name} does not answer.`
			: isRunning(run)
				? "This is under way already."
				: elsewhere
					? `Wait until ${elsewhere.name} is done.`
					: undefined;
	const told =
		run &&
		(run.state !== "done" || Date.now() - (run.endedAt ?? 0) < TOLD_MS) &&
		// the notice below says it, with the button that wakes it
		!(run.state === "done" && run.action === "poweroff" && !online);
	return (
		<Card
			title="Power"
			className="pw-card"
			footer={
				<div className="pw-acts">
					<Button
						icon="restart"
						disabledReason={why}
						onClick={() => setAsking("reboot")}
					>
						Restart…
					</Button>
					<Button
						variant="danger"
						icon="power"
						disabledReason={why}
						onClick={() => setAsking("poweroff")}
					>
						Shut down…
					</Button>
					{why ? <span className="pw-why">{why}</span> : null}
				</div>
			}
		>
			<div className="stack-16">
				{told ? <PowerRunView run={run} /> : null}
				{online || isRunning(run) ? null : (
					<Away
						box={box}
						off={expected?.action === "poweroff" ? expected.at : null}
					/>
				)}
				{needed ? <RestartNeeded /> : null}
				<Kv items={facts} compact />
			</div>
			{asking ? (
				<PowerDialog
					box={id}
					name={name}
					action={asking}
					onClose={() => setAsking(undefined)}
				/>
			) : null}
		</Card>
	);
}
