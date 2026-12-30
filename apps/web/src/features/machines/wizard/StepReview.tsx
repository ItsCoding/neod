import type { HostCapacity } from "@neo/shared";
import { Switch } from "@/components/ui/fields";
import { Kv } from "@/components/ui/kv";
import { Progress } from "@/components/ui/progress";
import {
	formatBytes,
	formatGiB,
	formatMemoryMiB,
	formatMemorySlider,
} from "@/features/machines/format";
import { systemOf } from "@/features/machines/library/ready";
import {
	OS_DEFAULTS,
	type WizardState,
} from "@/features/machines/wizard/state";

type Props = {
	state: WizardState;
	capacity: HostCapacity;
	/** The data disk the machine\'s disk lies on; left out for the machine storage. */
	placeName?: string;
	/** The box the machine will run on; only with a second box. */
	boxName?: string;
	/** What the box says now about this machine ("Fits. 20 GB of memory ... stay free."); only with a second box. */
	fit?: string;
	/** How the owner will sign in; only when the first start makes a user. */
	signIn?: string;
	/** Whether the copy gets an identity of its own; undefined where that is no question. */
	identity?: boolean;
	onChange: (patch: Partial<WizardState>) => void;
};

const SOURCE_TEXT = (state: WizardState) =>
	state.source === "ready"
		? `${systemOf(state.system ?? "")?.label ?? "Ready system"} (${state.image ?? "not in the library"})`
		: state.source === "iso"
			? `Install from ${state.image ?? "an image"}`
			: state.source === "import"
				? `Import ${state.image ?? "a disk image"}`
				: state.source === "clone"
					? `Clone of ${state.cloneOf ?? "a machine"} (full copy)`
					: "Blank disk";

/** Step 6: the summary, the impact on the host, and "Start after creation". Create is the footer button. */
export function StepReview({
	state,
	capacity,
	placeName,
	boxName,
	fit,
	signIn,
	identity,
	onChange,
}: Props) {
	const os = OS_DEFAULTS[state.os];
	const threadsAfter = capacity.assignedVcpus + state.vcpus;
	const memoryAfter = capacity.assignedMemoryMiB + state.memoryMiB;
	return (
		<div className="stack-16">
			<div className="card">
				<Kv
					items={[
						{ k: "Name", value: state.name, mono: true },
						...(boxName ? [{ k: "Box", value: boxName }] : []),
						...(boxName && fit ? [{ k: "Room on the box", value: fit }] : []),
						{ k: "Source", value: SOURCE_TEXT(state) },
						...(signIn ? [{ k: "Sign-in", value: signIn }] : []),
						...(identity === undefined
							? []
							: [
									{
										k: "Identity",
										value: identity
											? "Its own name, machine ID and SSH host keys"
											: "The same as the machine it is a copy of",
									},
								]),
						{
							k: "Guest OS",
							value: `${os.label}${os.uefi ? " · UEFI" : " · BIOS"}${os.tpm ? " · TPM 2.0" : ""}`,
						},
						{
							k: "Hardware",
							value: `${state.vcpus} vCPU · ${formatMemorySlider(state.memoryMiB / 1024)} RAM`,
						},
						{
							k: "Disk",
							value: `${formatGiB(state.diskGiB)} ${state.diskBus} · qcow2 thin · ${placeName ?? "neo-vms"}`,
						},
						{
							k: "Network",
							value: `${state.network === "bridge" ? "Bridged LAN (br0)" : "NAT (virbr0)"}${state.mac ? ` · ${state.mac}` : " · generated MAC"}`,
						},
					]}
				/>
			</div>
			<div>
				<span className="label">Estimated impact on the host</span>
				<div className="mch-impact mt8">
					<div className="mch-imp">
						<div className="row between">
							<span>vCPU threads assigned</span>
							<b className="mono">
								{capacity.assignedVcpus} → {threadsAfter} / {capacity.threads}
							</b>
						</div>
						<Progress
							thin
							value={Math.min(threadsAfter, capacity.threads)}
							max={capacity.threads}
							kind={threadsAfter > capacity.threads ? "warn" : undefined}
						/>
					</div>
					<div className="mch-imp">
						<div className="row between">
							<span>Memory assigned</span>
							<b className="mono">
								{formatMemoryMiB(capacity.assignedMemoryMiB)} →{" "}
								{formatMemoryMiB(memoryAfter)} /{" "}
								{formatMemoryMiB(capacity.memoryMiB)}
							</b>
						</div>
						<Progress
							thin
							value={Math.min(memoryAfter, capacity.memoryMiB)}
							max={capacity.memoryMiB}
							kind={memoryAfter > capacity.memoryMiB ? "bad" : undefined}
						/>
					</div>
					<div className="mch-imp">
						<div className="row between">
							<span>
								{placeName
									? `Disk on ${placeName} (thin)`
									: "Disk in machine storage (neo-vms, thin)"}
							</span>
							<b className="mono">
								{formatGiB(state.diskGiB)} of{" "}
								{formatBytes(capacity.pool.availableBytes)} free
							</b>
						</div>
					</div>
				</div>
				{threadsAfter > capacity.threads ? (
					<p className="help mt8">
						CPU is shared between machines, so more vCPUs than threads is
						allowed. Busy machines will slow each other down.
					</p>
				) : null}
			</div>
			<div className="fgroup">
				<div className="fgroup-b">
					<Switch
						label="Start after creation"
						desc={
							state.source === "iso"
								? "Boots the installer and opens the console right away."
								: signIn
									? "Starts it and opens its page, which says how far the first start is."
									: "Boots the machine and opens its console."
						}
						checked={state.startAfter}
						onChange={(event) => onChange({ startAfter: event.target.checked })}
					/>
				</div>
			</div>
		</div>
	);
}
