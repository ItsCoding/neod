package main

import (
	"bufio"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"
)

// pathHint says how the command is called where its folder is not in PATH. No shell file is changed.
func (a *app) pathHint() {
	if a.self == "" {
		return
	}
	dir := filepath.Dir(a.self)
	for _, one := range filepath.SplitList(a.getenv("PATH")) {
		if filepath.Clean(one) == dir {
			return
		}
	}
	file, line := "~/.bashrc", `export PATH="`+dir+`:$PATH"`
	if strings.HasSuffix(a.getenv("SHELL"), "zsh") {
		file = "~/.zshrc"
	}
	a.say("")
	a.say("%s is not in your PATH. Call the command as %s,", dir, a.self)
	a.say("or add this line to %s and open a new terminal:", file)
	a.say("    %s", line)
}

// older says whether version is an earlier one than than: the three numbers, then what stands behind a "-".
func older(version, than string) bool {
	split := func(v string) ([]string, []string) {
		core, pre, _ := strings.Cut(v, "-")
		var rest []string
		if pre != "" {
			rest = strings.Split(pre, ".")
		}
		return strings.Split(core, "."), rest
	}
	compare := func(a, b []string) int {
		for i := 0; i < max(len(a), len(b)); i++ {
			x, y := "", ""
			if i < len(a) {
				x = a[i]
			}
			if i < len(b) {
				y = b[i]
			}
			n, errX := strconv.Atoi(x)
			m, errY := strconv.Atoi(y)
			switch {
			case errX == nil && errY == nil && n != m:
				if n < m {
					return -1
				}
				return 1
			case (errX != nil || errY != nil) && x != y:
				return strings.Compare(x, y)
			}
		}
		return 0
	}
	core, pre := split(version)
	otherCore, otherPre := split(than)
	if c := compare(core, otherCore); c != 0 {
		return c < 0
	}
	// a version without a "-" comes after the ones with
	if len(pre) == 0 || len(otherPre) == 0 {
		return len(pre) > 0 && len(otherPre) == 0
	}
	return compare(pre, otherPre) < 0
}

func sum(path string) string {
	f, err := os.Open(path)
	if err != nil {
		return ""
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return ""
	}
	return hex.EncodeToString(h.Sum(nil))
}

// update fetches the command from the owner's own neod, checked against the checksum neod gives, never an older one, and
// then the plugin.
func (a *app) update() error {
	s, err := a.settings()
	if err != nil {
		return err
	}
	if s.address() == "" {
		return stop(notConnected)
	}
	base, err := origin(s.address())
	if err != nil {
		return err
	}
	if _, err := os.Stat(filepath.Join(a.home, ".config/neo/claude-marketplace")); err == nil {
		return stop("neod manages this machine; the command is updated by neod.")
	}
	extra := a.getenv("NODE_EXTRA_CA_CERTS")
	if extra == "" {
		extra = s.Env["NODE_EXTRA_CA_CERTS"]
	}
	web := client(extra)
	web.Timeout = 10 * time.Minute
	get := func(path string) (*http.Response, error) {
		response, err := web.Get(base + path)
		if err != nil {
			return nil, stop("neod could not be reached.")
		}
		if response.StatusCode != 200 {
			response.Body.Close()
			return nil, stop("neod does not offer the command (" + response.Status + "). Update neod.")
		}
		return response, nil
	}

	name := "neod-" + runtime.GOOS + "-" + runtime.GOARCH
	response, err := get("/memory/cli/sums")
	if err != nil {
		return err
	}
	want := ""
	lines := bufio.NewScanner(io.LimitReader(response.Body, 4_000))
	for lines.Scan() {
		if fields := strings.Fields(lines.Text()); len(fields) == 2 && fields[1] == name && len(fields[0]) == 64 {
			want = fields[0]
		}
	}
	response.Body.Close()
	if want == "" || a.self == "" {
		return stop("neod offers no command for this computer.")
	}

	if sum(a.self) == want {
		a.say("The neod command %s is the one your neod offers.", version)
	} else {
		response, err := get("/memory/cli/" + name)
		if err != nil {
			return err
		}
		part := a.self + ".part"
		defer os.Remove(part)
		file, err := os.OpenFile(part, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o755)
		if err != nil {
			return stop("the new command could not be saved.")
		}
		_, err = io.Copy(file, io.LimitReader(response.Body, 100<<20))
		response.Body.Close()
		if closed := file.Close(); err != nil || closed != nil {
			return stop("the new command could not be saved.")
		}
		if sum(part) != want {
			return stop("what arrived does not match its checksum. Nothing was changed.")
		}
		// it has to run here before it takes the place of one that does
		said, err := exec.Command(part, "version").Output()
		next := strings.TrimSpace(string(said))
		if err != nil || next == "" {
			return stop("the new command does not run here. Nothing was changed.")
		}
		if version != "dev" && older(next, version) {
			return stop("neod offers an older command (" + clean(next) + ") than this one (" + version + "). Nothing was changed.")
		}
		if err := os.Rename(part, a.self); err != nil {
			return stop("the new command could not be saved.")
		}
		a.say("The neod command is %s now.", clean(next))
	}

	c, err := a.findClaude()
	if err != nil {
		return err
	}
	for _, args := range [][]string{{"plugin", "marketplace", "update", "neo-os"}, {"plugin", "update", pluginID, "--scope", "user"}} {
		if said, err := c.run(a.home, "", s.carried(), args...); err != nil {
			return stop("Claude Code could not update the plugin. It said: " + lastLine(said))
		}
	}
	p, err := c.plugin()
	if err != nil {
		return err
	}
	if p != nil {
		a.say("The plugin is %s. Open sessions take it after /reload-plugins.", clean(p.Version))
	}
	return nil
}
