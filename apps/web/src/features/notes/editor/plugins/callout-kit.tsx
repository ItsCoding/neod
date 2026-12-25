import { CalloutPlugin } from "@platejs/callout/react";
import { BoxElement } from "@/features/notes/editor/ui/box-node";
import { guarded } from "@/features/notes/editor/ui/guard";

export const CalloutKit = [CalloutPlugin.withComponent(guarded(BoxElement))];
