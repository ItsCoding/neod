package main

import (
	"fmt"
	"slices"
	"strings"
	"time"
	"unicode/utf8"
)

// What the plugin says of one folder.
type seen struct {
	Path    string `json:"path"`
	Key     string `json:"key"`
	Name    string `json:"name"`
	Label   string `json:"label"`
	Answer  string `json:"answer"`
	Older   *bool  `json:"older"`
	Left    string `json:"left"`
	Root    string `json:"root"`
	Waiting bool   `json:"waiting"`
}

// row is one project: the folders of one repository are one.
type row struct {
	name, shown string
	folders     []folder
	sessions    int
	notes       *int
	bytes       int64
	used        time.Time
	answer      string
	older       *bool
	left        string
	waiting     bool
	// every folder of the row, and how many besides the one shown
	paths []string
	more  int
	// what is ticked here: "", "yes" or "facts". Nothing is ticked before the owner did it.
	pick    string
	pickOld bool
}

var why = map[string]string{
	"gone":       "folder gone, cannot be checked for secrets",
	"home":       "home folder",
	"root":       "the whole disk",
	"above-home": "holds home folders",
	"temp":       "temporary folder",
	"no":         "you said No",
	"below-no":   "inside a folder you said No to",
	"above-no":   "holds a folder you said No to",
	"unreadable": "cannot be looked at",
}

// done is why a row cannot be ticked; empty where it can.
func (r *row) done() string {
	switch {
	case r.left != "":
		return why[r.left]
	case r.answer == "yes" && r.older != nil && *r.older:
		return "Yes already"
	}
	return ""
}

func rows(folders []folder, answers []seen, home string) []*row {
	said := map[string]seen{}
	for _, s := range answers {
		said[s.Path] = s
	}
	byKey := map[string]*row{}
	var all []*row
	short := func(path string) string {
		if rest, in := strings.CutPrefix(path, home+"/"); in {
			return "~/" + rest
		}
		if path == home {
			return "~"
		}
		return path
	}
	for _, f := range folders {
		s, ok := said[f.Path]
		if !ok {
			continue
		}
		// what a Yes is for: the repository's folder, where there is one
		shown := short(f.Path)
		if s.Root != "" && s.Left == "" {
			shown = short(s.Root)
		}
		r := byKey[s.Key]
		// a folder that cannot be ticked stands alone: the others of the repository may well be ticked
		if r == nil || s.Left != "" {
			r = &row{name: clean(s.Name), shown: clean(shown), answer: s.Answer, older: s.Older, left: s.Left}
			all = append(all, r)
			if s.Left == "" {
				byKey[s.Key] = r
			}
		}
		r.folders = append(r.folders, f)
		r.sessions += f.Sessions
		r.bytes += f.bytes
		r.waiting = r.waiting || s.Waiting
		if f.used.After(r.used) {
			r.used = f.used
		}
		if f.Notes != nil {
			sum := *f.Notes
			if r.notes != nil {
				sum += *r.notes
			}
			r.notes = &sum
		}
	}
	// what can be ticked first, each part the one used last first
	slices.SortStableFunc(all, func(a, b *row) int {
		if (a.done() == "") != (b.done() == "") {
			if a.done() == "" {
				return -1
			}
			return 1
		}
		return 0
	})
	for _, r := range all {
		if len(r.folders) > 1 {
			r.more = len(r.folders) - 1
		}
		for _, f := range r.folders {
			r.paths = append(r.paths, clean(short(f.Path)))
		}
	}
	return all
}

type list struct {
	all    []*row
	filter string
	at     int
}

func (l *list) shown() []*row {
	if l.filter == "" {
		return l.all
	}
	// Space ticks, so it cannot be typed: what stands between the words does not count
	plain := func(text string) string {
		return strings.NewReplacer(" ", "", "-", "", "_", "").Replace(strings.ToLower(text))
	}
	var out []*row
	for _, r := range l.all {
		if strings.Contains(plain(r.shown+r.name+strings.Join(r.paths, "")), plain(l.filter)) {
			out = append(out, r)
		}
	}
	return out
}

func (l *list) chosen() (yes, facts, older []*row) {
	for _, r := range l.all {
		switch r.pick {
		case "yes":
			yes = append(yes, r)
		case "facts":
			facts = append(facts, r)
		}
		if r.pick != "" && r.pickOld {
			older = append(older, r)
		}
	}
	return
}

// press handles one key; it says "check" for Enter and "quit" for leaving.
func (l *list) press(key string) string {
	shown := l.shown()
	l.at = max(0, min(l.at, len(shown)-1))
	var r *row
	if len(shown) > 0 && shown[l.at].done() == "" {
		r = shown[l.at]
	}
	switch key {
	case "up":
		l.at = max(0, l.at-1)
	case "down":
		l.at = min(len(shown)-1, l.at+1)
	case "pageup":
		l.at = max(0, l.at-10)
	case "pagedown":
		l.at = min(len(shown)-1, l.at+10)
	case "space":
		if r != nil {
			if r.pick == "" {
				r.pick = "yes"
			} else {
				r.pick, r.pickOld = "", false
			}
		}
	case "right", "left":
		if r != nil {
			order := []string{"", "yes", "facts"}
			step := 1
			if key == "left" {
				step = len(order) - 1
			}
			r.pick = order[(slices.Index(order, r.pick)+step)%len(order)]
			if r.pick == "" {
				r.pickOld = false
			}
		}
	case "tab":
		// older conversations are their own tick, and only a ticked project has it
		if r != nil && r.pick != "" {
			r.pickOld = !r.pickOld
		}
	case "all":
		for _, each := range shown {
			// "only facts" was chosen once: "all" does not send more than that
			if each.done() == "" && each.pick == "" && each.answer != "facts" {
				each.pick = "yes"
			}
		}
	case "none":
		for _, each := range shown {
			each.pick, each.pickOld = "", false
		}
	case "enter":
		return "check"
	case "esc":
		if l.filter == "" {
			return "quit"
		}
		l.filter, l.at = "", 0
	case "backspace":
		if l.filter != "" {
			_, size := utf8.DecodeLastRuneInString(l.filter)
			l.filter, l.at = l.filter[:len(l.filter)-size], 0
		}
	case "eof":
		return "quit"
	default:
		if utf8.RuneCountInString(key) == 1 {
			l.filter, l.at = l.filter+key, 0
		}
	}
	return ""
}

func size(bytes int64) string {
	if bytes < 1_000_000 {
		return "<1 MB"
	}
	if bytes < 1_000_000_000 {
		return fmt.Sprintf("%d MB", (bytes+500_000)/1_000_000)
	}
	return fmt.Sprintf("%.1f GB", float64(bytes)/1e9)
}

func plural(n int, one string) string {
	if n == 1 {
		return "1 " + one
	}
	return fmt.Sprintf("%d %ss", n, one)
}

// count of notes; a dash where they could not be counted
func count(n *int) string {
	if n == nil {
		return "-"
	}
	return fmt.Sprint(*n)
}

// draw makes the lines of the list, each at most width wide, the whole at most height high.
func (l *list) draw(p paint, width, height int) []string {
	shown := l.shown()
	l.at = max(0, min(l.at, len(shown)-1))
	visible := max(3, height-11)
	top := max(0, min(l.at-visible/2, len(shown)-visible))
	nameWidth := max(12, width-34)
	out := []string{
		p.bold(fit("Choose what neod remembers", width)),
		p.dim(fit(fmt.Sprintf("%d projects on this computer. No conversation of one leaves it before you confirm in neod.", len(l.all)), width)),
		"",
	}
	if l.filter != "" {
		out = append(out, fit("Filter: "+clean(l.filter), width))
	} else {
		out = append(out, p.dim(fit("Type to filter.", width)))
	}
	out = append(out, p.dim(fit("  answer older "+pad("project", nameWidth)+"   size chats notes", width)))
	if top > 0 {
		out = append(out, p.dim(fit(fmt.Sprintf("  up: %d more", top), width)))
	} else {
		out = append(out, "")
	}
	for i := top; i < len(shown) && i < top+visible; i++ {
		r := shown[i]
		cursor := "  "
		if i == l.at {
			cursor = "> "
		}
		mark, old := "[ ]   ", "      "
		switch r.pick {
		case "yes":
			mark = "[yes] "
		case "facts":
			mark = "[fct] "
		}
		if r.pickOld {
			old = " [x]  "
		} else if r.pick != "" {
			old = " [ ]  "
		}
		name := r.shown
		if reason := r.done(); reason != "" {
			out = append(out, p.dim(fit(cursor+"  -         "+pad(name, max(12, width/2-8))+" "+reason, width)))
			continue
		}
		note := ""
		if r.more > 0 {
			note += fmt.Sprintf(" +%d", r.more)
		}
		if r.answer == "facts" {
			note += " (only facts now)"
		}
		if r.waiting {
			note += " (in the waiting list)"
		}
		// the note stays whole; the name gives way
		name = fit(name, max(4, nameWidth-wide(note))) + note
		line := fit(cursor+mark+" "+old+pad(name, nameWidth)+fmt.Sprintf(" %6s %5d %5s", size(r.bytes), r.sessions, count(r.notes)), width)
		if i == l.at {
			line = p.bold(line)
		}
		out = append(out, line)
	}
	if len(shown) == 0 {
		out = append(out, p.dim(fit("  No project matches. Press Esc to clear the filter.", width)))
	}
	if more := len(shown) - top - visible; more > 0 {
		out = append(out, p.dim(fit(fmt.Sprintf("  down: %d more", more), width)))
	} else {
		out = append(out, "")
	}
	yes, facts, older := l.chosen()
	if len(yes)+len(facts) == 0 {
		out = append(out, p.dim(fit("Nothing chosen. Nothing is ticked for you.", width)))
	} else {
		out = append(out, p.bold(fit(fmt.Sprintf("%d chosen, older chats of %d", len(yes)+len(facts), len(older)), width)))
	}
	return append(out,
		p.dim(fit("up/down move   space yes   left/right only facts   tab older chats", width)),
		p.dim(fit("^A all shown   ^N none   enter check and send   esc clear, then quit", width)),
	)
}

// review is what is shown before anything is sent. `must` is how many of its lines have to have been on the screen before
// it can be sent: what is sent and what never is stands above the names.
func (l *list) review(width int, replaces bool) (out []string, must int) {
	yes, facts, older := l.chosen()
	var bytes int64
	// notes are imported with the older chats of a Yes: from before a Yes nothing is taken otherwise
	var notes, other int
	uncounted := false
	for _, r := range older {
		bytes += r.bytes
	}
	for _, r := range append(append([]*row{}, yes...), facts...) {
		switch {
		case r.pick != "yes" || !r.pickOld:
			if r.notes != nil {
				other += *r.notes
			}
		case r.notes == nil:
			uncounted = true
		default:
			notes += *r.notes
		}
	}
	say := func(text string) { out = append(out, wrap(text, width, "")...) }
	out = []string{fit("Before anything is sent", width), ""}
	summary := plural(len(yes)+len(facts), "project")
	if len(older) > 0 {
		summary += fmt.Sprintf(", older chats of %d, %s on this computer (much less is sent)", len(older), size(bytes))
	} else {
		summary += ", no older chats"
	}
	say(summary)
	say("neod is your own server. A Yes sends your messages, Claude's answers, commands with their output and file changes, and the folder and repository address. Of files that were only read: the name.")
	say("Never sent: what .env and key files hold. Secrets that are recognised are cut out on this computer first. This finds much, not everything.")
	switch {
	case notes > 0:
		say(fmt.Sprintf("The claude-mem notes of the projects with older chats (%d) are imported too; neod asks your password for that.", notes))
	case uncounted:
		say("Where the projects with older chats have claude-mem notes, these are imported too, and neod asks your password.")
	case other > 0:
		say("claude-mem notes are imported only with older chats (Tab) of a Yes: none of these.")
	}
	if replaces {
		say("This list takes the place of the one that waits in neod. Only what is ticked now is in it.")
	}
	say("Enter sends neod the names, places and counts of the projects you ticked. No conversation and no note before you confirm there.")
	must = len(out)
	names := func(title string, group []*row) {
		if len(group) == 0 {
			return
		}
		out = append(out, "", fit(fmt.Sprintf("%s (%d)", title, len(group)), width))
		for _, r := range group {
			line := "  " + r.shown
			if r.pickOld {
				line += "  *"
			}
			out = append(out, fit(line, width))
			// a row of several folders names every one
			if r.more > 0 {
				for _, path := range r.paths {
					out = append(out, fit("      "+path, width))
				}
			}
		}
	}
	names("Yes", yes)
	names("Only facts", facts)
	if len(older) > 0 {
		out = append(out, "", fit("* with older chats", width))
	}
	return out, must
}
