package main

import (
	"bufio"
	"os"
	"path/filepath"
	"strings"
)

// remove takes off what neod put on this computer, and says what stays.
func (a *app) remove(args []string) error {
	yes := len(args) == 1 && args[0] == "--yes"
	if len(args) > 0 && !yes {
		return stop("neod remove takes only --yes.")
	}
	if _, err := os.Stat(filepath.Join(a.home, ".config/neo/claude-marketplace")); err == nil {
		return stop("neod manages this machine. Remove it in neod instead. Nothing was changed.")
	}
	if !yes {
		if a.terminal == nil {
			return stop("nobody can be asked here. Run neod remove --yes to remove it.")
		}
		a.say("This takes neod's plugin and the neod command off this computer. What neod already keeps stays there.")
		a.say("Remove? [y/N]")
		answer, _ := bufio.NewReader(a.in).ReadString('\n')
		if answer = strings.ToLower(strings.TrimSpace(answer)); answer != "y" && answer != "yes" {
			a.say("Nothing was changed.")
			return nil
		}
	}
	s, err := a.settings()
	if err != nil {
		return err
	}
	address := s.address()
	// the access first: then nothing that still runs can send with it
	told := a.leave() || a.leftBefore()
	if told {
		a.say("The access of this computer is taken back in neod.")
	} else {
		a.say("neod could not be told, so this computer's access still stands. In neod, under Memory, Computers, choose")
		a.say("Remove access for it. Close open Claude Code sessions: they may still send until then.")
	}
	if !a.uninstall(s) {
		return stop("the plugin was not removed, so the command stays. Run neod remove again.")
	}
	_ = os.RemoveAll(a.runFolder())
	// only the file the connect line put there
	if a.self == filepath.Join(a.home, ".local/bin/neod") && os.Remove(a.self) == nil {
		a.say("The neod command is removed.")
	} else if a.self != "" {
		a.say("The command stays in %s; delete the file yourself.", a.self)
	}
	a.say("")
	a.say("What stays:")
	a.say("- In neod: what it keeps of this computer. You delete it under Memory. %s", clean(address))
	a.say("- ~/.config/neo/installation, by which neod knows this computer again, so that a No still holds.")
	a.say("- Claude Code may keep the plugin's notes of your answers.")
	if !told {
		return stop("removed here; take the access away in neod.")
	}
	return nil
}

// leftBefore says whether an earlier run took the access back and the plugin is gone since, so that it cannot be asked.
func (a *app) leftBefore() bool {
	if _, err := os.Stat(filepath.Join(a.runFolder(), "left")); err != nil {
		return false
	}
	c, err := a.findClaude()
	if err != nil {
		return false
	}
	p, err := c.plugin()
	return err == nil && p == nil
}

// leave has the plugin give the computer's access back; false where neod could not be told.
func (a *app) leave() bool {
	l, err := a.link()
	if err != nil {
		return false
	}
	var got struct{}
	if l.ask(map[string]any{"do": "leave"}, &got) != nil {
		return false
	}
	// noted for a run that comes after a step failed; the folder goes when all of them went through
	_ = os.WriteFile(filepath.Join(a.runFolder(), "left"), nil, 0o600)
	return true
}

// uninstall takes the plugin and neod's plugin list off Claude Code; false where something of it is still there.
func (a *app) uninstall(s settings) bool {
	c, err := a.findClaude()
	if err != nil {
		a.say("Claude Code was not found, so the plugin was not touched.")
		return false
	}
	steps := []struct {
		what string
		args []string
	}{
		{"The plugin", []string{"plugin", "uninstall", pluginID, "--scope", "user"}},
		{"The plugin list of neod", []string{"plugin", "marketplace", "remove", "neo-os"}},
	}
	// an earlier run may have got this far
	if p, err := c.plugin(); err == nil && p == nil {
		steps = steps[1:]
	}
	done := true
	for _, step := range steps {
		if said, err := c.run(a.home, "", s.carried(), step.args...); err == nil {
			a.say("%s is removed.", step.what)
		} else if step.args[1] == "marketplace" && strings.Contains(said, "not found") {
			continue
		} else {
			a.say("%s was not removed. Claude Code said: %s", step.what, lastLine(said))
			done = false
		}
	}
	return done
}
