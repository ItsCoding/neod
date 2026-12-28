package main

import (
	"bufio"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

// terminal is set only where a person can be asked: keys in, a screen out. It is worked with stty, which macOS and Linux
// both have.
type terminal struct {
	saved string
	keys  chan string
}

func stty(args ...string) (string, error) {
	cmd := exec.Command("stty", args...)
	cmd.Stdin = os.Stdin
	said, err := cmd.Output()
	return strings.TrimSpace(string(said)), err
}

func openTerminal() *terminal {
	if info, err := os.Stdout.Stat(); err != nil || info.Mode()&os.ModeCharDevice == 0 {
		return nil
	}
	saved, err := stty("-g")
	if err != nil || os.Getenv("TERM") == "dumb" {
		return nil
	}
	return &terminal{saved: saved}
}

// size of the window; 80 by 24 where it says none, as over some ssh connections.
func (t *terminal) size() (width, height int) {
	width, height = 80, 24
	said, err := stty("size")
	if fields := strings.Fields(said); err == nil && len(fields) == 2 {
		if h, _ := strconv.Atoi(fields[0]); h > 0 {
			height = h
		}
		if w, _ := strconv.Atoi(fields[1]); w > 0 {
			width = w
		}
	}
	return
}

func (t *terminal) raw() error {
	// no key stops or kills neod with the terminal left like this
	if _, err := stty("-icanon", "-echo", "min", "1", "time", "0", "susp", "undef", "quit", "undef"); err != nil {
		return err
	}
	if t.keys == nil {
		t.keys = keys(bufio.NewReader(os.Stdin))
	}
	return nil
}

func (t *terminal) restore() { _, _ = stty(t.saved) }

// keys names what is typed. An Esc on its own is told from an arrow by nothing following it at once.
func keys(in *bufio.Reader) chan string {
	bytes := make(chan rune, 64)
	go func() {
		defer close(bytes)
		for {
			r, _, err := in.ReadRune()
			if err != nil {
				return
			}
			bytes <- r
		}
	}()
	out := make(chan string)
	next := func() (rune, bool) {
		select {
		case r, ok := <-bytes:
			return r, ok
		case <-time.After(60 * time.Millisecond):
			return 0, false
		}
	}
	names := map[rune]string{'\r': "enter", '\n': "enter", ' ': "space", '\t': "tab", 1: "all", 14: "none", 127: "backspace", 8: "backspace", 4: "eof"}
	sequences := map[string]string{"A": "up", "B": "down", "C": "right", "D": "left", "5~": "pageup", "6~": "pagedown"}
	go func() {
		defer close(out)
		for r := range bytes {
			switch {
			case r == 27:
				second, ok := next()
				if !ok {
					out <- "esc"
					continue
				}
				if second != '[' && second != 'O' {
					continue
				}
				sequence := ""
				for {
					c, ok := next()
					if !ok {
						break
					}
					sequence += string(c)
					if c >= 0x40 && c <= 0x7e {
						break
					}
				}
				if name, ok := sequences[sequence]; ok {
					out <- name
				}
			case names[r] != "":
				out <- names[r]
			case unicode.IsPrint(r):
				out <- string(r)
			}
		}
	}()
	return out
}

type paint struct{ colour bool }

func (p paint) sgr(code, text string) string {
	if !p.colour {
		return text
	}
	return "\x1b[" + code + "m" + text + "\x1b[0m"
}
func (p paint) bold(text string) string { return p.sgr("1", text) }
func (p paint) dim(text string) string  { return p.sgr("2", text) }

// columns is how many cells a rune takes: two for East Asian characters and emoji, none for marks that join.
func columns(r rune) int {
	switch {
	case unicode.Is(unicode.Mn, r):
		return 0
	case r >= 0x1100 && (r <= 0x115f || (r >= 0x2e80 && r <= 0xa4cf) || (r >= 0xac00 && r <= 0xd7a3) ||
		(r >= 0xf900 && r <= 0xfaff) || (r >= 0xff00 && r <= 0xff60) || (r >= 0x1f300 && r <= 0x1faff) || (r >= 0x20000 && r <= 0x3fffd)):
		return 2
	}
	return 1
}

func wide(text string) (n int) {
	for _, r := range text {
		n += columns(r)
	}
	return
}

// fit cuts a line that would not fit, with a sign that it did.
func fit(text string, width int) string {
	if wide(text) <= width {
		return text
	}
	n, end := 0, 0
	for i, r := range text {
		if n+columns(r) > width-1 {
			break
		}
		n += columns(r)
		end = i + utf8.RuneLen(r)
	}
	return text[:end] + "~"
}

func pad(text string, width int) string {
	text = fit(text, width)
	return text + strings.Repeat(" ", max(0, width-wide(text)))
}

func wrap(text string, width int, indent string) []string {
	var out []string
	line := indent
	for _, word := range strings.Fields(text) {
		if line != indent && wide(line)+1+wide(word) > width {
			out = append(out, line)
			line = indent
		}
		if line != indent {
			line += " "
		}
		line += word
	}
	if line != indent {
		out = append(out, fit(line, width))
	}
	return out
}
