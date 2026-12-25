// The toasts about typed text that could not be saved.
import { type ToastFn, useToast } from "@/components/ui/toast";
import { copyText } from "@/lib/hooks";

export const keptMessage = (what: string): string =>
	`Not saved: ${what}. What you typed is kept, open it again.`;

/** There is no place left for it: said once, with a way to take the text along. */
export function sayLost(
	toast: ToastFn,
	what: string,
	why: string,
	text?: string,
): void {
	toast(
		`Not saved: ${what}. ${why} ${text === undefined ? "What you typed is gone." : `What you typed is gone: “${text.length > 60 ? `${text.slice(0, 60)}…` : text}”.`}`,
		{
			kind: "warn",
			action:
				text === undefined
					? undefined
					: {
							label: "Copy text",
							keep: true,
							onClick: () => {
								void copyText(text).then((copied) => {
									if (!copied)
										toast("The browser did not copy it.", { kind: "error" });
								});
							},
						},
		},
	);
}

export function useSayUnsaved() {
	const toast = useToast();
	return {
		kept: (what: string) => toast(keptMessage(what), { kind: "warn" }),
		/** neod did not take it, after its field had gone. */
		refused: (what: string, why: string) =>
			toast(
				`Not saved: ${what}. ${why} What you typed is kept, open it again.`,
				{
					kind: "warn",
				},
			),
		lost: (what: string, why: string, text?: string) =>
			sayLost(toast, what, why, text),
	};
}
