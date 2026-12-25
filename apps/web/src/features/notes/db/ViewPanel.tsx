// The popup of one saved view: rename, copy, move and delete. A view another device deletes is said so, and a typed name
// stays.
import type { DbView } from "@neo/shared";
import {
	Fragment,
	type MutableRefObject,
	useEffect,
	useRef,
	useState,
} from "react";
import { Icon, type IconName } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { NotSaved, Refused } from "./Refused";
import { type Leave, useTypedName } from "./typed-name";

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
	databaseId,
	more = [],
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
	leave: MutableRefObject<Leave | null>;
	databaseId: string;
	/** What the kind of the view adds. */
	more?: { icon: IconName; label: string; onClick(): void }[];
}) {
	const [mode, setMode] = useState(initial);
	const input = useRef<HTMLInputElement>(null);

	useEffect(() => {
		if (mode !== "rename") return;
		input.current?.focus();
		input.current?.select();
	}, [mode]);

	const name = useTypedName({
		keptKey: `name:${databaseId}:view:${view.id}`,
		saved: view.name,
		of: {
			databaseId,
			what: `the name of the view “${view.name}”`,
			view: view.id,
		},
		blocked: blocked !== null,
		gone: at < 0,
		save: rename,
	});
	leave.current =
		mode === "rename"
			? Object.assign(() => name.leave(), { discard: name.discard })
			: null;
	const submit = () => {
		if (name.submit()) close();
	};
	const giveUp = () => {
		name.discard();
		close();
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
								onChange={(event) => name.type(event.target.value)}
								onKeyDown={(event) => {
									if (event.key !== "Enter" || event.nativeEvent.isComposing)
										return;
									event.preventDefault();
									submit();
								}}
								ref={input}
								value={name.draft}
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
						{name.problem ? (
							<Refused onDiscard={giveUp} problem={name.problem} />
						) : name.found ? (
							<NotSaved now={name.now} onDiscard={giveUp} />
						) : null}
					</div>
					{blocked ? item("x", "Close", close) : null}
				</>
			) : blocked ? (
				item("x", "Close", close, { first: true })
			) : (
				<>
					{item("edit", "Rename", () => setMode("rename"), { first: true })}
					{more.map((m) => (
						<Fragment key={m.label}>
							{item(m.icon, m.label, m.onClick)}
						</Fragment>
					))}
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
