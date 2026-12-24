// The choices of a column: add, colour, order, rename and delete. Lives in the popup of a cell or of a column's header.
// Every step is one change; what is typed and not saved stays here, also when another device changes the column.
import {
	type DbColumn,
	type DbCommand,
	type DbOption,
	NOTES_DB_COLOURS,
} from "@neo/shared";
import {
	type MutableRefObject,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { Icon } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { newOption } from "./columns";
import { newDbId } from "./ids";
import { type Kept, readTyped } from "./kept";
import { NotSaved, Refused } from "./Refused";
import { type Leave, useTypedName } from "./typed-name";

type Mode = "list" | "add" | "rename" | "delete";

export function ChoicesPanel({
	column,
	start,
	blocked,
	change,
	leave,
	databaseId,
	onDone,
}: {
	column: DbColumn;
	/** The choice to begin with. */
	start?: unknown;
	/** Why nothing can be changed just now, which is shown by the popup around this. */
	blocked: boolean;
	change(commands: DbCommand[]): boolean;
	/** Set here: saves what was typed when the popup is left. */
	leave: MutableRefObject<Leave | null>;
	databaseId: string;
	onDone(): void;
}) {
	const options = column.options ?? [];
	const [picked, setPicked] = useState<DbOption | undefined>(
		() => options.find((o) => o.id === start) ?? options[0],
	);
	const addKey = `name:${databaseId}:option-new:${column.id}`;
	// A new choice that could not be saved is at hand again.
	const [mode, setMode] = useState<Mode>(() =>
		readTyped(addKey) ? "add" : "list",
	);
	const field = useRef<Field | null>(null);
	const found = options.find((o) => o.id === picked?.id);
	// While its name is being typed, the choice stays the one it was.
	const selected = found ?? (mode === "rename" ? picked : options[0]);
	const gone = mode === "rename" && picked !== undefined && !found;
	const root = useRef<HTMLDivElement>(null);

	// The buttons that had the focus are gone with the step before.
	useEffect(() => {
		const box = root.current;
		if (!box) return;
		if (mode !== "list") box.querySelector<HTMLElement>("[data-step]")?.focus();
		else if (!box.contains(document.activeElement))
			(
				box.querySelector<HTMLElement>("[data-autofocus]") ??
				box.querySelector<HTMLElement>("button")
			)?.focus();
	}, [mode]);

	const go = (next: Mode) => setMode(next);

	leave.current = Object.assign(() => field.current?.leave() ?? true, {
		discard: () => field.current?.discard(),
	});
	/**
	 * Before something else in this panel: what was typed is saved first, or the step is not made. Where nothing can be
	 * saved any more, the field keeps it or says that it is gone.
	 */
	const settled = () =>
		!field.current?.typed || blocked || gone || field.current.submit();

	const addChoice = (name: string): boolean => {
		const option = newOption(options, name, newDbId);
		if (!option) return true;
		if (
			!options.includes(option) &&
			!change([{ op: "option.add", column: column.id, option }])
		)
			return false;
		setPicked(option);
		return true;
	};
	const renameChoice = (name: string): boolean =>
		!selected ||
		change([
			{ op: "option.change", column: column.id, option: { ...selected, name } },
		]);
	const move = (step: -1 | 1) => {
		if (!selected || blocked) return;
		const at = options.findIndex((o) => o.id === selected.id);
		const to = at + step;
		if (to < 0 || to >= options.length) return;
		change([
			{ op: "option.move", column: column.id, option: selected.id, index: to },
		]);
	};
	const at = options.findIndex((o) => o.id === selected?.id);

	const of = { databaseId, column: column.id, type: column.type };
	const nameField = (
		label: string,
		keptKey: string,
		saved: string,
		what: Kept["what"],
		save: (name: string) => boolean,
		option?: string,
	) => (
		<NameField
			blocked={blocked}
			gone={gone}
			handle={field}
			key={keptKey}
			keptKey={keptKey}
			label={label}
			of={{ ...of, what, option }}
			onDone={() => go("list")}
			save={save}
			saved={saved}
		/>
	);

	return (
		<div ref={root}>
			<div className="menu-h">Choices of “{column.name}”</div>
			{options.length === 0 ? (
				<p className="dim db-note">No choices yet.</p>
			) : null}
			{options.map((option) => (
				<button
					aria-pressed={option.id === selected?.id}
					className="menu-item"
					key={option.id}
					onClick={() => {
						if (!settled()) return;
						setPicked(option);
						go("list");
					}}
					type="button"
				>
					<span className={`db-choice db-c-${option.colour}`}>
						{option.name}
					</span>
				</button>
			))}
			{mode === "add" ? (
				nameField(
					"Name of the new choice",
					addKey,
					"",
					`a new choice of “${column.name}”`,
					addChoice,
				)
			) : blocked ? null : (
				<button
					className="menu-item"
					data-autofocus
					onClick={() => go("add")}
					type="button"
				>
					<Icon name="plus" />
					<span>Add a choice</span>
				</button>
			)}
			{selected && (!blocked || mode === "rename") ? (
				<>
					<div className="menu-sep" />
					<div className="menu-h">Colour of “{selected.name}”</div>
					{/* biome-ignore lint/a11y/useSemanticElements: a row of toggle buttons, not a form */}
					<div aria-label="Colour" className="db-swatches" role="group">
						{NOTES_DB_COLOURS.map((colour) => (
							<button
								aria-label={colour}
								aria-pressed={selected.colour === colour}
								className={`db-c-${colour}`}
								key={colour}
								onClick={() => {
									if (blocked || gone || selected.colour === colour) return;
									change([
										{
											op: "option.change",
											column: column.id,
											option: { ...selected, colour },
										},
									]);
								}}
								title={colour}
								type="button"
							>
								{selected.colour === colour ? (
									<Icon name="check" size="sm" />
								) : (
									"Aa"
								)}
							</button>
						))}
					</div>
					{mode === "rename" ? (
						nameField(
							"Name of the choice",
							`name:${databaseId}:option:${column.id}:${selected.id}`,
							selected.name,
							`the name of the choice “${selected.name}”`,
							renameChoice,
							selected.id,
						)
					) : mode === "delete" ? (
						<div className="db-edit">
							<p>
								Entries that have “{selected.name}” show nothing there any more.
								Undo brings the choice back, and they show it again.
							</p>
							<div className="db-confirm">
								<Button onClick={() => go("list")} size="sm">
									Cancel
								</Button>
								<Button
									data-step
									onClick={() => {
										if (
											change([
												{
													op: "option.delete",
													column: column.id,
													option: selected.id,
												},
											])
										)
											go("list");
									}}
									size="sm"
									variant="danger"
								>
									{`Delete “${selected.name}”`}
								</Button>
							</div>
						</div>
					) : (
						<>
							<button
								aria-disabled={at <= 0}
								className="menu-item"
								onClick={() => move(-1)}
								type="button"
							>
								<Icon name="arrow-up" />
								<span>Move up</span>
							</button>
							<button
								aria-disabled={at >= options.length - 1}
								className="menu-item"
								onClick={() => move(1)}
								type="button"
							>
								<Icon name="arrow-down" />
								<span>Move down</span>
							</button>
							<button
								className="menu-item"
								onClick={() => go("rename")}
								type="button"
							>
								<Icon name="edit" />
								<span>Rename</span>
							</button>
							<button
								className="menu-item is-danger"
								onClick={() => go("delete")}
								type="button"
							>
								<Icon name="trash" />
								<span>Delete the choice</span>
							</button>
						</>
					)}
				</>
			) : null}
			<div className="menu-sep" />
			<button
				className="menu-item"
				onClick={() => {
					if (settled()) onDone();
				}}
				type="button"
			>
				<Icon name="check" />
				<span>Done</span>
			</button>
		</div>
	);
}

type Field = {
	typed: boolean;
	submit(): boolean;
	leave(): boolean;
	discard(): void;
};

/** One typed name of this panel. */
function NameField({
	label,
	handle,
	blocked,
	gone,
	onDone,
	...name
}: Parameters<typeof useTypedName>[0] & {
	label: string;
	blocked: boolean;
	gone: boolean;
	/** Set here, for the panel around the field. */
	handle: MutableRefObject<Field | null>;
	onDone(): void;
}) {
	const field = useTypedName({ ...name, blocked, gone });
	handle.current = field;
	useLayoutEffect(
		() => () => {
			handle.current = null;
		},
		[handle],
	);
	const submit = () => {
		if (field.submit()) onDone();
	};
	const giveUp = () => {
		field.discard();
		onDone();
	};
	return (
		<div className="db-edit">
			<div className="db-edit-row">
				<input
					aria-label={label}
					className="control db-input"
					data-step
					onChange={(event) => field.type(event.target.value)}
					onKeyDown={(event) => {
						if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
						event.preventDefault();
						submit();
					}}
					value={field.draft}
				/>
				<Button
					disabled={blocked || gone}
					onClick={submit}
					size="sm"
					variant="primary"
				>
					Save
				</Button>
			</div>
			{gone ? (
				<p className="err" role="alert">
					This choice was deleted meanwhile.
				</p>
			) : field.problem ? (
				<Refused onDiscard={giveUp} problem={field.problem} />
			) : field.found ? (
				<NotSaved now={field.now} onDiscard={giveUp} />
			) : null}
		</div>
	);
}
