package main

import (
	"errors"
	"os"
	"os/signal"
	"slices"
	"strings"
	"syscall"
	"time"
)

// how long one project has been sent, in bytes of its conversations
type sending struct {
	LocalID string `json:"localId"`
	Name    string `json:"name"`
	Size    int64  `json:"size"`
	Done    int64  `json:"done"`
}

// one piece of the import, as the plugin says it
type piece struct {
	Why      string    `json:"why"`
	List     string    `json:"list"`
	Projects []sending `json:"projects"`
	Failed   []string  `json:"failed"`
	Held     []string  `json:"held"`
	Stopped  []string  `json:"stopped"`
	Notes    string    `json:"notes"`
}

// how long to wait where neod or another session is in the way
var (
	busyWait = 5 * time.Second
	neodWait = 30 * time.Second
)

// ended calls, "wait"s and busy answers in a row after which the import gives up
var endedMost, waitsMost, busyMost = 3, 20, 60

// pieces after which nothing moved: what is left cannot go now. How far the claude-mem notes are is not known here, so
// pieces that only import notes are given much longer before the command ends.
var stuckAfter, notesStuckAfter = 3, 200

// importAll has the plugin send what waits, piece by piece, and says how far it is. The plugin keeps how far each
// conversation went, so it can be stopped and goes on later. It writes plain lines: no window size is needed.
func (a *app) importAll() error {
	l, err := a.link()
	if err != nil {
		return err
	}
	interrupted := make(chan os.Signal, 1)
	signal.Notify(interrupted, os.Interrupt, syscall.SIGTERM, syscall.SIGHUP)
	defer signal.Stop(interrupted)
	// pause says whether the owner stopped the import meanwhile
	pause := func(long time.Duration) bool {
		select {
		case <-interrupted:
			return true
		case <-time.After(long):
			return false
		}
	}

	skip := []string{}
	var held, failed []string
	names := map[string]string{}
	said := map[string]int64{}
	waiting, notes := false, ""
	last, stuck, busy := int64(-1), 0, 0
	ended, waits := 0, 0
	a.say("Sending what waits. Ctrl-C stops after the current step; run it again to go on.")
	for {
		var got piece
		if err := l.ask(map[string]any{"do": "import", "skip": skip}, &got); err != nil {
			// what went before it was ended is saved: the next call goes on there
			if ended++; !errors.Is(err, tooLong) || ended > endedMost {
				return err
			}
			a.say("That part took too long; going on ...")
			if pause(busyWait) {
				return a.stopped()
			}
			continue
		}
		ended = 0
		if got.List == "waiting" && !waiting {
			waiting = true
			a.say("A list waits for your click in neod: its projects are not among these yet.")
		}
		var total, done int64
		complete, open := 0, 0
		for _, p := range got.Projects {
			names[p.LocalID] = clean(p.Name)
			total += p.Size
			done += p.Done
			switch {
			case p.Done >= p.Size:
				complete++
			case !slices.Contains(skip, p.LocalID) && !slices.Contains(got.Failed, p.LocalID) && !slices.Contains(got.Held, p.LocalID) && !slices.Contains(got.Stopped, p.LocalID):
				open++
			}
			if before, known := said[p.LocalID]; p.Size > 0 && (!known || before != p.Done) && (p.Done > 0 || known) {
				a.say("  %s  %s of %s", names[p.LocalID], size(p.Done), size(p.Size))
			}
			said[p.LocalID] = p.Done
		}
		for _, id := range got.Failed {
			if !slices.Contains(skip, id) {
				skip = append(skip, id)
				failed = append(failed, id)
				a.say("  %s  failed; the others go on", names[id])
			}
		}
		for _, id := range got.Stopped {
			if !slices.Contains(skip, id) {
				skip = append(skip, id)
				a.say("  %s  is not allowed any more (its answer changed, or neod holds it back)", names[id])
			}
		}
		held = got.Held
		if got.Notes != "off" && got.Notes != "" && got.Notes != notes {
			notes = got.Notes
			if notes == "running" {
				a.say("  claude-mem notes are being imported")
			} else {
				a.say("  claude-mem notes: nothing more to import for now")
			}
		}
		if len(got.Projects) > 0 {
			a.say("In all: %d of %s, %s of %s", complete, plural(len(got.Projects), "project"), size(done), size(total))
		}

		if got.Why != "wait" {
			waits = 0
		}
		if got.Why != "busy" {
			busy = 0
		}
		switch got.Why {
		case "":
		case "busy":
			if busy++; busy > busyMost {
				return stop("another Claude Code session has been sending for long. Try again later.")
			}
			a.say("Another session is sending just now. Waiting ...")
			if pause(busyWait) {
				return a.stopped()
			}
			continue
		case "wait":
			if waits++; waits > waitsMost {
				return stop("neod keeps asking to wait. Run neod memory import again later.")
			}
			a.say("neod asks to wait a little ...")
			if pause(neodWait) {
				return a.stopped()
			}
			continue
		default:
			if reason, ok := reasons[got.Why]; ok {
				return stop(reason)
			}
			return stop("sending stopped (" + got.Why + "). Run neod memory import again to go on.")
		}
		if open == 0 && got.Notes != "running" {
			break
		}
		limit := stuckAfter
		if got.Notes == "running" {
			limit = notesStuckAfter
		}
		if done == last {
			stuck++
		} else {
			stuck = 0
		}
		last = done
		if stuck >= limit {
			a.say("Nothing more moves now. neod status and neod memory import say more later.")
			break
		}
		if pause(0) {
			return a.stopped()
		}
	}
	list := func(ids []string) string {
		var out []string
		for _, id := range ids {
			out = append(out, names[id])
		}
		return strings.Join(out, ", ")
	}
	if len(failed) > 0 {
		a.say("Failed: %s. Run neod memory import again to try them once more.", list(failed))
	}
	if len(held) > 0 {
		a.say("Waiting: %s. A .env or key file there cannot be read, so nothing of them is sent until it can.", list(held))
	}
	a.say("Done for now. New chats are sent while Claude Code runs.")
	return nil
}

func (a *app) stopped() error {
	a.say("Stopped. neod memory import goes on from here.")
	return nil
}
