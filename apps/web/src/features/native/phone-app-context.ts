import { createContext, useContext } from "react";
import type { Leaving } from "@/lib/window";
import type { AppId } from "./app-host";

/** What one app of the phone shell knows about itself: shared by its frame, its navigation bar and its pages' host. */
export type PhoneAppValue = {
	app: AppId;
	/** In front. */
	visible: boolean;
	/** A screen of the app asked for the whole screen (the navigation bar and the dock go away). */
	immersive: boolean;
	setImmersive(on: boolean): void;
	setBadge(count: number | null): void;
	/** The shell does not drop this app until the returned function is called; see `useKeepMounted`. */
	keepMounted(leaving: Leaving): () => void;
};

export const PhoneAppContext = createContext<PhoneAppValue | null>(null);

export const usePhoneApp = (): PhoneAppValue | null =>
	useContext(PhoneAppContext);
