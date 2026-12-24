import {
	type Color,
	type ColorTheme,
	HexColor,
	NAMED_COLORS,
	shownColor,
} from "@neo/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import clsx from "clsx";
import {
	type CSSProperties,
	type KeyboardEvent,
	useCallback,
	useEffect,
	useId,
	useRef,
	useState,
} from "react";
import { errorText } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";
import { colourMark } from "./colour";
import { Icon } from "./icons";
import { Button } from "./ui/button";
import "./colour-field.css";

export const customColoursKey = ["look", "custom"] as const;

/** Where "Custom…" starts while the colour now is a named one. */
const FIRST_PICK: HexColor = "#c2571f";
const THEMES: readonly ColorTheme[] = ["dark", "light"];
const MODE = {
	dark: { title: "In dark mode", moved: "Made lighter" },
	light: { title: "In light mode", moved: "Made darker" },
};

/** What a colour is called: the name of a named one, else its code. */
export const colourName = (color: Color): string =>
	NAMED_COLORS.find((c) => c.id === color)?.name ?? `Custom ${color}`;

const isHex = (color: Color | null): color is HexColor =>
	color?.startsWith("#") === true;

/** An own colour that is drawn differently from how it was picked says so, in the theme where that happens. */
function AdjustedNote({ color }: { color: HexColor }) {
	return THEMES.map((theme) =>
		shownColor(color, theme) === color ? null : (
			<span key={theme} className={`cf-note-${theme}`}>
				{" "}
				Drawn a little{" "}
				{theme === "dark" ? "lighter in dark" : "darker in light"} mode, so you
				can still see it.
			</span>
		),
	);
}

/**
 * The colour of a box, a machine or a saved server: the 20 named ones, the owner's own colours, and "Custom…". The swatches are
 * one radio group, so the arrow keys walk through them. With `like` the field offers "Like its box" as well, with `none` "No
 * colour" (both the value `null`). The list of own colours is the server's and is shared by every such field.
 */
export function ColourField<V extends Color | null>({
	value,
	onChange,
	onCommit,
	sample,
	like,
	none,
}: {
	value: V;
	onChange: (colour: Color | V) => void;
	/**
	 * For a field that saves at once: told when a choice is made. That is right away for a click or a tap; a colour that the
	 * arrow keys walked to counts on Enter, Space or when the swatches are left.
	 */
	onCommit?: (colour: Color | V) => void;
	/** The name the preview of an own colour is shown with. */
	sample: string;
	/** A machine: what "Like its box" stands for. No `color` while the boxes cannot be read. */
	like?: { color?: Color };
	/** This server, which needs no colour while there is nothing to tell it apart from. */
	none?: boolean;
}) {
	const group = useId();
	const root = useRef<HTMLFieldSetElement>(null);
	const queryClient = useQueryClient();
	const custom = useQuery({
		queryKey: customColoursKey,
		queryFn: (): Promise<HexColor[]> => trpcClient.look.custom.list.query(),
	});
	const saved = custom.data ?? [];
	// a colour in use that was removed from the list is still shown, to be seen as selected
	const own =
		isHex(value) && !saved.includes(value) ? [...saved, value] : saved;

	/** The text of the code field; absent while the panel is closed. */
	const [typed, setTyped] = useState<string>();
	/** The last complete code: what the browser's colour input and the preview show. */
	const [picked, setPicked] = useState<HexColor>(FIRST_PICK);
	const code = HexColor.safeParse(typed?.trim().toLowerCase());
	const [focus, setFocus] = useState<Color>();
	useEffect(() => {
		if (!focus) return;
		root.current
			?.querySelector<HTMLElement>(`input[value="${focus}"]`)
			?.focus();
		setFocus(undefined);
	}, [focus]);

	/** An arrow key is what moves the selection now, so the pick is not a choice yet. */
	const arrows = useRef(false);
	/** What the arrow keys walked to and `onCommit` was not told of. */
	const walked = useRef<{ colour: Color | V }>(undefined);
	const committer = useRef(onCommit);
	committer.current = onCommit;
	const commit = useCallback(() => {
		const last = walked.current;
		walked.current = undefined;
		if (last) committer.current?.(last.colour);
	}, []);
	// a field that goes away (another page, by a shortcut) is left too
	useEffect(() => commit, [commit]);
	const choose = (colour: Color | V) => {
		onChange(colour);
		walked.current = arrows.current ? { colour } : undefined;
		if (!arrows.current) onCommit?.(colour);
	};
	const isSwatch = (element: EventTarget | null) =>
		element instanceof HTMLInputElement && element.name === group;

	const add = useMutation({
		mutationFn: (color: HexColor) =>
			trpcClient.look.custom.add.mutate({ color }),
		onSuccess: (list, color) => {
			queryClient.setQueryData(customColoursKey, list);
			setTyped(undefined);
			choose(color);
			setFocus(color);
		},
	});
	const remove = useMutation({
		mutationFn: (color: HexColor) =>
			trpcClient.look.custom.remove.mutate({ color }),
		onSuccess: (list) => {
			queryClient.setQueryData(customColoursKey, list);
			if (list.length === 0) setRemoving(false);
			// the button that was pressed is gone with its colour: on to "Done", or to "Custom…" once none is left
			root.current
				?.querySelector<HTMLElement>(
					list.length ? "button.cf-done" : "button[aria-expanded]",
				)
				?.focus();
		},
	});
	/** Your colours are being removed: a press takes one off the list. No swatch carries a button of its own. */
	const [removing, setRemoving] = useState(false);
	const editing = removing && saved.length > 0;

	const open = () => {
		const start = isHex(value) ? value : FIRST_PICK;
		setPicked(start);
		setTyped(start);
		add.reset();
	};
	const type = (text: string) => {
		setTyped(text);
		const next = HexColor.safeParse(text.trim().toLowerCase());
		if (next.success) setPicked(next.data);
	};
	const use = () => {
		if (code.success) add.mutate(code.data);
	};
	// Enter in the code field takes the colour; it must not send the form the field sits in
	const onEnter = (event: KeyboardEvent) => {
		if (event.key !== "Enter") return;
		event.preventDefault();
		use();
	};

	const swatch = (color: Color) => (
		<label className="cf-sw" title={colourName(color)} {...colourMark(color)}>
			<input
				type="radio"
				name={group}
				value={color}
				aria-label={colourName(color)}
				checked={color === value}
				onChange={() => choose(color)}
			/>
			<i />
			<Icon name="check" size="xs" />
		</label>
	);

	return (
		<fieldset
			className="cf"
			ref={root}
			onKeyDown={(event) => {
				const swatched = isSwatch(event.target);
				arrows.current = swatched && event.key.startsWith("Arrow");
				if (swatched && (event.key === "Enter" || event.key === " ")) commit();
			}}
			onPointerDown={() => {
				arrows.current = false;
			}}
			onBlur={(event) => {
				// from one swatch to the next is still walking
				if (isSwatch(event.target) && !isSwatch(event.relatedTarget)) commit();
			}}
		>
			<legend className="label">Colour</legend>
			{like ? (
				<>
					<label className="cf-like">
						<input
							type="radio"
							name={group}
							checked={value === null}
							onChange={() => choose(null as V)}
						/>
						{like.color ? (
							<span className="bx-dot" {...colourMark(like.color)} />
						) : null}
						<span>
							Like its box
							{like.color ? ` (${colourName(like.color).toLowerCase()})` : ""}
						</span>
					</label>
					<div className="cf-hint">Or its own:</div>
				</>
			) : null}
			{none ? (
				<>
					<label className="cf-like">
						<input
							type="radio"
							name={group}
							checked={value === null}
							onChange={() => choose(null as V)}
						/>
						<span>No colour</span>
					</label>
					<div className="cf-hint">
						It is then drawn blue only where it has to be told apart: beside
						another computer, or once a machine has a colour. Or pick one:
					</div>
				</>
			) : null}
			{/* biome-ignore lint/a11y/useSemanticElements: a second fieldset inside this one would only add a border to undo */}
			<div className="cf-grid" role="group" aria-label="Named colours">
				{NAMED_COLORS.map((c) => (
					<span key={c.id} className="cf-cell">
						{swatch(c.id)}
					</span>
				))}
			</div>
			{/* biome-ignore lint/a11y/useSemanticElements: as above */}
			<div className="cf-own" role="group" aria-label="Your colours">
				<span className="cf-cap">
					{custom.isError
						? "Your colours could not be loaded"
						: editing
							? "Press a colour to remove it. What uses it keeps it."
							: `Your colours${own.length ? "" : ": none yet"}`}
				</span>
				{own.map((color) =>
					editing && saved.includes(color) ? (
						<button
							key={color}
							type="button"
							className="cf-sw cf-rm"
							aria-label={`Remove ${color} from your colours`}
							title="Remove from your colours"
							onClick={() => remove.mutate(color)}
							{...colourMark(color)}
						>
							<i />
							<Icon name="x" size="xs" />
						</button>
					) : (
						<span key={color} className="cf-cell">
							{swatch(color)}
						</span>
					),
				)}
				<Button
					size="sm"
					icon="plus"
					aria-expanded={typed !== undefined}
					onClick={() => (typed === undefined ? open() : setTyped(undefined))}
				>
					Custom…
				</Button>
				{saved.length > 0 ? (
					<Button
						size="sm"
						variant="ghost"
						className="cf-done"
						onClick={() => setRemoving(!editing)}
					>
						{editing ? "Done" : "Remove colours"}
					</Button>
				) : null}
			</div>
			<p className="cf-sel" aria-live="polite">
				{value === null ? (
					`Selected: ${like ? "like its box" : "no colour"}.`
				) : (
					<>
						Selected: {colourName(value)}.
						{isHex(value) ? <AdjustedNote color={value} /> : null}
					</>
				)}
			</p>
			{remove.isError ? (
				<p className="err" role="alert">
					{errorText(remove.error)}
				</p>
			) : null}
			{typed === undefined ? null : (
				// biome-ignore lint/a11y/useSemanticElements: as above
				<div className="cf-pick" role="group" aria-label="Custom colour">
					<div className="cf-row">
						<input
							type="color"
							aria-label="Pick a colour"
							value={picked}
							onChange={(event) => type(event.target.value)}
						/>
						<input
							type="text"
							className={clsx("control mono", !code.success && "is-invalid")}
							aria-label="Colour code, for example #3366ff"
							aria-invalid={!code.success}
							maxLength={7}
							spellCheck={false}
							autoComplete="off"
							value={typed}
							onChange={(event) => type(event.target.value)}
							onKeyDown={onEnter}
						/>
					</div>
					<div className="cf-prev">
						{THEMES.map((theme) => {
							const shown = shownColor(picked, theme);
							return (
								<div key={theme} className={`cf-on-${theme}`}>
									<span>{MODE[theme].title}</span>
									<span
										className="cf-pill"
										style={{ "--bx": shown } as CSSProperties}
									>
										<span className="bx-dot" />
										<span className="truncate">{sample}</span>
									</span>
									<span>
										{shown === picked ? "As picked" : MODE[theme].moved}
									</span>
								</div>
							);
						})}
					</div>
					{add.isError ? (
						<p className="err" role="alert">
							{errorText(add.error)}
						</p>
					) : null}
					<div className="cf-row">
						<Button
							size="sm"
							variant="primary"
							disabled={!code.success}
							loading={add.isPending}
							onClick={use}
						>
							Use this colour
						</Button>
						<Button size="sm" onClick={() => setTyped(undefined)}>
							Cancel
						</Button>
					</div>
				</div>
			)}
		</fieldset>
	);
}
