import type { HostCapacity } from "@neo/shared";
import { Icon } from "@/components/icons";
import { Field, Input, Slider } from "@/components/ui/fields";
import { Progress } from "@/components/ui/progress";
import {
	formatMemoryMiB,
	formatMemorySlider,
} from "@/features/machines/format";
import type { WizardState } from "@/features/machines/wizard/state";
import { nameError, ramFit } from "@/features/machines/wizard/validate";

const VCPU_MAX = 16;

/** Topology text of a vCPU count, as the dummy wrote it. */
export const topology = (n: number) =>
	n >= 2 && n % 2 === 0
		? `1 socket · ${n / 2} ${n === 2 ? "core" : "cores"} · 2 threads`
		: `1 socket · ${n} core${n > 1 ? "s" : ""} · 1 thread`;

type Props = {
	state: WizardState;
	capacity: HostCapacity;
	taken: readonly string[];
	/** Error the server gave for the name (CONFLICT), shown until the name changes. */
	serverError: string | null;
	onChange: (patch: Partial<WizardState>) => void;
};

/** Step 3: name, vCPUs and memory, with the host fit. */
export function StepHardware({
	state,
	capacity,
	taken,
	serverError,
	onChange,
}: Props) {
	const live = state.name ? nameError(state.name, taken) : null;
	const nameMessage = serverError ?? live;
	const fit = ramFit(state.memoryMiB, capacity);
	const assigned = capacity.assignedVcpus;
	const after = assigned + state.vcpus;
	const over = after > capacity.threads;
	const gb = state.memoryMiB / 1024;
	const maxGb = Math.floor(capacity.memoryMiB / 1024);

	return (
		<div className="stack-16">
			<Field label="Name" htmlFor="wiz-name" error={nameMessage ?? undefined}>
				<Input
					id="wiz-name"
					name="name"
					mono
					value={state.name}
					placeholder="media-server"
					invalid={Boolean(nameMessage)}
					onChange={(event) => onChange({ name: event.target.value })}
				/>
			</Field>

			<Field
				label="vCPUs"
				help={
					<>
						<Icon name="cpu" size="sm" /> Topology{" "}
						<b className="mono">{topology(state.vcpus)}</b>.{" "}
						{over
							? `The host has ${capacity.threads} threads and ${assigned} are already assigned, so vCPUs will be shared (${(after / capacity.threads).toFixed(1)}× oversubscribed). Fine for light workloads.`
							: `The host has ${capacity.threads} threads, ${assigned} assigned so far.`}
					</>
				}
			>
				<Slider
					label="Virtual CPUs"
					name="vcpus"
					min={1}
					max={VCPU_MAX}
					step={1}
					value={state.vcpus}
					unit="vCPU"
					marks={["1", "4", "8", "12", String(VCPU_MAX)]}
					onValueChange={(vcpus) => onChange({ vcpus })}
				/>
			</Field>

			<Field label="Memory">
				<Slider
					label="Memory in gigabytes"
					name="memory"
					min={1}
					max={maxGb}
					step={0.25}
					format={formatMemorySlider}
					value={gb}
					marks={[formatMemorySlider(1), formatMemorySlider(maxGb)]}
					onValueChange={(value) =>
						onChange({ memoryMiB: Math.round(value * 4) * 256 })
					}
				/>
			</Field>
			<div className={`mch-fit is-${fit.state}`}>
				<span className="mch-fit-ic">
					<Icon
						name={
							fit.state === "fits"
								? "check-circle"
								: fit.state === "tight"
									? "alert-triangle"
									: "x-circle"
						}
					/>
				</span>
				<div className="grow min0">
					<p>
						{fit.state === "fits" ? (
							<>
								<b>Fits.</b> {formatMemorySlider(gb)} of the{" "}
								{formatMemoryMiB(fit.freeMiB)} still unassigned.{" "}
								{formatMemoryMiB(fit.leftMiB)} stay free for the next machine.
							</>
						) : fit.state === "tight" ? (
							<>
								<b>Tight.</b> Leaves only{" "}
								{formatMemoryMiB(Math.max(0, fit.leftMiB))} unassigned. The host
								and Docker need room too, so avoid running everything at once.
							</>
						) : (
							<>
								<b>Does not fit.</b> {formatMemorySlider(gb)} requested but only{" "}
								{formatMemoryMiB(fit.freeMiB)} are unassigned. Lower it, or shut
								down and shrink another machine.
							</>
						)}
					</p>
					<Progress
						thin
						value={
							capacity.assignedMemoryMiB +
							Math.min(state.memoryMiB, Math.max(0, fit.freeMiB))
						}
						max={capacity.memoryMiB}
					/>
				</div>
			</div>
		</div>
	);
}
