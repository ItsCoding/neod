import type { IsoImage, Machine } from "@neo/shared";
import { Banner } from "@/components/ui/banner";
import { Field, RadioCards, Select } from "@/components/ui/fields";
import type { Source, WizardState } from "@/features/machines/wizard/state";

export const SOURCES: {
	value: Source;
	title: string;
	desc: string;
	icon: "cd" | "hard-drive" | "download" | "copy";
}[] = [
	{
		value: "iso",
		title: "Install from an ISO",
		desc: "Pick an installer from your library and run it in the console.",
		icon: "cd",
	},
	{
		value: "blank",
		title: "Blank disk",
		desc: "Create an empty disk now, attach an installer later.",
		icon: "hard-drive",
	},
	{
		value: "import",
		title: "Import a disk image",
		desc: "Use a disk image from the library.",
		icon: "download",
	},
	{
		value: "clone",
		title: "Clone a machine",
		desc: "Copy an existing machine: a full, independent copy.",
		icon: "copy",
	},
];

type Props = {
	state: WizardState;
	onSourceChange: (source: Source) => void;
	onChange: (patch: Partial<WizardState>) => void;
	isos: readonly IsoImage[];
	machines: readonly Machine[];
};

/** Step 1: where the machine comes from. Switching the source picks that source's default image or machine. */
export function StepSource({
	state,
	onSourceChange,
	onChange,
	isos,
	machines,
}: Props) {
	const installers = isos.filter((i) => i.kind === "installer");
	const disks = isos.filter((i) => i.kind === "disk-image");
	return (
		<div className="stack-16">
			<div className="mch-src">
				<RadioCards
					name="source"
					value={state.source}
					onValueChange={(value) => onSourceChange(value as Source)}
					options={SOURCES}
				/>
			</div>

			{state.source === "iso" ? (
				<Field
					label="Installation image"
					htmlFor="wiz-image"
					help="Images come from your ISO library. You can swap or eject the disc any time in Hardware."
				>
					{installers.length ? (
						<Select
							id="wiz-image"
							value={state.image ?? ""}
							onChange={(event) => onChange({ image: event.target.value })}
							options={installers.map((i) => ({
								value: i.name,
								label: i.name,
							}))}
						/>
					) : (
						<Banner kind="warn">
							The library has no installer yet. Add one in the ISO library, or
							start from a blank disk.
						</Banner>
					)}
				</Field>
			) : null}

			{state.source === "blank" ? (
				<Banner kind="info">
					The machine boots into the UEFI firmware with nothing to boot from.
					Attach an ISO in Hardware when you are ready to install.
				</Banner>
			) : null}

			{state.source === "import" ? (
				<Field
					label="Disk image"
					htmlFor="wiz-import"
					help="neod converts it to qcow2 on import. The image itself stays in the library."
				>
					{disks.length ? (
						<Select
							id="wiz-import"
							value={state.image ?? ""}
							onChange={(event) => onChange({ image: event.target.value })}
							options={disks.map((i) => ({ value: i.name, label: i.name }))}
						/>
					) : (
						<Banner kind="warn">
							The library has no disk image yet. Add one in the ISO library
							first.
						</Banner>
					)}
				</Field>
			) : null}

			{state.source === "clone" ? (
				machines.length ? (
					<Field
						label="Machine to clone"
						htmlFor="wiz-clone"
						help="The clone keeps the guest OS, vCPUs and memory of the original. Its disk is a full copy."
					>
						<Select
							id="wiz-clone"
							value={state.cloneOf ?? ""}
							onChange={(event) => onChange({ cloneOf: event.target.value })}
							options={machines.map((m) => ({
								value: m.name,
								label: `${m.name} · ${m.os.label}`,
							}))}
						/>
					</Field>
				) : (
					<Banner kind="warn">There are no machines to clone yet.</Banner>
				)
			) : null}
		</div>
	);
}
