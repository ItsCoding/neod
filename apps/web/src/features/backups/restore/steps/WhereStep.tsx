import { Banner } from "@/components/ui/banner";
import {
	Checkbox,
	Field,
	Input,
	RadioCards,
	Select,
} from "@/components/ui/fields";
import { Segmented } from "@/components/ui/segmented";
import { formatDateTime } from "../../shell/format";
import {
	copyText,
	dumpsOffered,
	inPlaceBlocker,
	inPlaceText,
	inPlaceWarning,
	isMachine,
	NAME_HINT,
	nameProblem,
	shownBox,
} from "../model";
import type { StepProps } from "../types";

/** The UEFI and TPM choice of a machine restore, with the real banners for each combination. */
function FirmwareBlock({ draft, update }: Pick<StepProps, "draft" | "update">) {
	const over = draft.vm === "over";
	return (
		<div className="bk-fw">
			<Checkbox
				label="Restore UEFI and TPM state"
				desc="The machine comes back as it was, including its TPM keys."
				checked={draft.firmware}
				onChange={(event) => update({ firmware: event.target.checked })}
			/>
			{!draft.firmware && over ? (
				<Banner kind="info" title="The current UEFI and TPM state stays">
					Restoring over the machine does not reset its TPM: it keeps the state
					it has now. To start with a new, empty TPM, restore as a new machine.
				</Banner>
			) : !draft.firmware ? (
				<Banner kind="warn" title="Starting with a fresh TPM">
					The machine gets a new, empty TPM. Windows with BitLocker asks for the
					recovery key on the first start.
				</Banner>
			) : !over ? (
				<p className="bk-help">
					Restoring one backup twice as a new machine gives both machines the
					same TPM secrets.
				</p>
			) : null}
			{draft.firmware ? (
				<p className="bk-help">
					The state is encrypted with the neod key it was backed up with, when
					it was backed up encrypted. If this neod has another key, the restore
					stops before changing anything and you can restore with a fresh TPM
					instead.
				</p>
			) : null}
		</div>
	);
}

function MachineWhere({ item, draft, update, ctx }: StepProps) {
	const over = draft.vm === "over";
	const hasFirmware = ctx.machine
		? ctx.machine.tpm || ctx.machine.firmware !== "bios"
		: true;
	const onHere =
		(over ? ctx.machine?.box : shownBox(draft.box, ctx.machine, ctx.boxes)) ===
		"local";
	const problem = nameProblem(draft.name);
	return (
		<div className="stack-12">
			<p className="bk-q">Restore as</p>
			<Segmented
				label="Restore as"
				value={draft.vm}
				onValueChange={(vm) =>
					update({ vm: vm as "new" | "over", confirm: "" })
				}
				options={[
					{ value: "new", label: "A new machine" },
					{ value: "over", label: "Over the machine" },
				]}
			/>
			<div className="bk-vmw">
				{!over ? (
					<>
						<Field
							label="Name of the new machine"
							htmlFor="bk-restore-name"
							help="Disks that were left out of the backup are not part of the new machine."
							{...(problem ? { error: NAME_HINT } : {})}
						>
							<Input
								id="bk-restore-name"
								mono
								autoComplete="off"
								spellCheck={false}
								invalid={problem !== null}
								value={draft.name}
								onChange={(event) => update({ name: event.target.value })}
							/>
						</Field>
						{ctx.boxes.length > 0 ? (
							<Field
								label="Which box"
								htmlFor="bk-restore-box"
								help="The machine is made on this box, with its disks in that box's storage. The backup is copied over the connection."
							>
								<Select
									id="bk-restore-box"
									value={shownBox(draft.box, ctx.machine, ctx.boxes)}
									onChange={(event) => update({ box: event.target.value })}
									options={[
										{ value: "local", label: ctx.serverName ?? "This server" },
										...ctx.boxes.map((b) => ({ value: b.id, label: b.name })),
									]}
								/>
							</Field>
						) : null}
						<Checkbox
							label="Start it when the restore is done"
							checked={draft.start}
							onChange={(event) => update({ start: event.target.checked })}
						/>
						<Checkbox
							label={`${item.name} is still there`}
							desc="The new machine then gets a name, a machine ID and SSH host keys of its own at its first start. Leave it off when the first machine is gone: the new one goes on in its place."
							checked={draft.ownIdentity}
							onChange={(event) =>
								update({ ownIdentity: event.target.checked })
							}
						/>
					</>
				) : ctx.overBlock ? (
					<Banner
						kind="warn"
						title="Restoring over the machine is not possible"
					>
						{ctx.overBlock}
					</Banner>
				) : (
					<>
						<Banner
							kind="warn"
							title={`The disks of ${item.name} are replaced`}
						>
							The restored disks take over; the machine keeps its name, its
							settings and any disk that was left out of the backup.
						</Banner>
						<Checkbox
							label="Keep the old disks as a safety copy"
							desc="They stay in the storage pool, detached, so you can attach them again. They use space until you delete them."
							checked={draft.keepOld}
							onChange={(event) => update({ keepOld: event.target.checked })}
						/>
					</>
				)}
			</div>
			{onHere && ctx.dataDisks ? (
				<p className="bk-help">
					Each disk goes back to the data disk it was on, or to the system disk
					when that data disk is not connected.
				</p>
			) : null}
			{hasFirmware ? <FirmwareBlock draft={draft} update={update} /> : null}
			{ctx.pools.length > 1 && !over ? (
				<div className="bk-pools">
					<Field
						label="Disk pool"
						htmlFor="bk-restore-pool"
						help="Where the disks of the new machine are created."
					>
						<Select
							id="bk-restore-pool"
							value={draft.pool ?? ctx.pools[0] ?? ""}
							onChange={(event) => update({ pool: event.target.value })}
							options={ctx.pools.map((p) => ({ value: p, label: p }))}
						/>
					</Field>
				</div>
			) : null}
		</div>
	);
}

/** Step 3: where to. A copy by default, or in place; machines choose a new machine or over the machine. */
export function WhereStep(props: StepProps) {
	const { item, draft, update, ctx } = props;
	if (isMachine(item)) return <MachineWhere {...props} />;
	const inPlace = draft.mode === "in-place";
	const point = ctx.points.find((p) => p.pointId === draft.pointId);
	const when = point ? formatDateTime(point.at, ctx.zone) : "this backup";
	const warning = inPlaceWarning(item, when, draft.what, ctx.config, point);
	const blocked = inPlaceBlocker(item, ctx.config, draft.what, point);
	const dumps = dumpsOffered(item, draft, point);
	const stoppedWithDumps =
		inPlace &&
		item.kind === "stack" &&
		draft.what.kind === "whole" &&
		(point?.dumps?.length ?? 0) > 0 &&
		point?.filesStopped === true;
	return (
		<div className="stack-12">
			<p className="bk-q">Where to</p>
			<RadioCards
				name="bk-restore-where"
				value={draft.mode}
				onValueChange={(mode) =>
					update({ mode: mode as "copy" | "in-place", confirm: "" })
				}
				options={[
					{
						value: "copy",
						title: "As a copy",
						desc: copyText(item, draft.what, point, ctx.config),
					},
					{
						value: "in-place",
						title: "In place",
						desc: blocked ?? inPlaceText(item, draft.what, ctx.config, point),
						disabled: blocked !== null,
					},
				]}
			/>
			{inPlace ? (
				<Banner kind="warn" title={warning.title}>
					{warning.text}
				</Banner>
			) : null}
			{dumps.length > 0 ? (
				<Checkbox
					label="Load the database from the dump after the files"
					desc={`This backup was made while ${item.name} ran, so the files of its database (${dumps.join(", ")}) are only as good as after a crash. The dump is consistent: after the files are back, ${dumps.length === 1 ? "it is" : "they are"} loaded into the database, with the other services stopped meanwhile. What the dump holds replaces what is in the database.`}
					checked={draft.loadDumps}
					onChange={(event) => update({ loadDumps: event.target.checked })}
				/>
			) : stoppedWithDumps ? (
				<p className="bk-help">
					{item.name} was stopped while this backup was made, so the files of
					its database are consistent without the dump. To load a dump anyway,
					use Restore on the database under What is included.
				</p>
			) : null}
		</div>
	);
}
