import {
	BoxName,
	type BoxView,
	type Color,
	LOCAL_DEFAULT_COLOR,
} from "@neo/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useId, useState } from "react";
import { BoxChip, BoxTile } from "@/components/BoxChip";
import { ColourField } from "@/components/ColourField";
import { Icon } from "@/components/icons";
import { TabPreview } from "@/components/TabPreview";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Input } from "@/components/ui/fields";
import { targetsKey } from "@/features/terminal/queries";
import { errorText } from "@/lib/errors";
import { hostInfoKey } from "@/lib/host";
import { trpcClient } from "@/lib/trpc";
import { boxesKey } from "./queries";

const NAME_MAX = 40;

/**
 * Why a new name cannot be used, or nothing. A name that stays as it is is not looked at: the colour alone can be changed for a
 * computer whose name is longer than a new one may be (this server is called by its host name until the owner names it).
 */
export function newNameProblem(
	box: Pick<BoxView, "id" | "name">,
	boxes: readonly Pick<BoxView, "id" | "name">[],
	typed: string,
): string | undefined {
	const name = typed.trim();
	if (!name) return "Give it a name.";
	if (name === box.name) return undefined;
	const length = [...name].length;
	if (length > NAME_MAX)
		return `At most ${NAME_MAX} characters. This has ${length}.`;
	const lower = name.toLowerCase();
	if (
		lower === "local" ||
		boxes.some((b) => b.id !== box.id && b.name.toLowerCase() === lower)
	)
		return "That name is already in use.";
	return BoxName.safeParse(name).success
		? undefined
		: "Use letters, digits, spaces, dots and dashes.";
}

/**
 * "Edit…" on a box card, this server's too: the name and colour neod shows for that computer, with a preview. A dialog, on a
 * phone a sheet. Only what was changed is sent as new: an untouched name is left out.
 */
export function EditBoxDialog({
	box,
	boxes,
}: {
	box: BoxView;
	/** This server and every box, for the names that are taken. */
	boxes: readonly BoxView[];
}) {
	const queryClient = useQueryClient();
	const form = useId();
	const field = useId();
	const [open, setOpen] = useState(false);
	/** What was typed or picked; until then the dialog follows the box. */
	const [typed, setTyped] = useState<string>();
	const [picked, setPicked] = useState<Color | null>();
	const name = typed ?? box.name;
	const self = box.id === "local";
	/** What the colour field shows and what is saved; null: this server with no colour of its own. */
	const color =
		picked !== undefined
			? picked
			: self && !box.colorPicked
				? null
				: box.color;
	/** The card always has a colour; a tab only once there is something to tell apart. */
	const onCard = color ?? LOCAL_DEFAULT_COLOR;
	const onTab = color ?? (boxes.length > 1 ? LOCAL_DEFAULT_COLOR : undefined);
	const problem =
		typed === undefined ? undefined : newNameProblem(box, boxes, typed);
	const shown = name.trim() || box.name;

	const save = useMutation({
		mutationFn: () =>
			trpcClient.boxes.rename.mutate({
				id: box.id,
				color,
				...(name.trim() === box.name ? {} : { name: name.trim() }),
			}),
		onSuccess: () => {
			setOpen(false);
			// every list that names a box reads these; nothing pushes the terminal's targets
			void queryClient.invalidateQueries({ queryKey: boxesKey });
			void queryClient.invalidateQueries({ queryKey: targetsKey });
			// the menu bar and Home name this server from `host.info`
			if (box.id === "local")
				void queryClient.invalidateQueries({ queryKey: hostInfoKey });
		},
	});
	const submit = (event: FormEvent) => {
		event.preventDefault();
		if (!problem && !save.isPending) save.mutate();
	};

	return (
		<Dialog
			open={open}
			onOpenChange={(next) => {
				if (!next && save.isPending) return;
				if (next) {
					setTyped(undefined);
					setPicked(undefined);
					save.reset();
				}
				setOpen(next);
			}}
			trigger={
				<Button size="sm" icon="edit" aria-label={`Edit ${box.name}`}>
					Edit…
				</Button>
			}
			title={`Edit ${box.name}`}
			subtitle="The name and colour neod shows for this computer."
			icon={self ? "server" : "box"}
			size="sm"
			closeDisabled={save.isPending}
			footer={
				<>
					<Button disabled={save.isPending} onClick={() => setOpen(false)}>
						Cancel
					</Button>
					<Button
						variant="primary"
						type="submit"
						form={form}
						loading={save.isPending}
						disabled={Boolean(problem)}
					>
						Save
					</Button>
				</>
			}
		>
			<form id={form} className="bx-edit" onSubmit={submit} noValidate>
				<div className="field">
					<label className="label" htmlFor={field}>
						Name
					</label>
					<Input
						id={field}
						mono
						data-autofocus
						invalid={Boolean(problem)}
						aria-invalid={Boolean(problem)}
						value={name}
						autoComplete="off"
						spellCheck={false}
						onChange={(event) => setTyped(event.target.value)}
					/>
					{problem ? (
						<span className="err" role="alert">
							<Icon name="alert-triangle" size="xs" />
							{problem}
						</span>
					) : null}
					<p className="bx-note">
						<Icon name="info" size="xs" />
						Only what neod shows changes. The computer’s network name and its
						backup folders stay as they are.
					</p>
				</div>
				<div className="field">
					<ColourField
						value={color}
						onChange={setPicked}
						sample={shown}
						none={self}
					/>
				</div>
				<div className="field">
					<span className="label">How it will look</span>
					<div className="bx-preview">
						<BoxChip name={shown} color={onCard} large />
						<BoxTile color={onCard} local={self} />
						<TabPreview
							color={onTab}
							icon={self ? "server" : "box"}
							name={shown}
						/>
					</div>
				</div>
				{save.isError ? (
					<div className="mt16">
						<Banner kind="error" title="Not saved">
							{errorText(save.error)}
						</Banner>
					</div>
				) : null}
			</form>
		</Dialog>
	);
}
