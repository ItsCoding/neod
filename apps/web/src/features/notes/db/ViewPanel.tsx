// The popup of one saved view: rename, copy, move and delete. A view another device deletes is said so, and a typed name
// stays.
import { type DbView, DbView as Schema } from "@neo/shared";
import { type MutableRefObject, useEffect, useRef, useState } from "react";
import { Icon, type IconName } from "@/components/icons";
import { Button } from "@/components/ui/button";

export function ViewPanel({
	view,
	initial,
	blocked,
	at,
	of,
	rename,
	copy,
	move,
	remove,
	close,
	leave,
}: {
	/** As it was last seen. */
	view: DbView;
	initial: "menu" | "rename";
	/** Deleted elsewhere, or no connection. */
	blocked: string | null;
	at: number;
	of: number;
	rename(name: string): boolean;
	copy(): void;
	move(step: -1 | 1): void;
	remove(): void;
	close(): void;
	leave: MutableRefObject<(() => void) | null>;
}) {
	const [mode, setMode] = useState(initial);
	const [draft, setDraft] = useState(view.name);
	/** The name the draft began with: one that was only looked at is not saved over another device's. */
	const [began] = useState(view.name);
	const [problem, setProblem] = useState<string | null>(null);
	const input = useRef<HTMLInputElement>(null);

	useEffect(() => {
		if (mode !== "rename") return;
		input.current?.focus();
		input.current?.select();
	}, [mode]);

	const commit = (): boolean => {
		if (draft === began || draft === view.name) return true;
		if (blocked) return false;
		const name = Schema.shape.name.safeParse(draft.trim());
		if (!name.success) {
			setProblem(name.error.issues[0]?.message ?? "Give it a name");
			return false;
		}
		return rename(name.data);
	};
	leave.current =
		mode === "rename"
			? () => {
					commit();
				}
			: null;
	const submit = () => {
		if (commit()) close();
	};

	const item = (
		icon: IconName,
		label: string,
		onClick: () => void,
		more: { off?: boolean; danger?: boolean; first?: boolean } = {},
	) => (
		<button
			aria-disabled={more.off || undefined}
			className={more.danger ? "menu-item is-danger" : "menu-item"}
			data-autofocus={more.first || undefined}
			onClick={() => {
				if (!more.off) onClick();
			}}
			type="button"
		>
			<Icon name={icon} />
			<span>{label}</span>
		</button>
	);

	return (
		<>
			<div className="menu-h">{view.name}</div>
			{blocked ? (
				<p className="err db-note" role="alert">
					{blocked}
				</p>
			) : null}
			{mode === "rename" ? (
				<>
					<div className="db-edit">
						<div className="db-edit-row">
							<input
								aria-label="Name of the view"
								className="control db-input"
								data-autofocus
								maxLength={100}
								onChange={(event) => {
									setDraft(event.target.value);
									setProblem(null);
								}}
								onKeyDown={(event) => {
									if (event.key !== "Enter" || event.nativeEvent.isComposing)
										return;
									event.preventDefault();
									submit();
								}}
								ref={input}
								value={draft}
							/>
							<Button
								disabled={blocked !== null}
								onClick={submit}
								size="sm"
								variant="primary"
							>
								Save
							</Button>
						</div>
						{problem ? (
							<p className="err" role="alert">
								{problem}
							</p>
						) : null}
					</div>
					{blocked ? item("x", "Close", close) : null}
				</>
			) : blocked ? (
				item("x", "Close", close, { first: true })
			) : (
				<>
					{item("edit", "Rename", () => setMode("rename"), { first: true })}
					{item("copy", "Copy", copy, { off: of >= 20 })}
					{item("arrow-left", "Move left", () => move(-1), { off: at <= 0 })}
					{item("arrow-right", "Move right", () => move(1), {
						off: at >= of - 1,
					})}
					<div className="menu-sep" />
					{item("trash", "Delete view", remove, {
						danger: true,
						off: of <= 1,
					})}
				</>
			)}
		</>
	);
}
