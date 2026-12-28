package main

import (
	"bufio"
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"
)

// A fake Claude Code: it keeps every call and every request of neod, and answers from files the test wrote.
const fakeClaude = `#!/bin/sh
f="$FAKE"
printf '%s\n' "$*" >>"$f/argv"
case "$1 $2" in
"--version "*) echo "2.1.358 (Claude Code)" ;;
"plugin list") cat "$f/plugins" ;;
"plugin configure") cat >"$f/configured" ;;
"plugin uninstall") [ ! -f "$f/fail-uninstall" ] || exit 1 ;;
"plugin marketplace") [ ! -f "$f/fail-marketplace" ] || exit 1 ;;
"-p "*)
	file=${2#/neo-tool }
	pwd >>"$f/cwd"
	cat "$file" >>"$f/requests"; echo >>"$f/requests"
	do=$(sed -n 's/.*"do":"\([a-z]*\)".*/\1/p' "$file")
	# one line per call: "hang", or the reply
	if [ -s "$f/plan-$do" ]; then
		line=$(head -n 1 "$f/plan-$do"); sed -i 1d "$f/plan-$do"
		if [ "$line" = hang ]; then exec sleep 5; fi
		printf 'neod-tool:%s\n' "$line"; exit 0
	fi
	# a call that hangs, once; one that takes long and keeps saving how far it is
	if [ -f "$f/hang-$do" ]; then rm "$f/hang-$do"; exec sleep 5; fi
	if [ -f "$f/long-$do" ]; then
		mkdir -p "$f/../home/.claude/plugins/store"
		for i in 1 2 3 4 5 6 7 8; do sleep 0.1; echo "$i" >"$f/../home/.claude/plugins/store/neo_neo-os.json"; done
	fi
	# replies in turn, the last one stays
	if [ -f "$f/reply-$do.1" ]; then mv "$f/reply-$do.1" "$f/reply-$do"; elif [ -f "$f/reply-$do.2" ]; then mv "$f/reply-$do.2" "$f/reply-$do"; fi
	if [ -f "$f/reply-$do" ]; then printf 'neod-tool:'; cat "$f/reply-$do"; else echo "Not logged in"; exit 1; fi
	;;
*) : ;;
esac
`

type computer struct {
	a    *app
	fake string
	out  *bytes.Buffer
	env  map[string]string
}

func write(t *testing.T, path, text string, mode os.FileMode) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(text), mode); err != nil {
		t.Fatal(err)
	}
}

func read(path string) string {
	raw, _ := os.ReadFile(path)
	return string(raw)
}

const connectedSettings = `{"pluginConfigs":{"neo@neo-os":{"options":{"memory_url":"https://neo-host.example.com"}}}}`

func newComputer(t *testing.T) *computer {
	t.Helper()
	root := t.TempDir()
	home, fake, bin := filepath.Join(root, "home"), filepath.Join(root, "fake"), filepath.Join(root, "bin")
	write(t, filepath.Join(bin, "claude"), fakeClaude, 0o755)
	write(t, filepath.Join(fake, "plugins"), `[{"id":"neo@neo-os","version":"1.17.0","enabled":true}]`, 0o600)
	write(t, filepath.Join(home, ".claude/settings.json"), connectedSettings, 0o600)
	t.Setenv("FAKE", fake)
	t.Setenv("PATH", bin+":/usr/bin:/bin")
	out := &bytes.Buffer{}
	c := &computer{fake: fake, out: out, env: map[string]string{}}
	c.a = &app{home: home, getenv: func(name string) string { return c.env[name] }, in: strings.NewReader(""), out: out}
	return c
}

// project puts a conversation of the folder path where Claude Code keeps it.
func (c *computer) project(t *testing.T, path, session string) string {
	t.Helper()
	dir := filepath.Join(c.a.home, ".claude/projects", strings.ReplaceAll(path, "/", "-"))
	write(t, filepath.Join(dir, session+".jsonl"),
		`{"type":"mode"}`+"\n"+`{"type":"user","cwd":"`+path+`","message":{"content":"SAID-IN-A-CHAT"}}`+"\n", 0o600)
	return dir
}

func TestVersions(t *testing.T) {
	for _, one := range []struct {
		version, needs string
		want           bool
	}{
		{"2.1.358", "2.1.326", true}, {"2.1.326", "2.1.326", true}, {"2.1.325", "2.1.326", false},
		{"2.2.0", "2.1.326", true}, {"1.9.999", "2.1.326", false}, {"1.17.0", "1.17.0", true}, {"1.16.0", "1.17.0", false},
	} {
		if got := atLeast(one.version, one.needs); got != one.want {
			t.Errorf("%s at least %s: %v", one.version, one.needs, got)
		}
	}
}

func TestScanFindsFoldersAndCounts(t *testing.T) {
	c := newComputer(t)
	alpha := c.project(t, "/work/alpha", "one")
	c.project(t, "/work/alpha", "two")
	c.project(t, "/work/beta", "three")
	write(t, filepath.Join(c.a.home, ".claude/projects/-empty/note.txt"), "x", 0o600)
	found, err := c.a.scan()
	if err != nil || len(found) != 2 {
		t.Fatalf("found %v %v", found, err)
	}
	for _, f := range found {
		if f.Path == "/work/alpha" && (f.Sessions != 2 || len(f.Dirs) != 1 || f.Dirs[0] != alpha || f.Notes == nil || *f.Notes != 0) {
			t.Errorf("alpha: %+v", f)
		}
	}
	write(t, filepath.Join(c.a.home, ".claude-mem/claude-mem.db"), "", 0o600)
	write(t, filepath.Join(filepath.Dir(c.fake), "bin/sqlite3"), "#!/bin/sh\nprintf 'one\\t4\\ntwo\\t3\\n'\n", 0o755)
	found, _ = c.a.scan()
	for _, f := range found {
		want := map[string]int{"/work/alpha": 7, "/work/beta": 0}[f.Path]
		if f.Notes == nil || *f.Notes != want {
			t.Errorf("notes of %s: %v", f.Path, f.Notes)
		}
	}
}

func sample() *list {
	yes := true
	folders := []folder{
		{Path: "/home/u/work/alpha", Sessions: 2, bytes: 3_000_000},
		{Path: "/home/u/work/alpha-copy", Sessions: 1, bytes: 1_000_000},
		{Path: "/home/u/work/beta", Sessions: 1},
		{Path: "/home/u/gone", Sessions: 4},
		{Path: "/home/u/work/done", Sessions: 1},
		{Path: "/home/u/work/a-name-" + strings.Repeat("long", 30), Sessions: 1},
	}
	return &list{all: rows(folders, []seen{
		{Path: folders[0].Path, Key: "repo", Name: "alpha"},
		{Path: folders[1].Path, Key: "repo", Name: "alpha"},
		{Path: folders[2].Path, Key: "beta", Name: "beta\x1b[31m"},
		{Path: folders[3].Path, Key: "gone", Name: "gone", Left: "gone"},
		{Path: folders[4].Path, Key: "done", Name: "done", Answer: "yes", Older: &yes},
		{Path: folders[5].Path, Key: "long", Name: "long"},
	}, "/home/u")}
}

func TestList(t *testing.T) {
	l := sample()
	if len(l.all) != 5 || len(l.all[0].folders) != 2 || l.all[0].sessions != 3 {
		t.Fatalf("rows: %d", len(l.all))
	}
	if yes, facts, older := l.chosen(); len(yes)+len(facts)+len(older) != 0 {
		t.Fatal("something is ticked before the owner ticked")
	}
	l.press("tab")
	if _, _, older := l.chosen(); len(older) != 0 {
		t.Fatal("older without a tick of the project")
	}
	l.press("space")
	l.press("tab")
	l.press("down")
	l.press("right")
	l.press("right")
	yes, facts, older := l.chosen()
	if len(yes) != 1 || len(facts) != 1 || len(older) != 1 {
		t.Fatalf("ticked: %d %d %d", len(yes), len(facts), len(older))
	}
	l.press("none")
	l.press("all")
	if yes, _, older := l.chosen(); len(yes) != 3 || len(older) != 0 {
		t.Fatalf("all: %d yes, %d older; the gone and the done one stay out", len(yes), len(older))
	}
	for _, key := range []string{"b", "e", "t"} {
		l.press(key)
	}
	if len(l.shown()) != 1 || l.press("esc") != "" || len(l.shown()) != 5 || l.press("esc") != "quit" {
		t.Fatal("filter and esc")
	}
}

func TestDrawFitsTheWindow(t *testing.T) {
	l := sample()
	l.press("space")
	for _, size := range [][2]int{{12, 14}, {40, 20}, {79, 24}, {200, 50}} {
		review, must := l.review(size[0], true)
		if must < 5 || must >= len(review) {
			t.Errorf("the names have to follow what is sent: %d of %d", must, len(review))
		}
		for _, line := range append(l.draw(paint{}, size[0], size[1]), review...) {
			if wide(line) > size[0] {
				t.Errorf("%d columns: %q is %d", size[0], line, wide(line))
			}
			if strings.ContainsRune(line, 27) {
				t.Errorf("an escape from a name: %q", line)
			}
		}
		if drawn := l.draw(paint{}, size[0], size[1]); size[1] >= 20 && len(drawn) > size[1] {
			t.Errorf("%d lines in a window of %d", len(drawn), size[1])
		}
	}
}

func TestKeys(t *testing.T) {
	read, write := io.Pipe()
	got := keys(bufio.NewReader(read))
	go func() {
		io.WriteString(write, "a \x1b[A\x1b[C\x1b[6~\r\x01")
		io.WriteString(write, "\x1b")
		time.Sleep(200 * time.Millisecond)
		io.WriteString(write, "ü")
		write.Close()
	}()
	var names []string
	for key := range got {
		names = append(names, key)
	}
	if want := "a space up right pagedown enter all esc ü"; strings.Join(names, " ") != want {
		t.Errorf("keys: %q", strings.Join(names, " "))
	}
}

func (c *computer) reply(t *testing.T, do, reply string) {
	write(t, filepath.Join(c.fake, "reply-"+do), reply+"\n", 0o600)
}

func (c *computer) looked(t *testing.T) {
	c.project(t, "/work/alpha", "one")
	c.reply(t, "check", `{"v":1,"ok":true,"state":"none"}`)
	c.reply(t, "look", `{"v":1,"ok":true,"folders":[{"path":"/work/alpha","key":"k","name":"alpha","answer":null}]}`)
}

func TestMemoryOutsideATerminalChangesNothing(t *testing.T) {
	c := newComputer(t)
	c.looked(t)
	if err := c.a.run([]string{"memory"}); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(c.out.String(), "nothing was changed") || !strings.Contains(c.out.String(), "/work/alpha") {
		t.Errorf("said: %s", c.out)
	}
	requests := read(filepath.Join(c.fake, "requests"))
	if strings.Contains(requests, "propose") || strings.Contains(requests, "SAID-IN-A-CHAT") {
		t.Errorf("requests: %s", requests)
	}
	argv := read(filepath.Join(c.fake, "argv"))
	for _, want := range []string{"--setting-sources  --settings", "--strict-mcp-config", "--no-session-persistence"} {
		if !strings.Contains(argv, want) {
			t.Errorf("the call lacks %q: %s", want, argv)
		}
	}
	cwds := strings.Fields(read(filepath.Join(c.fake, "cwd")))
	if strings.Contains(argv, "/work/alpha") || len(cwds) == 0 || slices.ContainsFunc(cwds, func(at string) bool { return at != c.a.runFolder() }) {
		t.Errorf("a folder on the command line, or not started in neod's own folder: %s", argv)
	}
}

func TestChoosingIsNotDoneFromInsideClaudeCode(t *testing.T) {
	c := newComputer(t)
	c.looked(t)
	c.a.terminal = &terminal{}
	c.env["CLAUDECODE"] = "1"
	if err := c.a.run([]string{"memory"}); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(c.out.String(), "your own terminal") {
		t.Errorf("said: %s", c.out)
	}
}

func TestSendWaitsForTheClick(t *testing.T) {
	c := newComputer(t)
	c.looked(t)
	pollEvery = time.Millisecond
	c.reply(t, "propose", `{"v":1,"ok":true,"id":"l","projects":1}`)
	c.reply(t, "check", `{"v":1,"ok":true,"state":"confirmed","applied":1}`)
	l, err := c.a.link()
	if err != nil {
		t.Fatal(err)
	}
	p, err := c.a.look(l)
	if err != nil {
		t.Fatal(err)
	}
	p.list.press("space")
	p.list.press("tab")
	if err := c.a.send(p); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(c.out.String(), "Confirmed") {
		t.Errorf("said: %s", c.out)
	}
	if requests := read(filepath.Join(c.fake, "requests")); !strings.Contains(requests, `"answer":"yes","older":true`) {
		t.Errorf("requests: %s", requests)
	}
}

func TestNoWordGoesToTheModel(t *testing.T) {
	c := newComputer(t)
	for name, change := range map[string]func(){
		"not connected": func() { write(t, filepath.Join(c.a.home, ".claude/settings.json"), "{}", 0o600) },
		"too old": func() {
			write(t, filepath.Join(c.fake, "plugins"), `[{"id":"neo@neo-os","version":"1.16.0","enabled":true}]`, 0o600)
		},
		"switched off": func() {
			write(t, filepath.Join(c.fake, "plugins"), `[{"id":"neo@neo-os","version":"1.17.0","enabled":false}]`, 0o600)
		},
		"hooks off": func() {
			write(t, filepath.Join(c.a.home, ".claude/settings.json"), `{"disableAllHooks":true,"pluginConfigs":{"neo@neo-os":{"options":{"memory_url":"https://neo-host.example.com"}}}}`, 0o600)
		},
	} {
		write(t, filepath.Join(c.a.home, ".claude/settings.json"), connectedSettings, 0o600)
		change()
		if err := c.a.run([]string{"memory"}); err == nil {
			t.Errorf("%s: went on", name)
		}
	}
	if argv := read(filepath.Join(c.fake, "argv")); strings.Contains(argv, "-p ") {
		t.Errorf("claude was asked: %s", argv)
	}
}

func TestOrigins(t *testing.T) {
	for given, ok := range map[string]bool{
		"https://neo-host.example.com": true, "http://192.168.1.10": false, "http://127.0.0.1:8080": false,
		"http://neo-host.example.com": false, "https://a@neo-host.example.com": false, "https://neo-host.example.com/x": false, "ftp://x": false,
	} {
		if _, err := origin(given); (err == nil) != ok {
			t.Errorf("%s: %v", given, err)
		}
	}
}

func TestConnectKeepsTheTokenOffTheCommandLine(t *testing.T) {
	c := newComputer(t)
	var asked string
	server := c.neod(t, func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		asked = r.URL.Path + " " + string(body)
		io.WriteString(w, `{"device":"d","token":"neo_SECRET_TOKEN"}`)
	})
	c.a.in = strings.NewReader("ABCDEF")
	if err := c.a.run([]string{"connect", "--code-stdin", server.URL}); err != nil {
		t.Fatal(err)
	}
	argv := read(filepath.Join(c.fake, "argv"))
	if !strings.Contains(asked, "/api/memory/device/connect") || !strings.Contains(asked, `"code":"ABCDEF"`) {
		t.Errorf("asked: %s", asked)
	}
	if strings.Contains(argv, "SECRET") || strings.Contains(c.out.String(), "SECRET") || strings.Contains(argv, "ABCDEF") {
		t.Errorf("shown: %s %s", argv, c.out)
	}
	if !strings.Contains(read(filepath.Join(c.fake, "configured")), "neo_SECRET_TOKEN") {
		t.Error("the token did not reach Claude Code")
	}
	if !strings.Contains(argv, "plugin install neo@neo-os") {
		t.Errorf("argv: %s", argv)
	}
}

// neod is an https server of this test, its certificate known as a user's own authority would be.
func (c *computer) neod(t *testing.T, handle http.HandlerFunc) *httptest.Server {
	t.Helper()
	server := httptest.NewTLSServer(handle)
	t.Cleanup(server.Close)
	file := filepath.Join(c.fake, "ca.pem")
	write(t, file, string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: server.Certificate().Raw})), 0o600)
	c.env["NODE_EXTRA_CA_CERTS"] = file
	return server
}

func TestRowsSayWhatAYesCovers(t *testing.T) {
	folders := []folder{{Path: "/home/u/repo/sub"}, {Path: "/home/u/copy"}}
	l := &list{all: rows(folders, []seen{
		{Path: folders[0].Path, Key: "r", Name: "repo", Root: "/home/u/repo", Answer: "facts"},
		{Path: folders[1].Path, Key: "r", Name: "repo", Root: "/home/u/copy", Answer: "facts"},
	}, "/home/u")}
	drawn := strings.Join(l.draw(paint{}, 100, 24), "\n")
	if !strings.Contains(drawn, "~/repo +1 (only facts now)") {
		t.Errorf("drawn: %s", drawn)
	}
	l.press("all")
	if yes, _, _ := l.chosen(); len(yes) != 0 {
		t.Error("all turned only facts into a Yes")
	}
	l.press("space")
	review, _ := l.review(100, false)
	if said := strings.Join(review, "\n"); !strings.Contains(said, "~/repo/sub") || !strings.Contains(said, "~/copy") {
		t.Errorf("the review names every folder: %s", said)
	}
}

func TestOlderVersions(t *testing.T) {
	for _, one := range []struct {
		version, than string
		want          bool
	}{
		{"0.1.0-beta.9", "0.1.0-beta.10", true}, {"0.1.0-beta.10", "0.1.0-beta.10", false}, {"0.1.0-beta.11", "0.1.0-beta.10", false},
		{"0.1.0-beta.10", "0.1.0", true}, {"0.1.0", "0.1.0-beta.10", false}, {"0.1.1-beta.1", "0.1.0", false}, {"0.2.0", "0.10.0", true},
	} {
		if got := older(one.version, one.than); got != one.want {
			t.Errorf("%s older than %s: %v", one.version, one.than, got)
		}
	}
}

func TestImportGoesOnPastAFailureAndSaysHowFar(t *testing.T) {
	c := newComputer(t)
	busyWait, neodWait = time.Millisecond, time.Millisecond
	notesStuckAfter = 4
	c.reply(t, "import.1", `{"v":1,"ok":true,"why":"busy","list":"none","projects":[],"failed":[],"held":[],"notes":"off"}`)
	c.reply(t, "import.2", `{"v":1,"ok":true,"why":"","list":"none","projects":[{"localId":"a","name":"alpha","size":100,"done":50},{"localId":"b","name":"beta","size":100,"done":0}],"failed":["b"],"held":[],"notes":"running"}`)
	run := func() {
		if err := c.a.run([]string{"memory", "import"}); err != nil {
			t.Fatal(err)
		}
	}
	// the last reply stays: nothing moves any more, and the command ends by itself
	run()
	said := c.out.String()
	for _, want := range []string{"Another session", "beta  failed", "In all: 0 of 2 projects", "Failed: beta"} {
		if !strings.Contains(said, want) {
			t.Errorf("lacks %q: %s", want, said)
		}
	}
	c.reply(t, "import", `{"v":1,"ok":true,"why":"","list":"none","projects":[{"localId":"a","name":"alpha","size":100,"done":100}],"failed":[],"held":[],"notes":"off"}`)
	c.out.Reset()
	run()
	if !strings.Contains(c.out.String(), "In all: 1 of 1 project") || strings.Contains(c.out.String(), "Failed") {
		t.Errorf("said: %s", c.out)
	}
	if requests := read(filepath.Join(c.fake, "requests")); !strings.Contains(requests, `"skip":["b"]`) {
		t.Errorf("a failed project is not asked for again: %s", requests)
	}
}

func TestUpdateTakesOnlyWhatMatchesAndIsNotOlder(t *testing.T) {
	c := newComputer(t)
	c.a.self = filepath.Join(c.a.home, ".local/bin/neod")
	write(t, c.a.self, "old", 0o755)
	program := "#!/bin/sh\necho 0.2.0\n"
	wrong := false
	server := c.neod(t, func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/sums") {
			hash := sha256.Sum256([]byte(program))
			fmt.Fprintf(w, "%x  neod-%s-%s\n", hash, runtime.GOOS, runtime.GOARCH)
			return
		}
		if wrong {
			io.WriteString(w, "something else")
			return
		}
		io.WriteString(w, program)
	})
	write(t, filepath.Join(c.a.home, ".claude/settings.json"), `{"pluginConfigs":{"neo@neo-os":{"options":{"memory_url":"`+server.URL+`"}}}}`, 0o600)
	old := version
	defer func() { version = old }()

	wrong, version = true, "0.1.0"
	if err := c.a.run([]string{"update"}); err == nil || read(c.a.self) != "old" {
		t.Fatalf("a wrong download was taken: %v", err)
	}
	wrong, version = false, "0.3.0"
	if err := c.a.run([]string{"update"}); err == nil || read(c.a.self) != "old" {
		t.Fatalf("an older command was taken: %v", err)
	}
	version = "0.1.0"
	if err := c.a.run([]string{"update"}); err != nil || read(c.a.self) != program {
		t.Fatalf("not updated: %v %s", err, c.out)
	}
	if argv := read(filepath.Join(c.fake, "argv")); !strings.Contains(argv, "plugin update neo@neo-os") {
		t.Errorf("argv: %s", argv)
	}
}

func TestRemoveAsksAndSaysWhatStays(t *testing.T) {
	c := newComputer(t)
	c.a.self = filepath.Join(c.a.home, ".local/bin/neod")
	write(t, c.a.self, "program", 0o755)
	if err := c.a.run([]string{"remove"}); err == nil {
		t.Fatal("removed where nobody can be asked")
	}
	c.reply(t, "leave", `{"v":1,"ok":true}`)
	c.a.terminal, c.a.in = &terminal{}, strings.NewReader("n\n")
	if err := c.a.run([]string{"remove"}); err != nil || read(c.a.self) == "" {
		t.Fatalf("a no was not taken: %v", err)
	}
	if err := c.a.run([]string{"remove", "--yes"}); err != nil {
		t.Fatal(err)
	}
	argv := read(filepath.Join(c.fake, "argv"))
	if !strings.Contains(argv, "plugin uninstall neo@neo-os") || !strings.Contains(argv, "plugin marketplace remove neo-os") {
		t.Errorf("argv: %s", argv)
	}
	if read(c.a.self) != "" || !strings.Contains(c.out.String(), "What stays") {
		t.Errorf("said: %s", c.out)
	}
}

func TestTheReviewNamesNotesOnlyWhereTheyAreImported(t *testing.T) {
	three := 3
	folders := []folder{{Path: "/home/u/a", Notes: &three}}
	answers := []seen{{Path: "/home/u/a", Key: "a", Name: "a"}}
	said := func(keys ...string) string {
		l := &list{all: rows(folders, answers, "/home/u")}
		for _, key := range keys {
			l.press(key)
		}
		review, _ := l.review(200, false)
		return strings.Join(review, "\n")
	}
	// a Yes from now on, and only facts: no notes from before, and no password
	for _, got := range []string{said("space"), said("left")} {
		if strings.Contains(got, "password") || !strings.Contains(got, "only with older chats") {
			t.Errorf("notes announced: %s", got)
		}
	}
	if got := said("space", "tab"); !strings.Contains(got, "(3)") || !strings.Contains(got, "password") {
		t.Errorf("notes not announced: %s", got)
	}
}

func TestACallEndsAfterSilenceNotAfterLength(t *testing.T) {
	c := newComputer(t)
	silence = 400 * time.Millisecond
	t.Cleanup(func() { silence = 3 * time.Minute })
	done := `{"v":1,"ok":true,"why":"","list":"none","projects":[{"localId":"a","name":"alpha","size":100,"done":100}],"failed":[],"held":[],"stopped":[],"notes":"off"}`
	c.reply(t, "import", done)
	// it takes twice the time, and says all along that it is at it
	write(t, filepath.Join(c.fake, "long-import"), "", 0o600)
	if err := c.a.run([]string{"memory", "import"}); err != nil || strings.Contains(c.out.String(), "took too long") {
		t.Fatalf("ended while it worked: %v %s", err, c.out)
	}
	os.Remove(filepath.Join(c.fake, "long-import"))
	// one that hangs is ended, and the import goes on
	write(t, filepath.Join(c.fake, "hang-import"), "", 0o600)
	c.out.Reset()
	if err := c.a.run([]string{"memory", "import"}); err != nil || !strings.Contains(c.out.String(), "took too long") ||
		!strings.Contains(c.out.String(), "In all: 1 of 1 project") {
		t.Fatalf("not gone on: %v %s", err, c.out)
	}
}

func TestImportSaysWhatIsNotAllowedAndDoesNotWaitForEver(t *testing.T) {
	c := newComputer(t)
	busyWait, neodWait = time.Millisecond, time.Millisecond
	c.reply(t, "import.1", `{"v":1,"ok":true,"why":"","list":"none","projects":[{"localId":"a","name":"alpha","size":100,"done":50}],"failed":[],"held":[],"stopped":["a"],"notes":"off"}`)
	c.reply(t, "import.2", `{"v":1,"ok":true,"why":"wait","list":"none","projects":[{"localId":"a","name":"alpha","size":100,"done":50}],"failed":[],"held":[],"stopped":[],"notes":"off"}`)
	if err := c.a.run([]string{"memory", "import"}); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(c.out.String(), "alpha  is not allowed any more") || strings.Contains(c.out.String(), "failed") {
		t.Errorf("said: %s", c.out)
	}
	c.reply(t, "import", `{"v":1,"ok":true,"why":"wait","list":"none","projects":[],"failed":[],"held":[],"stopped":[],"notes":"off"}`)
	if err := c.a.run([]string{"memory", "import"}); err == nil || !strings.Contains(err.Error(), "wait") {
		t.Errorf("no end to waiting: %v", err)
	}
}

func TestTheSettingsOfACallHoldNoTokenAndAreNotKept(t *testing.T) {
	c := newComputer(t)
	write(t, filepath.Join(c.a.home, ".claude/settings.json"), `{"pluginConfigs":{"neo@neo-os":{"options":{"memory_url":"https://neo-host.example.com","memory_token":"neo_SECRET"}}}}`, 0o600)
	s, err := c.a.settings()
	if err != nil {
		t.Fatal(err)
	}
	if raw, _ := json.Marshal(s.ours()); strings.Contains(string(raw), "SECRET") || !strings.Contains(string(raw), "memory_url") {
		t.Errorf("settings of the call: %s", raw)
	}
	c.reply(t, "status", `{"v":1,"ok":true}`)
	if err := c.a.run([]string{"status"}); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(c.a.runFolder(), "settings.json")); !os.IsNotExist(err) {
		t.Error("the settings of a call stay")
	}
}

func TestRemoveTakesTheAccessBackFirstAndKeepsItselfWhereItFails(t *testing.T) {
	c := newComputer(t)
	c.a.self = filepath.Join(c.a.home, ".local/bin/neod")
	write(t, c.a.self, "program", 0o755)
	c.reply(t, "leave", `{"v":1,"ok":false,"why":"away"}`)
	write(t, filepath.Join(c.fake, "fail-uninstall"), "", 0o600)
	if err := c.a.run([]string{"remove", "--yes"}); err == nil {
		t.Fatal("a failed step is no success")
	}
	said := c.out.String()
	if read(c.a.self) == "" || !strings.Contains(said, "still stands") || !strings.Contains(said, "Remove access") {
		t.Errorf("said: %s", said)
	}
	os.Remove(filepath.Join(c.fake, "fail-uninstall"))
	c.reply(t, "leave", `{"v":1,"ok":true}`)
	c.out.Reset()
	if err := c.a.run([]string{"remove", "--yes"}); err != nil {
		t.Fatal(err)
	}
	said = c.out.String()
	if read(c.a.self) != "" || !strings.Contains(said, "taken back") {
		t.Errorf("said: %s", said)
	}
	requests, argv := read(filepath.Join(c.fake, "requests")), read(filepath.Join(c.fake, "argv"))
	if !strings.Contains(requests, `"do":"leave"`) || strings.Index(argv, "/neo-tool") > strings.Index(argv, "plugin uninstall") {
		t.Errorf("not before the plugin went: %s %s", requests, argv)
	}
}

func TestImportCountsBusyAndEndedCallsOnlyInARow(t *testing.T) {
	c := newComputer(t)
	busyWait = time.Millisecond
	silence = 400 * time.Millisecond
	ended, busy := endedMost, busyMost
	endedMost, busyMost = 1, 1
	t.Cleanup(func() { silence, endedMost, busyMost = 3*time.Minute, ended, busy })
	piece := func(why string, done int) string {
		return fmt.Sprintf(`{"v":1,"ok":true,"why":"%s","list":"none","projects":[{"localId":"a","name":"alpha","size":100,"done":%d}],"failed":[],"held":[],"stopped":[],"notes":"off"}`, why, done)
	}
	for _, plan := range [][]string{
		{"hang", piece("", 30), "hang", piece("", 100)},
		{piece("busy", 0), piece("", 30), piece("busy", 30), piece("", 100)},
	} {
		c.out.Reset()
		write(t, filepath.Join(c.fake, "plan-import"), strings.Join(plan, "\n")+"\n", 0o600)
		if err := c.a.run([]string{"memory", "import"}); err != nil || !strings.Contains(c.out.String(), "In all: 1 of 1 project") {
			t.Fatalf("given up: %v %s", err, c.out)
		}
	}
}

func TestASecondRemoveKnowsTheAccessWasTakenBack(t *testing.T) {
	c := newComputer(t)
	c.a.self = filepath.Join(c.a.home, ".local/bin/neod")
	write(t, c.a.self, "program", 0o755)
	c.reply(t, "leave", `{"v":1,"ok":true}`)
	write(t, filepath.Join(c.fake, "fail-marketplace"), "", 0o600)
	if err := c.a.run([]string{"remove", "--yes"}); err == nil {
		t.Fatal("a failed step is no success")
	}
	// the plugin went, so nothing is left to ask through
	write(t, filepath.Join(c.fake, "plugins"), `[]`, 0o600)
	os.Remove(filepath.Join(c.fake, "fail-marketplace"))
	c.out.Reset()
	if err := c.a.run([]string{"remove", "--yes"}); err != nil {
		t.Fatalf("%v %s", err, c.out)
	}
	if said := c.out.String(); strings.Contains(said, "still stands") || !strings.Contains(said, "taken back") || read(c.a.self) != "" {
		t.Errorf("said: %s", said)
	}
}
