package main

import (
	"bytes"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"time"
)

const again = "Make a new command in neod: Memory, Computers, \"Add a computer\"."

var codes = regexp.MustCompile(`^[A-Za-z0-9-]{1,64}$`)

// origin takes https only, as the plugin does: a computer connected otherwise would then say it is not connected.
func origin(given string) (string, error) {
	u, err := url.Parse(strings.TrimRight(given, "/"))
	if err == nil && u.Scheme == "https" && u.Host != "" && u.User == nil && u.Path == "" && u.RawQuery == "" && u.Fragment == "" {
		return u.String(), nil
	}
	return "", stop("neod's address has to be https. Nothing was changed.")
}

// client follows no redirect and takes the user's own certificate authority where Claude Code was told of one.
func client(extra string) *http.Client {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	if extra != "" {
		if pem, err := os.ReadFile(extra); err == nil {
			pool, err := x509.SystemCertPool()
			if err != nil {
				pool = x509.NewCertPool()
			}
			pool.AppendCertsFromPEM(pem)
			transport.TLSClientConfig = &tls.Config{RootCAs: pool}
		}
	}
	return &http.Client{
		Transport:     transport,
		Timeout:       30 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
}

// installation is a random id by which neod knows this computer again, made once.
func (a *app) installation() string {
	file := filepath.Join(a.home, ".config/neo/installation")
	read := func() string {
		raw, _ := os.ReadFile(file)
		id := regexp.MustCompile(`[^0-9a-f]`).ReplaceAllString(string(raw), "")
		if len(id) < 32 {
			return ""
		}
		return id[:32]
	}
	if id := read(); id != "" {
		return id
	}
	random := make([]byte, 16)
	if _, err := rand.Read(random); err != nil || os.MkdirAll(filepath.Dir(file), 0o700) != nil {
		return ""
	}
	_ = os.WriteFile(file, []byte(hex.EncodeToString(random)), 0o600)
	return read()
}

func computerName() string {
	host, _ := os.Hostname()
	host, _, _ = strings.Cut(host, ".")
	name := regexp.MustCompile(`[^A-Za-z0-9 _-]`).ReplaceAllString(host, "")
	if len(name) > 60 {
		name = name[:60]
	}
	if name == "" {
		return "computer"
	}
	return name
}

// connect installs the plugin and trades the code for this computer's own access, which goes to Claude Code on standard
// input: it is in no argument, environment, file of ours or output.
func (a *app) connect(args []string) error {
	if len(args) != 2 || args[0] != "--code-stdin" {
		return stop("a computer is connected with the command neod gives: Memory, Computers, \"Add a computer\".")
	}
	base, err := origin(args[1])
	if err != nil {
		return err
	}
	raw, err := io.ReadAll(io.LimitReader(a.in, 200))
	code := strings.TrimSpace(string(raw))
	if err != nil || !codes.MatchString(code) {
		return stop("there is no code. " + again)
	}
	if _, err := os.Stat(filepath.Join(a.home, ".config/neo/claude-marketplace")); err == nil {
		return stop("neod already manages Claude Code on this machine. Install or update the plugin from neod instead. Nothing was changed.")
	}
	c, err := a.findClaude()
	if err != nil {
		return stop(err.Error() + " Install it, then run the command again (it works for 10 minutes).")
	}
	version, err := c.version()
	if err != nil {
		return err
	}
	if !atLeast(version, claudeNeeds) {
		return stop("Claude Code " + version + " is too old: neod's memory needs " + claudeNeeds + " or newer (claude update). Nothing was changed.")
	}
	s, err := a.settings()
	if err != nil {
		return err
	}
	claude := func(args ...string) (string, error) { return c.run(a.home, "", s.carried(), args...) }
	failed := func(what, said string) error {
		if strings.Contains(strings.ToLower(said), "certificate") {
			return stop("Claude Code does not accept neod's certificate at " + base + " (docs/memory-computers.md). Nothing was connected.")
		}
		return stop(what + " Nothing was connected. It said: " + lastLine(said))
	}

	a.say("Connecting this computer to neod at %s.", base)
	a.say("1/4  Adding neod's plugin list to Claude Code ...")
	market := base + "/memory/plugin/marketplace.json"
	said, err := claude("plugin", "marketplace", "add", market, "--scope", "user")
	if err != nil && strings.Contains(said, "source doesn't match") {
		a.say("     An earlier entry of neod named another address. It is replaced.")
		_, _ = claude("plugin", "marketplace", "remove", "neo-os")
		said, err = claude("plugin", "marketplace", "add", market, "--scope", "user")
	}
	if err != nil {
		return failed("Claude Code could not reach neod's plugin list.", said)
	}
	if said, err = claude("plugin", "marketplace", "update", "neo-os"); err != nil {
		return failed("Claude Code could not fetch neod's plugin list.", said)
	}
	a.say("2/4  Installing the plugin \"neo\" ...")
	if said, err = claude("plugin", "install", pluginID, "--scope", "user"); err != nil {
		return failed("Claude Code could not install the plugin.", said)
	}
	// installed before: take the newer version and switch it on; both say no when there is nothing to do
	_, _ = claude("plugin", "update", pluginID, "--scope", "user")
	_, _ = claude("plugin", "enable", pluginID, "--scope", "user")

	a.say("3/4  Getting this computer's own access from neod ...")
	name := computerName()
	request := map[string]any{"v": 1, "code": code, "name": name, "platform": runtime.GOOS}
	if id := a.installation(); id != "" {
		request["installation"] = id
	}
	body, err := json.Marshal(request)
	if err != nil {
		return err
	}
	extra := a.getenv("NODE_EXTRA_CA_CERTS")
	if extra == "" {
		extra = s.Env["NODE_EXTRA_CA_CERTS"]
	}
	response, err := client(extra).Post(base+"/api/memory/device/connect", "application/json", bytes.NewReader(body))
	if err != nil {
		var certificate *tls.CertificateVerificationError
		if errors.As(err, &certificate) {
			return stop("this computer does not accept neod's certificate (docs/memory-computers.md). Nothing was connected.")
		}
		return stop("this computer could not reach neod. Nothing was connected; run the command again (it works for 10 minutes).")
	}
	defer response.Body.Close()
	switch response.StatusCode {
	case 200:
	case 401:
		return stop("this command was already used or has expired. " + again)
	case 429:
		return stop("neod had too many tries from this address. Wait 15 minutes. " + again)
	case 503:
		return stop("neod cannot take a new computer right now. Look at the Memory app in neod, then try again.")
	default:
		return stop("neod answered " + response.Status + ". Nothing was connected.")
	}
	var reply struct {
		Token string `json:"token"`
	}
	if json.NewDecoder(io.LimitReader(response.Body, 10_000)).Decode(&reply) != nil || reply.Token == "" {
		return stop("neod's answer was not understood. Nothing was saved.")
	}

	a.say("4/4  Saving the address and the access in Claude Code's plugin settings ...")
	values, err := json.Marshal(map[string]string{"memory_url": base, "memory_token": reply.Token})
	if err != nil {
		return err
	}
	if _, err := c.run(a.home, string(values), s.carried(), "plugin", "configure", pluginID, "--values-stdin"); err != nil {
		return stop("Claude Code could not save the settings. Remove \"" + name + "\" in neod under Memory, Computers, then make a new command.")
	}
	a.say("")
	a.say("Done. This computer is connected as \"%s\".", name)
	call := "neod"
	if a.self != "" {
		call = a.self
		for _, one := range filepath.SplitList(a.getenv("PATH")) {
			if filepath.Clean(one) == filepath.Dir(a.self) {
				call = "neod"
			}
		}
	}
	a.say("Now choose what neod remembers:  %s memory", call)
	a.say("No conversation is sent before you chose and confirmed it in neod.")
	a.pathHint()
	return nil
}
