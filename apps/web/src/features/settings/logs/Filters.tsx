import {
	createContext,
	type ReactNode,
	type RefObject,
	useCallback,
	useContext,
	useEffect,
	useRef,
	useState,
} from "react";
import { Button } from "@/components/ui/button";
import { Sheet } from "@/components/ui/dialog";
import { usePhoneDevice } from "@/lib/hooks";

/** A field that asks nothing while it is typed in. */
interface Typed {
	/** What was typed cannot be used; the field says why. */
	wrong: boolean;
	apply: () => void;
}
type TypedFields = Set<RefObject<Typed>>;
const Fields = createContext<TypedFields | null>(null);

/** Applies all that was typed, or nothing while a part of it is wrong. */
function applyAll(fields: TypedFields | null): boolean {
	const all = [...(fields ?? [])].map((field) => field.current);
	if (all.some((field) => field.wrong)) return false;
	for (const field of all) field.apply();
	return true;
}

/** Makes the field one of those that a button of the filters applies together. Answers what such a button does. */
export function useTyped(field: Typed): () => boolean {
	const fields = useContext(Fields);
	const latest = useRef(field);
	latest.current = field;
	useEffect(() => {
		fields?.add(latest);
		return () => void fields?.delete(latest);
	}, [fields]);
	return useCallback(() => applyAll(fields), [fields]);
}

/** The filters of a log: above the list, and on a phone behind one button that says how many are set. */
export function Filters({
	label,
	set,
	children,
}: {
	label: string;
	/** How many are not as they are at first. */
	set: number;
	children: ReactNode;
}) {
	const phone = usePhoneDevice();
	const [open, setOpen] = useState(false);
	const [fields] = useState<TypedFields>(() => new Set());
	if (!phone)
		return (
			<Fields value={fields}>
				<search className="lg-filters" aria-label={label}>
					{children}
				</search>
			</Fields>
		);
	return (
		<Fields value={fields}>
			<Button block icon="filter" onClick={() => setOpen(true)}>
				{set > 0 ? `Filters (${set} changed)` : "Filters"}
			</Button>
			<Sheet
				open={open}
				onOpenChange={setOpen}
				title={label}
				footer={
					<Button
						variant="primary"
						onClick={() => {
							if (applyAll(fields)) setOpen(false);
						}}
					>
						Show
					</Button>
				}
			>
				<div className="lg-filters is-sheet">{children}</div>
			</Sheet>
		</Fields>
	);
}
