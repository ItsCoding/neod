package main

import (
	"errors"
	"fmt"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"
)

type projects struct {
	link *link
	list *list
	// why nothing could be sent from here, where that is so
	cannot string
	// a list waits in neod already: a new one takes its place
	waits bool
}

// checked is what became of the list that waits.
type checked struct {
	State   string `json:"state"`
	Applied int    `json:"applied"`
	Skipped int    `json:"skipped"`
	Unsent  int    `json:"unsent"`
}

// tell says what became of a list; false while it still waits or there is none.
func (a *app) tell(got checked) bool {
	switch got.State {
	case "confirmed":
		a.say("Confirmed in neod. neod remembers %s from this computer now.", plural(got.Applied, "project"))
		if got.Unsent > 0 {
			a.say("Not in neod yet: %s, which could not be told. neod memory import tells it.", plural(got.Unsent, "project"))
		}
		if got.Skipped > 0 {
			a.say("Not taken over: %s. The folder is not what was ticked, or was answered more strictly since. Look with neod memory.", plural(got.Skipped, "folder"))
		}
	case "refused":
		a.say("The list was refused in neod. Nothing of it is sent.")
	default:
		return false
	}
	return true
}

// look takes a confirmed list over first, then scans the computer and asks the plugin what each folder is. Nothing of a
// folder goes to neod for looking.
func (a *app) look(l *link) (*projects, error) {
	var before checked
	if err := l.ask(map[string]any{"do": "check"}, &before); err != nil {
		var said stop
		// where nothing can be sent, the look below says why
		if !errors.As(err, &said) || (string(said) != reasons["no-rules"] && string(said) != reasons["blocked"]) {
			return nil, err
		}
	}
	a.tell(before)
	folders, err := a.scan()
	if err != nil {
		return nil, err
	}
	var reply struct {
		Folders []seen `json:"folders"`
		Cannot  string `json:"cannot"`
	}
	if err := l.ask(map[string]any{"do": "look", "folders": folders}, &reply); err != nil {
		return nil, err
	}
	return &projects{l, &list{all: rows(folders, reply.Folders, a.home)}, reply.Cannot, before.State == "waiting"}, nil
}

type ticked struct {
	folder
	Answer string `json:"answer"`
	Older  bool   `json:"older"`
}

// how long between two looks after the click, and how long the command waits for it
var (
	pollEvery = 4 * time.Second
	pollFor   = 10 * time.Minute
)

// send hands the ticked list to neod and waits for the click.
func (a *app) send(p *projects) error {
	var items []ticked
	for _, r := range p.list.all {
		if r.pick == "" {
			continue
		}
		for _, f := range r.folders {
			items = append(items, ticked{f, r.pick, r.pickOld})
		}
	}
	interrupted := make(chan os.Signal, 1)
	signal.Notify(interrupted, os.Interrupt, syscall.SIGTERM, syscall.SIGHUP)
	defer signal.Stop(interrupted)
	var sent struct {
		Projects int `json:"projects"`
	}
	if err := p.link.ask(map[string]any{"do": "propose", "items": items}, &sent); err != nil {
		return err
	}
	a.say("")
	a.say("The list of %s waits in neod: Memory, Computers. Confirm it there.", plural(sent.Projects, "project"))
	a.say("%s", clean(p.link.address))
	a.say("Ctrl-C stops waiting; the list stays, and neod status takes it over once confirmed.")
	for end := time.Now().Add(pollFor); time.Now().Before(end); {
		select {
		case <-interrupted:
			a.say("")
			a.say("Stopped waiting. Run neod status after you have confirmed it.")
			return nil
		case <-time.After(pollEvery):
		}
		var got checked
		if err := p.link.ask(map[string]any{"do": "check"}, &got); err != nil {
			return err
		}
		if a.tell(got) {
			if got.State == "confirmed" {
				a.say("Send what was there before now with: neod memory import")
			}
			return nil
		}
		if got.State == "gone" || got.State == "none" {
			a.say("The list was taken over or replaced elsewhere. neod status says what stands.")
			return nil
		}
	}
	a.say("Not confirmed yet. Run neod status after you have.")
	return nil
}

func (a *app) memory() error {
	l, err := a.link()
	if err != nil {
		return err
	}
	a.say("Looking for projects ...")
	p, err := a.look(l)
	if err != nil {
		return err
	}
	if len(p.list.all) == 0 {
		a.say("No conversations of Claude Code were found on this computer.")
		return nil
	}
	switch {
	// said before anything is ticked
	case p.cannot != "":
		return stop(reasons[p.cannot])
	case a.terminal == nil:
		a.plain(p)
		a.say("")
		a.say("This is not a terminal, so nothing was changed. Run neod memory in a terminal to choose.")
		return nil
	// a model in a session must not tick for the owner
	case a.getenv("CLAUDECODE") != "":
		a.plain(p)
		a.say("")
		a.say("Choosing is not done from inside Claude Code. Run neod memory in your own terminal.")
		return nil
	}
	if ok, err := a.choose(p); err != nil || !ok {
		return err
	}
	return a.send(p)
}

func (a *app) plain(p *projects) {
	a.say("%s (size, chats, notes, state)", plural(len(p.list.all), "project"))
	for _, r := range p.list.all {
		state := r.done()
		if state == "" {
			state = "not chosen"
			if r.answer == "facts" || r.answer == "yes" {
				state = "answered " + r.answer
			}
		}
		a.say("%s\t%s\t%d\t%s\t%s", r.shown, size(r.bytes), r.sessions, count(r.notes), state)
	}
}

// choose runs the list on the screen; true where the owner wants it sent.
func (a *app) choose(p *projects) (bool, error) {
	t := a.terminal
	paint := paint{colour: a.getenv("NO_COLOR") == ""}
	if err := t.raw(); err != nil {
		return false, err
	}
	// the other screen, without a cursor: what stood in the window comes back afterwards
	fmt.Fprint(a.out, "\x1b[?1049h\x1b[?25l")
	leave := func() {
		fmt.Fprint(a.out, "\x1b[?25h\x1b[?1049l")
		t.restore()
	}
	interrupted := make(chan os.Signal, 1)
	signal.Notify(interrupted, os.Interrupt, syscall.SIGTERM, syscall.SIGHUP)
	defer signal.Stop(interrupted)
	resized := make(chan os.Signal, 1)
	signal.Notify(resized, syscall.SIGWINCH)
	defer signal.Stop(resized)
	defer leave()

	screen := func(lines []string) {
		fmt.Fprint(a.out, "\x1b[H"+strings.Join(lines, "\x1b[K\n")+"\x1b[K\x1b[J")
	}
	reviewing, at, read := false, 0, 0
	for {
		width, height := t.size()
		must := 0
		if reviewing {
			var lines []string
			lines, must = p.list.review(width-1, p.waits)
			room := max(1, height-3)
			at = max(0, min(at, len(lines)-room))
			end := min(len(lines), at+room)
			// what is sent and what never is count as read only line after line from the top
			if at <= read {
				read = max(read, end)
			}
			hint := "enter send the list to neod   esc back   up/down read all"
			if read < must {
				hint = "down to read on   esc back"
			}
			screen(append(append([]string{}, lines[at:end]...), "", paint.bold(fit(hint, width-1))))
		} else {
			screen(p.list.draw(paint, width-1, height))
		}
		select {
		case <-interrupted:
			return false, nil
		case <-resized:
		case key, open := <-t.keys:
			if !open {
				return false, nil
			}
			if reviewing {
				switch key {
				case "enter":
					if read >= must {
						return true, nil
					}
				case "esc":
					reviewing = false
				case "up":
					at--
				case "down", "space":
					at++
				case "pagedown":
					at += max(1, height-4)
				case "pageup":
					at -= max(1, height-4)
				case "eof":
					return false, nil
				}
				continue
			}
			switch p.list.press(key) {
			case "quit":
				return false, nil
			case "check":
				if yes, facts, _ := p.list.chosen(); len(yes)+len(facts) > 0 {
					reviewing, at, read = true, 0, 0
				}
			}
		}
	}
}

func (a *app) status() error {
	s, err := a.settings()
	if err != nil {
		return err
	}
	a.say("neod command  %s", version)
	if s.address() == "" {
		a.say("Not connected: %s", notConnected)
		a.pathHint()
		return nil
	}
	a.say("neod          %s", clean(s.address()))
	l, err := a.link()
	if err != nil {
		return err
	}
	a.say("Plugin        %s", l.version)
	var got struct {
		Yes     int    `json:"yes"`
		Facts   int    `json:"facts"`
		No      int    `json:"no"`
		List    string `json:"list"`
		Waiting int    `json:"waiting"`
		Applied int    `json:"applied"`
		Skipped int    `json:"skipped"`
		Unsent  int    `json:"unsent"`
		Away    string `json:"away"`
	}
	if err := l.ask(map[string]any{"do": "status"}, &got); err != nil {
		return err
	}
	folders, err := a.scan()
	if err != nil {
		return err
	}
	a.say("Projects      %d with chats here; %d Yes, %d only facts, %d No", len(folders), got.Yes, got.Facts, got.No)
	switch {
	case got.Away != "":
		a.say("List          waits; neod could not be asked just now")
	case got.List == "waiting":
		a.say("List          %s wait for your click in neod: Memory, Computers", plural(got.Waiting, "folder"))
	default:
		a.tell(checked{got.List, got.Applied, got.Skipped, got.Unsent})
	}
	a.pathHint()
	return nil
}
