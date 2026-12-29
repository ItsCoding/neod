import type { BoxId, BoxView, IsoImage, Machine, ReadyArch } from "@neo/shared";
import { Banner } from "@/components/ui/banner";
import { Field, RadioCards, Select } from "@/components/ui/fields";
import { IdentityChoice } from "@/features/machines/IdentityChoice";
import { boxOfImage } from "@/features/machines/library/image-boxes";
import { ReadySource } from "@/features/machines/wizard/ReadySource";
import {
	isUsable,
	type Source,
	type WizardState,
} from "@/features/machines/wizard/state";

export const SOURCES: {
	value: Source;
	title: string;
	desc: string;
	icon: "layers" | "cd" | "hard-drive" | "download" | "copy";
}[] = [
	{
		value: "ready",
		title: "Ready system",
		desc: "Debian, Ubuntu and others, without an installer. You choose the user.",
		icon: "layers",
	},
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
	/** Every box, only with a second one: each image then says where it lies. */
	boxes?: readonly BoxView[];
	/** Ready systems are offered (they are downloads from the internet). */
	ready?: boolean;
	/** The processor of this computer: a ready system has a build for each. */
	arch: ReadyArch;
	/** Whether a clone gets an identity of its own. */
	identity?: boolean;
};

/** One option per image name, whichever boxes hold it; a half copy is not offered. */
function imageOptions(
	images: readonly IsoImage[],
	boxes: readonly BoxView[] | undefined,
): { value: string; label: string }[] {
	const usable = images.filter(isUsable);
	return [...new Set(usable.map((i) => i.name))].map((name) => {
		if (!boxes) return { value: name, label: name };
		const holding = usable
			.filter((i) => i.name === name && i.pool === "neo-iso")
			.map((i) => boxOfImage(i));
		const where = boxes
			.filter((b) => holding.includes(b.id as BoxId))
			.map((b) => b.name);
		// files of one name need not be one file: the machine's own box then decides which one it gets
		const sizes = new Set(
			usable.filter((i) => i.name === name).map((i) => i.sizeBytes),
		);
		const differ = sizes.size > 1 ? " · different files" : "";
		return {
			value: name,
			label: `${name} · ${where.length ? where.join(", ") : "NAS"}${differ}`,
		};
	});
}

/** Step 1: where the machine comes from. Switching the source picks that source's default image or machine. */
export function StepSource({
	state,
	onSourceChange,
	onChange,
	isos,
	machines,
	boxes,
	ready = false,
	arch,
	identity,
}: Props) {
	const cloned = machines.find((m) => m.name === state.cloneOf);
	const installers = imageOptions(
		isos.filter((i) => i.kind === "installer"),
		boxes,
	);
	const disks = imageOptions(
		isos.filter((i) => i.kind === "disk-image"),
		boxes,
	);
	return (
		<div className="stack-16">
			<div className="mch-src">
				<RadioCards
					name="source"
					value={state.source}
					onValueChange={(value) => onSourceChange(value as Source)}
					options={SOURCES.filter((s) => ready || s.value !== "ready")}
				/>
			</div>

			{state.source === "ready" ? (
				<ReadySource
					system={state.system}
					isos={isos}
					arch={arch}
					onSystem={(system) => onChange({ system })}
				/>
			) : null}

			{state.source === "iso" ? (
				<Field
					label="Installation image"
					htmlFor="wiz-image"
					help="Images come from your disk image library. You can swap or eject the disc any time in Hardware."
				>
					{installers.length ? (
						<Select
							id="wiz-image"
							value={state.image ?? ""}
							onChange={(event) => onChange({ image: event.target.value })}
							options={installers}
						/>
					) : (
						<Banner kind="warn">
							The library has no installer yet. Add one in the disk image
							library, or start from a blank disk.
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
							options={disks}
						/>
					) : (
						<Banner kind="warn">
							The library has no disk image yet. Add one in the disk image
							library first.
						</Banner>
					)}
				</Field>
			) : null}

			{state.source === "clone" ? (
				machines.length ? (
					<>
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
						{cloned ? (
							<IdentityChoice
								source={cloned.name}
								family={cloned.os.family}
								checked={identity === true}
								onChange={(ownIdentity) => onChange({ ownIdentity })}
							/>
						) : null}
					</>
				) : (
					<Banner kind="warn">There are no machines to clone yet.</Banner>
				)
			) : null}
		</div>
	);
}
