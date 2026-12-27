// The neod command: connects a computer to neod's memory and lets its owner tick, in one sitting, which of its projects
// neod remembers. It scans the folders and draws; what a project is, what is answered and everything that leaves the
// computer is the plugin's, asked with `claude -p "/neo-tool <file>"`, which calls no model. Standard library only.
package main

import (
	"errors"
	"fmt"
	"io"
	"os"
	"strings"
	"unicode"
)

var version = "dev"

const help = `neod: neod's memory on this computer

  neod memory          choose which projects neod remembers
  neod memory import   send what waits of the chosen projects now; Ctrl-C stops, again goes on
  neod status          what is connected and what was chosen
  neod update          newer command and plugin, from your neod
  neod remove          take neod off this computer
  neod connect         connect this computer (the command from neod's Memory app does it)
  neod version
`

// app is what every command works with; tests give it a home folder and a fake claude of their own.
type app struct {
	home     string
	getenv   func(string) string
	in       io.Reader
	out      io.Writer
	terminal *terminal
	// the file of this command; empty where it cannot be told
	self string
}

func main() {
	home, err := os.UserHomeDir()
	if err != nil {
		fmt.Fprintln(os.Stderr, "Stopped: this user has no home folder.")
		os.Exit(1)
	}
	a := &app{home: home, getenv: os.Getenv, in: os.Stdin, out: os.Stdout, terminal: openTerminal()}
	a.self, _ = os.Executable()
	if err := a.run(os.Args[1:]); err != nil {
		var said stop
		if errors.As(err, &said) {
			fmt.Fprintf(os.Stderr, "Stopped: %s\n", clean(said.Error()))
		} else {
			fmt.Fprintf(os.Stderr, "Stopped: something went wrong (%s).\n", clean(err.Error()))
		}
		os.Exit(1)
	}
}

// stop is a reason told to the person as it is.
type stop string

func (s stop) Error() string { return string(s) }

func (a *app) run(args []string) error {
	name := ""
	if len(args) > 0 {
		name = args[0]
	}
	switch {
	case name == "status" && len(args) == 1:
		return a.status()
	case name == "memory" && (len(args) == 1 || (len(args) == 2 && args[1] == "projects")):
		return a.memory()
	case name == "memory" && len(args) == 2 && args[1] == "import":
		return a.importAll()
	case name == "update" && len(args) == 1:
		return a.update()
	case name == "remove":
		return a.remove(args[1:])
	case name == "connect":
		return a.connect(args[1:])
	case name == "version":
		fmt.Fprintln(a.out, version)
		return nil
	case name == "" || name == "help" || name == "--help" || name == "-h":
		fmt.Fprint(a.out, help)
		return nil
	}
	return stop(fmt.Sprintf("neod does not know %q. Try neod help.", strings.Join(args, " ")))
}

func (a *app) say(format string, args ...any) {
	fmt.Fprintf(a.out, format+"\n", args...)
}

// clean takes out what a name from a disk or a server could steer the terminal with.
func clean(text string) string {
	return strings.Map(func(r rune) rune {
		if r == '\t' || r == '\n' {
			return ' '
		}
		if unicode.IsControl(r) || unicode.Is(unicode.Cf, r) {
			return -1
		}
		return r
	}, text)
}
