//go:build windows

package main

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"testing"
)

func fixture(t *testing.T, extra string, mode os.FileMode) []byte {
	t.Helper()
	var archive bytes.Buffer
	zw := zip.NewWriter(&archive)
	add := func(name string, mode os.FileMode) {
		info := &zip.FileHeader{Name: name, Method: zip.Deflate}
		info.SetMode(mode)
		w, err := zw.CreateHeader(info)
		if err != nil {
			t.Fatal(err)
		}
		if _, err = w.Write([]byte("fixture")); err != nil {
			t.Fatal(err)
		}
	}
	add(appName, 0700)
	add("resources/runtime/应用.py", 0600)
	if extra != "" {
		add(extra, mode)
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	payloadBytes = strconv.Itoa(archive.Len())
	payloadSHA256 = fmt.Sprintf("%x", sha256.Sum256(archive.Bytes()))
	return append([]byte("MZ-test-stub"), archive.Bytes()...)
}

func TestFreshInstallAndRepeat(t *testing.T) {
	data := fixture(t, "", 0)
	z, err := payload(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		t.Fatal(err)
	}
	out := filepath.Join(t.TempDir(), "Programs", "WorkflowStudio", "app-test")
	progress := func(int, int) {}
	for i := 0; i < 2; i++ {
		if err = install(z, out, progress); err != nil {
			t.Fatal(err)
		}
	}
	target := filepath.Join(out, appName)
	if err = os.WriteFile(target, []byte("altered"), 0600); err != nil {
		t.Fatal(err)
	}
	if install(z, out, progress) == nil {
		t.Fatal("must reject a modified installation")
	}
	if data, err := os.ReadFile(target); err != nil || string(data) != "altered" {
		t.Fatal("must preserve old directory")
	}
}

func TestChecksumAndUnsafeEntries(t *testing.T) {
	data := fixture(t, "", 0)
	data[len(data)-1] ^= 0xff
	if _, err := payload(bytes.NewReader(data), int64(len(data))); err == nil {
		t.Fatal("tampered payload accepted")
	}
	for _, name := range []string{"../outside", "/absolute", "C:/other", "back\\slash", "file:stream", "a./b", "workflowstudio.exe", "x//y", "link"} {
		mode := os.FileMode(0600)
		if name == "link" {
			mode |= os.ModeSymlink
		}
		data = fixture(t, name, mode)
		if _, err := payload(bytes.NewReader(data), int64(len(data))); err == nil {
			t.Errorf("accepted %q", name)
		}
	}
}

func TestStagingRollback(t *testing.T) {
	data := fixture(t, appName+"/conflict", 0600)
	z, err := payload(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		t.Fatal(err)
	}
	base := t.TempDir()
	if install(z, filepath.Join(base, "test"), func(int, int) {}) == nil {
		t.Fatal("file-directory conflict accepted")
	}
	if files, err := os.ReadDir(base); err != nil || len(files) != 0 {
		t.Fatal("left files after rollback")
	}
}
