package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const (
	pluginID = "neo@neo-os"
	// the first version of the plugin that knows /neo-tool: an older one would hand the word to the model
	pluginNeeds = "1.17.0"
	claudeNeeds = "2.1.326"
	mark        = "neod-tool:"
)

// claude is the Claude Code of this user.
type claude struct {
	a    *app
	path string
}

func (a *app) findClaude() (*claude, error) {
	if path, err := exec.LookPath("claude"); err == nil {
		return &claude{a, path}, nil
	}
	for _, path := range []string{
		filepath.Join(a.home, ".local/bin/claude"),
		filepath.Join(a.home, ".claude/local/claude"),
		"/opt/homebrew/bin/claude",
		"/usr/local/bin/claude",
	} {
		if info, err := os.Stat(path); err == nil && !info.IsDir() && info.Mode()&0o111 != 0 {
			return &claude{a, path}, nil
		}
	}
	return nil, stop("Claude Code is not installed (no claude command found).")
}

// How long a call may go without a sign that it is at work, and how long it may take at all. A sign is what the plugin
// saves in its store: how far a conversation has gone, with every part that went.
var silence, longest = 3 * time.Minute, 30 * time.Minute

const tooLong = stop("Claude Code did not finish in time.")

// saved is when Claude Code last wrote to a plugin's store.
func (a *app) saved() (newest time.Time) {
	files, _ := filepath.Glob(filepath.Join(a.configDir(), "plugins/store/*.json"))
	for _, file := range files {
		if info, err := os.Stat(file); err == nil && info.ModTime().After(newest) {
			newest = info.ModTime()
		}
	}
	return newest
}

// watch ends a call that stays silent, until done is closed; it says whether it did.
func (a *app) watch(end func(), done <-chan struct{}) <-chan bool {
	ended := make(chan bool, 1)
	quiet, most := silence, longest
	go func() {
		started, last, seen := time.Now(), time.Now(), a.saved()
		tick := time.NewTicker(max(quiet/10, 10*time.Millisecond))
		defer tick.Stop()
		for {
			select {
			case <-done:
				ended <- false
				return
			case <-tick.C:
			}
			if now := a.saved(); now.After(seen) {
				last, seen = time.Now(), now
			}
			if time.Since(last) > quiet || time.Since(started) > most {
				end()
				ended <- true
				return
			}
		}
	}()
	return ended
}

// run calls claude with what it says on both outputs.
func (c *claude) run(dir, stdin string, env []string, args ...string) (string, error) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	cmd := exec.CommandContext(ctx, c.path, args...)
	cmd.Dir = dir
	cmd.Stdin = strings.NewReader(stdin)
	cmd.Env = append(append(os.Environ(), "DISABLE_AUTOUPDATER=1"), env...)
	// the plugin commands talk to neod and no one else; a call of the plugin itself runs as a session of the user's
	// would, or Claude Code may never say which data rules apply
	if len(args) == 0 || args[0] != "-p" {
		cmd.Env = append(cmd.Env, "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1")
	}
	// Ctrl-C is for neod: a call that runs ends by itself, so that nothing is left half said to neod
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	var out bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &out
	cmd.WaitDelay = 5 * time.Second
	done := make(chan struct{})
	ended := c.a.watch(cancel, done)
	err := cmd.Run()
	close(done)
	if <-ended && err != nil {
		err = tooLong
	}
	return out.String(), err
}

func (c *claude) version() (string, error) {
	said, err := c.run(c.a.home, "", nil, "--version")
	fields := strings.Fields(said)
	if err != nil || len(fields) == 0 {
		return "", stop("Claude Code did not say its version.")
	}
	return fields[0], nil
}

// atLeast compares two versions of three numbers.
func atLeast(version, needs string) bool {
	have, want := strings.SplitN(version, ".", 3), strings.SplitN(needs, ".", 3)
	for i := range want {
		h := 0
		if i < len(have) {
			digits := have[i]
			if end := strings.IndexFunc(digits, func(r rune) bool { return r < '0' || r > '9' }); end >= 0 {
				digits = digits[:end]
			}
			h, _ = strconv.Atoi(digits)
		}
		w, _ := strconv.Atoi(want[i])
		if h != w {
			return h > w
		}
	}
	return true
}

// settings is what neod needs of the user's own settings.json, which a call of ours does not load.
type settings struct {
	DisableAllHooks bool              `json:"disableAllHooks"`
	Env             map[string]string `json:"env"`
	PluginConfigs   map[string]struct {
		Options map[string]any `json:"options"`
	} `json:"pluginConfigs"`
	Markets map[string]json.RawMessage `json:"extraKnownMarketplaces"`
}

// ours is the settings file of one call: neod's plugin, where Claude Code got it from and its options; nothing else of the
// user's or of a project's settings.
func (s settings) ours() map[string]any {
	// the token never goes into a file of ours: Claude Code keeps it, and hands it to the plugin itself
	options := map[string]any{}
	for name, value := range s.PluginConfigs[pluginID].Options {
		if name != "memory_token" {
			options[name] = value
		}
	}
	file := map[string]any{
		"enabledPlugins": map[string]any{pluginID: true},
		"pluginConfigs":  map[string]any{pluginID: map[string]any{"options": options}},
	}
	if market, ok := s.Markets["neo-os"]; ok {
		file["extraKnownMarketplaces"] = map[string]any{"neo-os": market}
	}
	return file
}

func (a *app) configDir() string {
	if dir := a.getenv("CLAUDE_CONFIG_DIR"); dir != "" {
		return dir
	}
	return filepath.Join(a.home, ".claude")
}

func (a *app) settings() (settings, error) {
	var s settings
	raw, err := os.ReadFile(filepath.Join(a.configDir(), "settings.json"))
	if os.IsNotExist(err) {
		return s, nil
	}
	if err != nil || json.Unmarshal(raw, &s) != nil {
		return s, stop("Claude Code's settings.json cannot be read.")
	}
	return s, nil
}

// address is neod's address as the plugin keeps it; empty where this computer is not connected.
func (s settings) address() string {
	url, _ := s.PluginConfigs[pluginID].Options["memory_url"].(string)
	return url
}

// carried are the variables of the user's settings without which Claude Code may not reach neod.
func (s settings) carried() []string {
	var env []string
	for _, name := range []string{"HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "no_proxy", "NODE_EXTRA_CA_CERTS"} {
		if value, ok := s.Env[name]; ok {
			env = append(env, name+"="+value)
		}
	}
	return env
}

type installed struct {
	ID      string `json:"id"`
	Version string `json:"version"`
	Enabled bool   `json:"enabled"`
}

func (c *claude) plugin() (*installed, error) {
	said, err := c.run(c.a.home, "", nil, "plugin", "list", "--json")
	var all []installed
	start := strings.Index(said, "[")
	if err != nil || start < 0 || json.NewDecoder(strings.NewReader(said[start:])).Decode(&all) != nil {
		return nil, stop("Claude Code did not list its plugins.")
	}
	for _, p := range all {
		if p.ID == pluginID {
			return &p, nil
		}
	}
	return nil, nil
}

// link is a checked way to the plugin: connected, installed, new enough and switched on.
type link struct {
	c        *claude
	address  string
	version  string
	settings settings
}

const notConnected = "this computer is not connected. In neod: Memory, Computers, \"Add a computer\", and run that command here."

func (a *app) link() (*link, error) {
	s, err := a.settings()
	if err != nil {
		return nil, err
	}
	if s.address() == "" {
		return nil, stop(notConnected)
	}
	if s.DisableAllHooks {
		return nil, stop("hooks are switched off in Claude Code (disableAllHooks), so the plugin does not run.")
	}
	c, err := a.findClaude()
	if err != nil {
		return nil, err
	}
	version, err := c.version()
	if err != nil {
		return nil, err
	}
	if !atLeast(version, claudeNeeds) {
		return nil, stop("Claude Code " + version + " is too old: run claude update.")
	}
	p, err := c.plugin()
	switch {
	case err != nil:
		return nil, err
	case p == nil:
		return nil, stop(notConnected)
	case !p.Enabled:
		return nil, stop("neod's plugin is switched off in Claude Code. Switch it on in /plugin.")
	case !atLeast(p.Version, pluginNeeds):
		return nil, stop("neod's plugin " + p.Version + " is too old. Run: claude plugin marketplace update neo-os && claude plugin update neo@neo-os")
	}
	return &link{c, s.address(), p.Version, s}, nil
}

func (a *app) runFolder() string { return filepath.Join(a.home, ".config/neo/neod-run") }

func private(path string, v any) error {
	raw, err := json.Marshal(v)
	if err != nil {
		return err
	}
	return os.WriteFile(path, raw, 0o600)
}

var reasons = map[string]string{
	"not-connected": notConnected,
	"neod-old":      "this neod is older than the command and does not take a list yet. Update neod.",
	"away":          "neod could not be reached from Claude Code.",
	"refused":       "neod refused this computer. Connect it again with a new command from neod.",
	"wait":          "neod asks to wait a little. Try again in a few minutes.",
	"blocked":       "Claude Code does not let anything be sent from here (data rules of an organisation, or certificates switched off).",
	"no-rules":      "Claude Code has not said whether data rules of an organisation apply, so nothing is sent. Check that claude is signed in (claude, then /login), and try again.",
	"old-claude":    "this Claude Code is too old: run claude update.",
	"nothing":       "none of the ticked folders can be sent.",
	"too-many":      "a list holds at most 500 projects. Tick fewer, and the rest in a second list once this one is confirmed.",
}

// ask hands one request to the plugin and reads its answer into reply. The call reads no settings of the user or of a
// project and starts in neod's own empty folder, so nothing else runs with it.
func (l *link) ask(request map[string]any, reply any) error {
	a := l.c.a
	dir := a.runFolder()
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	// what a call that was cut off left behind
	if old, err := filepath.Glob(filepath.Join(dir, "request-*.json")); err == nil {
		for _, path := range old {
			if info, err := os.Stat(path); err == nil && time.Since(info.ModTime()) > time.Hour {
				_ = os.Remove(path)
			}
		}
	}
	file, err := os.CreateTemp(dir, "request-*.json")
	if err != nil {
		return err
	}
	file.Close()
	defer os.Remove(file.Name())
	request["v"] = 1
	if err := private(file.Name(), request); err != nil {
		return err
	}
	ours := filepath.Join(dir, "settings.json")
	if err := private(ours, l.settings.ours()); err != nil {
		return err
	}
	defer os.Remove(ours)
	said, err := l.c.run(dir, "", l.settings.carried(),
		"-p", "/neo-tool "+file.Name(),
		"--setting-sources", "", "--settings", ours, "--strict-mcp-config", "--no-session-persistence",
		// should the plugin not load, the word goes to the model: without tools, and with no money for it
		"--tools", "", "--max-budget-usd", "0.01",
		"--output-format", "text")
	at := strings.LastIndex(said, mark)
	if at < 0 {
		if errors.Is(err, tooLong) {
			return tooLong
		}
		if err != nil {
			return stop("Claude Code did not run the plugin: " + lastLine(said))
		}
		return stop("the plugin did not answer. Start Claude Code once, then try again.")
	}
	line, _, _ := strings.Cut(said[at+len(mark):], "\n")
	var head struct {
		OK  bool   `json:"ok"`
		Why string `json:"why"`
	}
	if json.Unmarshal([]byte(line), &head) != nil {
		return stop("the plugin's answer was not understood.")
	}
	if !head.OK {
		if reason, ok := reasons[head.Why]; ok {
			return stop(reason)
		}
		return stop("the plugin could not do it (" + head.Why + ").")
	}
	return json.Unmarshal([]byte(line), reply)
}

func lastLine(said string) string {
	lines := strings.Split(strings.TrimSpace(said), "\n")
	line := clean(lines[len(lines)-1])
	if len(line) > 200 {
		line = line[:200]
	}
	return line
}
