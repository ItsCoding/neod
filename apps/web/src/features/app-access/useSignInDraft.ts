import type { SignInAddress, SignInSet } from "@neo/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import {
	ConfirmCancelledError,
	useRetryAfterConfirm,
} from "@/features/auth/ConfirmDialog";
import { customAppsKey } from "@/features/desktop/apps-api";
import { refreshPublishing } from "@/features/docker/tunnel";
import { servicesKey } from "@/features/services/queries";
import { useGuests } from "@/features/settings/guests/queries";
import { errorText } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";
import {
	addedGuestsLine,
	type Draft,
	draftOf,
	guestsStillToGive,
	isDirty,
	needsTick,
	pathError,
	sameStored,
	signInChange,
	storedOfDraft,
} from "./model";
import { signInAddressKey, signInListKey } from "./queries";
import { useWidening } from "./widening";

export type SaveResult = "saved" | "unchanged" | "cancelled" | "stale";

export const STALE =
	"This address was changed somewhere else. Look again before you save.";

const FAILED = "The change did not apply. Try again.";
const NOT_GIVEN =
	"The ticked guests are not given yet: save again to give them.";

/** The banner's title for a save that failed: how much of it was stored. */
type Failure = "Not saved" | "Saved, but not live" | "Not all saved";

const sentence = (text: string) => (/[.!?]$/.test(text) ? text : `${text}.`);

/** Before the address is known: nothing is chosen, and nothing can be saved. */
const BLANK: Draft = {
	auth: "none",
	passkeyOnly: false,
	tell: false,
	skipLan: false,
	phones: "none",
	paths: "",
	guests: [],
	vmOk: false,
};

/** `base` is what the screen started from; a save is only taken while the server still says the same. */
type State = { base: SignInAddress; draft: Draft };

/** The address changed under the screen: nothing is sent. */
class Moved extends Error {
	constructor(readonly now: SignInAddress) {
		super(STALE);
		this.name = "Moved";
	}
}

/** A newer answer of the server: taken over unless the owner has changes of their own that it would replace. */
function follow(state: State | null, data: SignInAddress): State | null {
	if (!state || state.base.id !== data.id)
		return { base: data, draft: draftOf(data) };
	if (sameStored(state.base, data)) return { base: data, draft: state.draft };
	if (!isDirty(state.base, state.draft))
		return { base: data, draft: draftOf(data) };
	return state;
}

export type SignInDraft = ReturnType<typeof useSignInDraft>;

/**
 * The sign-in settings of one address as they are being edited, and the one way they are saved. `null`: there is no
 * address to read, and nothing is asked.
 */
export function useSignInDraft(id: string | null) {
	const routeId = id ?? "";
	const queryClient = useQueryClient();
	const retry = useRetryAfterConfirm();
	const widening = useWidening();
	const query = useQuery({
		queryKey: signInAddressKey(routeId),
		queryFn: () => trpcClient.network.gateway.route.get.query({ id: routeId }),
		enabled: id !== null,
		staleTime: 0,
		refetchOnMount: "always",
	});
	const [state, setState] = useState<State | null>(null);
	const [seen, setSeen] = useState<SignInAddress>();
	const [error, setError] = useState<string | null>(null);
	const [errorTitle, setErrorTitle] = useState<Failure>("Not saved");
	const [saving, setSaving] = useState(false);
	const [applying, setApplying] = useState(false);
	const running = useRef(false);

	if (query.data && query.data !== seen) {
		setSeen(query.data);
		setState((held) => follow(held, query.data));
	}

	const address = state?.base;
	const draft = state?.draft ?? BLANK;
	// who can be chosen
	const guestList = useGuests(address !== undefined);
	const guests = (guestList.data ?? []).filter((g) => g.state !== "removed");
	/** Why the list is not there; null: it is read, and an empty one means no guests. */
	const guestsUnread = guestList.data
		? null
		: guestList.isError
			? "The guest list could not be read."
			: "Loading the guests…";
	const guestNames = new Map(guests.map((g) => [g.id, g.displayName]));

	const read = () =>
		trpcClient.network.gateway.route.get.query({ id: routeId });

	const show = (now: SignInAddress) => {
		queryClient.setQueryData(signInAddressKey(routeId), now);
		setState({ base: now, draft: draftOf(now) });
	};

	/** Everything else that shows who may open this address. */
	const refresh = (a: SignInAddress) => {
		void queryClient.invalidateQueries({ queryKey: signInListKey });
		void queryClient.invalidateQueries({ queryKey: servicesKey });
		if (a.owner.kind === "stack")
			void refreshPublishing(queryClient, { stack: a.owner.id });
		if (a.owner.kind === "machine")
			void refreshPublishing(queryClient, { machine: a.owner.uuid });
		if (a.owner.kind === "app")
			void queryClient.invalidateQueries({ queryKey: customAppsKey });
	};

	const set = (patch: Partial<Draft>) => {
		setError(null);
		setState((held) =>
			held ? { base: held.base, draft: { ...held.draft, ...patch } } : held,
		);
	};

	const send = async (
		base: SignInAddress,
		wanted: Draft,
	): Promise<SaveResult> => {
		const unchanged = async () => {
			const now = await read();
			if (!sameStored(base, now)) throw new Moved(now);
			return now;
		};
		let change: SignInSet | null = null;
		try {
			change = signInChange(await unchanged(), wanted);
			if (!change) return "unchanged";
			const body = change;
			const added = addedGuestsLine(base, wanted, {
				app: base.label,
				guests: guestNames,
			});
			let first = true;
			await widening(
				async (extra) => {
					// the password step takes a while: looked at again before the next try
					if (!first) await unchanged();
					first = false;
					return trpcClient.network.gateway.route.set.mutate({
						...body,
						...extra,
					});
				},
				{ summary: added === null ? [] : [added] },
			);
		} catch (cause) {
			if (cause instanceof ConfirmCancelledError) return "cancelled";
			if (cause instanceof Moved) {
				show(cause.now);
				refresh(cause.now);
				setError(STALE);
				return "stale";
			}
			const why = errorText(cause, FAILED);
			setError(why);
			setErrorTitle("Not saved");
			// a change can be stored although the call failed ("saved, but not live"): the screen goes on from there
			const now = change ? await read().catch(() => null) : null;
			if (now) {
				queryClient.setQueryData(signInAddressKey(routeId), now);
				if (!isDirty(now, wanted)) {
					setState({ base: now, draft: wanted });
					if (!sameStored(base, now)) setErrorTitle("Saved, but not live");
				} else if (storedOfDraft(base, now, wanted)) {
					// the guests stay ticked: saving again gives them
					setState({ base: now, draft: wanted });
					setErrorTitle("Not all saved");
					if (guestsStillToGive(now, wanted))
						setError(`${sentence(why)} ${NOT_GIVEN}`);
				}
				refresh(now);
			}
			return "cancelled";
		}
		const now = await read().catch(() => null);
		if (now) show(now);
		refresh(now ?? base);
		return "saved";
	};

	const save = async (): Promise<SaveResult> => {
		if (!state) return "unchanged";
		if (running.current) return "cancelled";
		setError(null);
		setErrorTitle("Not saved");
		const problem = pathError(state.draft);
		if (problem) {
			setError(problem);
			return "cancelled";
		}
		if (needsTick(state.base, state.draft)) return "cancelled";
		running.current = true;
		setSaving(true);
		try {
			return await send(state.base, state.draft);
		} finally {
			running.current = false;
			setSaving(false);
		}
	};

	/** The gateway takes the whole stored configuration again: nothing of the draft goes with it. */
	const applyAgain = async () => {
		setApplying(true);
		setError(null);
		// what is applied is what is stored already
		setErrorTitle("Saved, but not live");
		try {
			const result = await retry(() =>
				trpcClient.network.gateway.applyNow.mutate(),
			);
			if (!result.ok)
				setError(result.message ?? "The gateway did not take the change.");
		} catch (cause) {
			if (!(cause instanceof ConfirmCancelledError))
				setError(errorText(cause, FAILED));
		} finally {
			setApplying(false);
			if (state) refresh(state.base);
		}
	};

	return {
		address,
		draft,
		set,
		guests,
		guestsUnread,
		guestNames,
		dirty: state ? isDirty(state.base, state.draft) : false,
		needsTick: state ? needsTick(state.base, state.draft) : false,
		error,
		errorTitle,
		save,
		/** Why the settings could not be read. */
		loadError:
			!state && query.isError
				? errorText(query.error, "The sign-in settings could not be read.")
				: null,
		saving,
		applying,
		applyAgain,
	};
}
