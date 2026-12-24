import { useQuery } from "@tanstack/react-query";
import clsx from "clsx";
import {
	type FormEvent,
	type KeyboardEvent,
	useEffect,
	useId,
	useRef,
	useState,
} from "react";
import { Icon } from "@/components/icons";
import { Input } from "@/components/ui/fields";
import { neoCode } from "@/lib/errors";
import type { FilesApi } from "./client";
import { isFolder, isWithin, resolveTyped } from "./paths";

const SHOWN = 8;

/**
 * "Go to folder": a path, absolute, from the home folder (`~`) or from the folder shown, with the folders that fit
 * completed below (Tab takes one, the arrows choose). A path with no folder behind it is said so and the folder shown
 * stays. `why` names a path that must not even be looked at (a share that does not answer).
 */
export function GoToFolder({
	current,
	home,
	root,
	showHidden,
	api,
	why,
	onGo,
	onClose,
}: {
	current: string;
	home: string;
	/** The folder the browser is locked to: nothing outside it is listed. */
	root?: string;
	showHidden: boolean;
	api: FilesApi;
	why: (path: string) => string | undefined;
	onGo: (path: string) => void;
	onClose: () => void;
}) {
	const id = useId();
	const [text, setText] = useState(
		current === "/" ? "/" : `${current.replace(/\/$/, "")}/`,
	);
	const [pick, setPick] = useState(-1);
	const [error, setError] = useState<string>();
	const [busy, setBusy] = useState(false);

	const slash = text.lastIndexOf("/");
	const head = text.slice(0, slash + 1);
	const prefix = text.slice(slash + 1).toLowerCase();
	const folder = slash < 0 ? null : resolveTyped(head, current, home);
	const inside = (path: string) => root === undefined || isWithin(path, root);
	// Completion is nobody's request: nothing is listed of a share or a saved server that does not answer (each question
	// to a server is a sign-in), and a list the browser already has is used as it is.
	const listable =
		folder !== null &&
		why(folder) === undefined &&
		inside(folder) &&
		!api.down();
	const listing = useQuery({
		queryKey: api.listKey(folder ?? ""),
		queryFn: () => api.list(folder as string),
		enabled: listable,
		refetchOnMount: false,
		retry: false,
	});
	const options =
		text === "~"
			? ["~/"]
			: (listable ? (listing.data?.entries ?? []) : [])
					.filter(
						(entry) =>
							isFolder(entry) &&
							entry.name.toLowerCase().startsWith(prefix) &&
							(showHidden ||
								prefix.startsWith(".") ||
								!entry.name.startsWith(".")),
					)
					.map((entry) => `${head}${entry.name}/`)
					.sort((a, b) => a.localeCompare(b))
					.slice(0, SHOWN);
	const chosen = pick >= 0 ? options[pick] : undefined;
	// an answer that arrives after the field was closed moves nobody
	const open = useRef(true);
	useEffect(() => {
		open.current = true;
		return () => {
			open.current = false;
		};
	}, []);

	const go = async (typed: string) => {
		const path = resolveTyped(typed, current, home);
		if (path === null) return;
		// outside the folder the browser is locked to: not looked at, the browser goes to its root instead
		if (!inside(path)) return onGo(path);
		const reason = why(path);
		if (reason !== undefined) return setError(`${path}: ${reason}.`);
		setBusy(true);
		try {
			await api.list(path);
		} catch (failure) {
			if (!open.current) return;
			const code = neoCode(failure);
			// anything else (no access, no answer) is the folder's own screen to say
			if (code === "NOT_FOUND" || code === "INVALID") {
				setBusy(false);
				return setError(`There is no folder at ${typed.trim()}.`);
			}
		}
		if (open.current) onGo(path);
	};
	const submit = (event: FormEvent) => {
		event.preventDefault();
		if (!busy) void go(chosen ?? text);
	};
	const onKeyDown = (event: KeyboardEvent) => {
		if (event.key === "Escape") {
			event.preventDefault();
			return onClose();
		}
		if (options.length === 0) return;
		if (event.key === "ArrowDown" || event.key === "ArrowUp") {
			event.preventDefault();
			const down = event.key === "ArrowDown";
			setPick((at) =>
				at < 0
					? down
						? 0
						: options.length - 1
					: (at + (down ? 1 : -1) + options.length) % options.length,
			);
		} else if (event.key === "Tab" && !event.shiftKey) {
			const value = options[Math.max(0, pick)] as string;
			// what is typed already: Tab leaves the field, as anywhere
			if (value === text) return;
			event.preventDefault();
			setText(value);
			setPick(-1);
			setError(undefined);
		}
	};

	return (
		<>
			<form className="fb-addr" onSubmit={submit}>
				<Input
					aria-label="Go to folder"
					role="combobox"
					aria-expanded={options.length > 0}
					aria-controls={`${id}-list`}
					aria-autocomplete="list"
					aria-activedescendant={chosen ? `${id}-${pick}` : undefined}
					aria-describedby={error ? `${id}-error` : undefined}
					autoComplete="off"
					spellCheck={false}
					mono
					autoFocus
					value={text}
					placeholder="/path/to/folder or ~"
					onChange={(event) => {
						setText(event.target.value);
						setPick(-1);
						setError(undefined);
					}}
					onKeyDown={onKeyDown}
					onBlur={onClose}
				/>
				{options.length > 0 ? (
					<div className="fg-complete" role="listbox" id={`${id}-list`}>
						{options.map((path, i) => (
							<div
								key={path}
								id={`${id}-${i}`}
								role="option"
								tabIndex={-1}
								aria-selected={i === pick}
								className={clsx(i === pick && "is-on")}
								// a press must not take the focus out of the field, which would close it
								onPointerDown={(event) => event.preventDefault()}
								onMouseDown={(event) => event.preventDefault()}
								onClick={() => void go(path)}
								onKeyDown={onKeyDown}
							>
								<Icon name="folder" size="sm" />
								<span>{path}</span>
							</div>
						))}
					</div>
				) : null}
			</form>
			{error ? (
				<p className="fg-error" role="alert" id={`${id}-error`}>
					{error}
				</p>
			) : null}
		</>
	);
}
