package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"
)

// folder is one folder Claude Code has conversations of.
type folder struct {
	Path     string   `json:"path"`
	Dirs     []string `json:"dirs"`
	Sessions int      `json:"sessions"`
	Notes    *int     `json:"notes"`
	bytes    int64
	used     time.Time
}

// how far into a conversation its folder is looked for, and how much of one line is taken
const (
	linesLooked = 200
	lineMax     = 4 << 20
)

// folderOf reads a conversation only until it names its folder, and keeps nothing else of it.
func folderOf(file string) string {
	f, err := os.Open(file)
	if err != nil {
		return ""
	}
	defer f.Close()
	lines := bufio.NewScanner(f)
	lines.Buffer(make([]byte, 64<<10), lineMax)
	for n := 0; n < linesLooked && lines.Scan(); n++ {
		if !bytes.Contains(lines.Bytes(), []byte(`"cwd"`)) {
			continue
		}
		var row struct {
			Cwd string `json:"cwd"`
		}
		if json.Unmarshal(lines.Bytes(), &row) == nil && filepath.IsAbs(row.Cwd) {
			return row.Cwd
		}
	}
	return ""
}

// noteCounts asks claude-mem's database how many notes each conversation has: numbers only. Nil where it cannot be told.
func (a *app) noteCounts() map[string]int {
	dir := a.getenv("CLAUDE_MEM_DATA_DIR")
	if dir == "" {
		dir = filepath.Join(a.home, ".claude-mem")
	}
	database := filepath.Join(dir, "claude-mem.db")
	if _, err := os.Stat(database); os.IsNotExist(err) {
		// no claude-mem here: there are none, which is not the same as not counted
		return map[string]int{}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	// a settings file of the user's own for sqlite3 would change what it prints
	said, err := exec.CommandContext(ctx, "sqlite3", "-init", os.DevNull, "-batch", "-list", "-readonly", "-separator", "\t", database,
		"SELECT s.content_session_id, COUNT(*) FROM observations o JOIN sdk_sessions s ON s.memory_session_id = o.memory_session_id GROUP BY 1").Output()
	if err != nil {
		return nil
	}
	counts := map[string]int{}
	for _, line := range strings.Split(string(said), "\n") {
		if id, number, ok := strings.Cut(line, "\t"); ok {
			counts[id], _ = strconv.Atoi(number)
		}
	}
	return counts
}

// scan lists the folders Claude Code keeps conversations of, the one used last first. The names of its own folders cannot
// be turned back into paths, so a conversation says which folder it was in.
func (a *app) scan() ([]folder, error) {
	root := filepath.Join(a.configDir(), "projects")
	entries, err := os.ReadDir(root)
	if os.IsNotExist(err) {
		return nil, nil
	}
	if err != nil {
		return nil, stop("Claude Code's conversations cannot be read.")
	}
	notes := a.noteCounts()
	byPath := map[string]*folder{}
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		dir := filepath.Join(root, entry.Name())
		files, err := os.ReadDir(dir)
		if err != nil {
			continue
		}
		var one folder
		var newest []string
		times := map[string]time.Time{}
		noted := 0
		for _, file := range files {
			id, is := strings.CutSuffix(file.Name(), ".jsonl")
			info, err := file.Info()
			if !is || err != nil || !info.Mode().IsRegular() || info.Size() == 0 {
				continue
			}
			path := filepath.Join(dir, file.Name())
			one.Sessions++
			one.bytes += info.Size()
			newest = append(newest, path)
			times[path] = info.ModTime()
			if info.ModTime().After(one.used) {
				one.used = info.ModTime()
			}
			noted += notes[id]
		}
		sort.Slice(newest, func(i, j int) bool { return times[newest[i]].After(times[newest[j]]) })
		where := ""
		for i := 0; i < len(newest) && i < 5 && where == ""; i++ {
			where = folderOf(newest[i])
		}
		if where == "" {
			continue
		}
		known := byPath[where]
		if known == nil {
			known = &folder{Path: where}
			byPath[where] = known
		}
		known.Dirs = append(known.Dirs, dir)
		known.Sessions += one.Sessions
		known.bytes += one.bytes
		if one.used.After(known.used) {
			known.used = one.used
		}
		if notes != nil {
			sum := noted
			if known.Notes != nil {
				sum += *known.Notes
			}
			known.Notes = &sum
		}
	}
	found := make([]folder, 0, len(byPath))
	for _, f := range byPath {
		found = append(found, *f)
	}
	sort.Slice(found, func(i, j int) bool {
		if !found[i].used.Equal(found[j].used) {
			return found[i].used.After(found[j].used)
		}
		return found[i].Path < found[j].Path
	})
	return found, nil
}
