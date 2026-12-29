import { useEffect, useState } from "react";
import { Icon } from "@/components/icons";
import { copyText } from "@/lib/hooks";

/**
 * A line to run on the server itself. The panel shows it and never runs it. It wraps where it is narrow, as an owner may read it from a
 * phone and type it at the server.
 */
export function Command({ line, label }: { line: string; label: string }) {
	const [done, setDone] = useState(false);
	useEffect(() => {
		if (!done) return;
		const timer = setTimeout(() => setDone(false), 1200);
		return () => clearTimeout(timer);
	}, [done]);
	return (
		<fieldset className="copyfield ddk-cmd" aria-label={label}>
			<code>{line}</code>
			<button
				type="button"
				className={done ? "is-done" : undefined}
				aria-label={`Copy ${label}`}
				onClick={async () => {
					// over plain http the browser has no clipboard: no check mark then, the line can be selected
					setDone(await copyText(line));
				}}
			>
				<Icon name={done ? "check" : "copy"} size="sm" />
			</button>
		</fieldset>
	);
}
