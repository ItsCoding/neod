import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Input } from "@/components/ui/fields";
import { useToast } from "@/components/ui/toast";
import { clipboardWritten } from "@/lib/copied-pictures";
import { copyText } from "@/lib/hooks";
import { trpcClient } from "@/lib/trpc";

/**
 * Puts an address that is still being asked for on the clipboard. Safari writes to the clipboard only while the tap is
 * handled, so the question is asked at once and the text is handed over as a promise. Rejects when the question fails.
 */
async function copyAsked(ask: () => Promise<{ url: string }>) {
	const answer = ask();
	if (navigator.clipboard?.write && typeof ClipboardItem !== "undefined") {
		try {
			clipboardWritten();
			await navigator.clipboard.write([
				new ClipboardItem({
					"text/plain": answer.then(
						({ url }) => new Blob([url], { type: "text/plain" }),
					),
				}),
			]);
			return { url: (await answer).url, copied: true };
		} catch {
			// this browser does not take it this way; the plain way is tried below
		}
	}
	const { url } = await answer;
	return { url, copied: await copyText(url) };
}

/**
 * "Copy link" of an open link or room. The address is held only in this state, never in a query cache, and only while
 * it has to be copied by hand.
 */
export function useCopyLink() {
	const toast = useToast();
	const [byHand, setByHand] = useState<{ name: string; url: string }>();
	const [asking, setAsking] = useState<ReadonlySet<string>>(new Set());

	const copy = async (kind: "link" | "room", id: string, name: string) => {
		setAsking((ids) => new Set(ids).add(id));
		try {
			const { url, copied } = await copyAsked(() =>
				kind === "link"
					? trpcClient.drop.links.address.mutate({ id })
					: trpcClient.drop.rooms.address.mutate({ id }),
			);
			if (copied) toast("Link copied", { kind: "success", duration: 1500 });
			else setByHand({ name, url });
		} catch (error) {
			toast.error("Could not copy the link", error);
		} finally {
			setAsking((ids) => new Set([...ids].filter((other) => other !== id)));
		}
	};

	const dialog = byHand ? (
		<Dialog
			open
			onOpenChange={(open) => !open && setByHand(undefined)}
			title="Copy the link"
			subtitle={byHand.name}
			icon="link"
			footer={
				<Button variant="primary" onClick={() => setByHand(undefined)}>
					Done
				</Button>
			}
		>
			<Input
				mono
				readOnly
				aria-label="Link"
				value={byHand.url}
				onFocus={(event) => event.target.select()}
			/>
		</Dialog>
	) : null;

	return { copy, dialog, asking: (id: string) => asking.has(id) };
}
