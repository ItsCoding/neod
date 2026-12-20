// The cards register themselves when their module loads; this file is the one list of them (`ToolCard` imports it), so the
// registry never imports a card and the modules have no import cycle.
import "./shell-file";
import "./agent-web";
import "./question-todo";
import "./housekeeping";
import "./task-team";
