//go:build windows

// Per-user installer. Build using Go 1.24+ with an appended, pinned ZIP.
// The embedded checksum detects corruption. Distribute only trusted installers.
package main

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"unsafe"
)

// Populated by -ldflags "-X main.payloadSHA256=... -X main.payloadBytes=...".
var payloadSHA256, payloadBytes string

const appName = "WorkflowStudio.exe"

func payload(src io.ReaderAt, size int64) (*zip.Reader, error) {
	n, err := strconv.ParseInt(payloadBytes, 10, 64)
	if err != nil || n <= 0 || n >= size {
		return nil, errors.New("安装包大小异常，请重新获取完整的安装文件。")
	}
	section := io.NewSectionReader(src, size-n, n)
	hash := sha256.New()
	if written, err := io.Copy(hash, section); err != nil || written != n || hex.EncodeToString(hash.Sum(nil)) != strings.ToLower(payloadSHA256) {
		return nil, errors.New("安装包 SHA-256 校验失败，请重新获取可信安装包。")
	}
	z, err := zip.NewReader(section, n)
	if err != nil {
		return nil, err
	}
	if len(z.File) > 100000 {
		return nil, errors.New("安装包文件过多")
	}
	seen := make(map[string]bool)
	var total uint64
	app, resources := false, false
	for _, file := range z.File {
		name := strings.TrimSuffix(file.Name, "/")
		folded := strings.ToLower(name)
		if !fs.ValidPath(name) || name == "." || strings.ContainsAny(name, "\\:\x00") || seen[folded] ||
			!(file.Mode().IsRegular() || file.Mode().IsDir()) || file.Mode().IsDir() != strings.HasSuffix(file.Name, "/") {
			return nil, fmt.Errorf("安装包路径或文件类型不合法：%q", file.Name)
		}
		if _, err := filepath.Localize(name); err != nil {
			return nil, err
		}
		for _, part := range strings.Split(name, "/") {
			if strings.HasSuffix(part, ".") || strings.HasSuffix(part, " ") || strings.ContainsAny(part, "*?<>|\"") {
				return nil, fmt.Errorf("Windows 文件名不合法：%q", part)
			}
		}
		seen[folded] = true
		if file.UncompressedSize64 > 8<<30-total {
			return nil, errors.New("安装包解压体积超过上限")
		}
		total += file.UncompressedSize64
		if file.Mode().IsRegular() && file.UncompressedSize64 > 0 {
			app = app || name == appName
			resources = resources || strings.HasPrefix(name, "resources/")
		}
	}
	if !app || !resources {
		return nil, errors.New("缺少工作流应用或资源文件")
	}
	return z, nil
}

// Every write is relative to a fresh private staging directory. Do not follow
// archive-created links, reuse existing files, or write over another release.
func installFile(root *os.Root, file *zip.File, verify bool) error {
	name := filepath.FromSlash(strings.TrimSuffix(file.Name, "/"))
	if !verify {
		parent := filepath.Dir(name)
		if file.Mode().IsDir() {
			parent = name
		}
		current := "."
		for _, component := range strings.Split(parent, string(filepath.Separator)) {
			if component == "." {
				continue
			}
			current = filepath.Join(current, component)
			if err := root.Mkdir(current, 0700); err != nil && !errors.Is(err, fs.ErrExist) {
				return err
			}
			if info, err := root.Lstat(current); err != nil || !info.IsDir() {
				return fmt.Errorf("安装路径冲突：%s", current)
			}
		}
	}
	if file.Mode().IsDir() {
		return nil
	}
	src, err := file.Open()
	if err != nil {
		return err
	}
	defer src.Close()
	if verify {
		info, err := root.Lstat(name)
		if err != nil || !info.Mode().IsRegular() || info.Size() != int64(file.UncompressedSize64) {
			return fmt.Errorf("已安装文件缺失或大小不符：%s", name)
		}
		dst, err := root.Open(name)
		if err != nil {
			return err
		}
		defer dst.Close()
		original, local := sha256.New(), sha256.New()
		if _, err = io.Copy(original, src); err != nil {
			return err
		}
		if _, err = io.Copy(local, dst); err != nil {
			return err
		}
		if !bytes.Equal(original.Sum(nil), local.Sum(nil)) {
			return fmt.Errorf("已安装文件已改变：%s", name)
		}
		return nil
	}
	dst, err := root.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	written, err := io.Copy(dst, src)
	closeErr := dst.Close()
	if err != nil {
		return err
	}
	if written != int64(file.UncompressedSize64) {
		return io.ErrUnexpectedEOF
	}
	return closeErr
}

func process(z *zip.Reader, dir string, verify bool, progress func(int, int)) error {
	root, err := os.OpenRoot(dir)
	if err != nil {
		return err
	}
	defer root.Close()
	for i, entry := range z.File {
		if err := installFile(root, entry, verify); err != nil {
			return err
		}
		if i%25 == 0 || i+1 == len(z.File) {
			progress(i+1, len(z.File))
		}
	}
	return nil
}

func install(z *zip.Reader, dir string, progress func(int, int)) error {
	info, err := os.Lstat(dir)
	if err == nil {
		if !info.IsDir() {
			return errors.New("目标位置已被其他文件或链接占用")
		}
		if err = process(z, dir, true, progress); err != nil {
			return fmt.Errorf("现有安装未通过校验，未覆盖任何文件。请先退出应用并将旧程序目录移至其他位置，再重新安装。\n%w", err)
		}
		return nil
	}
	if !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	parent := filepath.Dir(dir)
	if err = os.MkdirAll(parent, 0700); err != nil {
		return err
	}
	stage, err := os.MkdirTemp(parent, ".install-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(stage)
	if err = process(z, stage, false, progress); err != nil {
		return err
	}
	return os.Rename(stage, dir)
}

// Native Windows UI and shortcuts. No shell, downloaded helper or elevated token.
var user32 = syscall.NewLazyDLL("user32.dll")
var shell32 = syscall.NewLazyDLL("shell32.dll")
var ole32 = syscall.NewLazyDLL("ole32.dll")

func wide(s string) *uint16 {
	str, _ := syscall.UTF16PtrFromString(strings.ReplaceAll(s, "\x00", ""))
	return str
}
func message(s string, flags uintptr) bool {
	result, _, _ := user32.NewProc("MessageBoxW").Call(0, uintptr(unsafe.Pointer(wide(s))), uintptr(unsafe.Pointer(wide("工作流平台 · 安装程序"))), flags|0x10000)
	return result == 6 // IDYES
}

const ask = 0x04 | 0x20 // MB_YESNO | MB_ICONQUESTION
func folder(id uintptr) (string, error) {
	var path [260]uint16
	hr, _, _ := shell32.NewProc("SHGetFolderPathW").Call(0, id, 0, 0, uintptr(unsafe.Pointer(&path[0])))
	if hr != 0 {
		return "", fmt.Errorf("无法确定当前用户的 Windows 目录 (0x%08x)", uint32(hr))
	}
	dir := syscall.UTF16ToString(path[:])
	if !filepath.IsAbs(dir) {
		return "", errors.New("当前用户目录无效")
	}
	return dir, nil
}

type object struct{ table *[21]uintptr }

func create(clsid, iid *syscall.GUID) (*object, error) {
	var obj *object
	hr, _, _ := ole32.NewProc("CoCreateInstance").Call(uintptr(unsafe.Pointer(clsid)), 0, 1, uintptr(unsafe.Pointer(iid)), uintptr(unsafe.Pointer(&obj)))
	if int32(hr) < 0 || obj == nil {
		return nil, fmt.Errorf("Windows COM 错误 0x%08x", uint32(hr))
	}
	return obj, nil
}

//go:uintptrescapes
func (obj *object) call(index int, args ...uintptr) error {
	hr, _, _ := syscall.SyscallN(obj.table[index], append([]uintptr{uintptr(unsafe.Pointer(obj))}, args...)...)
	if int32(hr) < 0 {
		return fmt.Errorf("Windows 接口错误 0x%08x", uint32(hr))
	}
	return nil
}

// IShellLinkW and IPersistFile use the same standard GUID suffix.
func guid(first uint32) *syscall.GUID {
	return &syscall.GUID{Data1: first, Data4: [8]byte{0xc0, 0, 0, 0, 0, 0, 0, 0x46}}
}
func shortcut(exe, linkPath string) error {
	link, err := create(guid(0x21401), guid(0x214f9))
	if err != nil {
		return err
	}
	defer link.call(2)
	path, working, out := wide(exe), wide(filepath.Dir(exe)), wide(linkPath)
	defer runtime.KeepAlive([]*uint16{path, working, out})
	if err = link.call(20, uintptr(unsafe.Pointer(path))); err != nil {
		return err
	}
	if err = link.call(9, uintptr(unsafe.Pointer(working))); err != nil {
		return err
	}
	var file *object
	iid := guid(0x10b)
	err = link.call(0, uintptr(unsafe.Pointer(iid)), uintptr(unsafe.Pointer(&file)))
	runtime.KeepAlive(iid)
	if err != nil {
		return err
	}
	if file == nil {
		return errors.New("无法写入快捷方式")
	}
	defer file.call(2)
	return file.call(6, uintptr(unsafe.Pointer(out)), 1)
}

// Optional shell progress dialog. Confirmation and error prompts also work
// on managed workstations that disable this shell component.
func showProgress() (*object, error) {
	d, err := create(&syscall.GUID{Data1: 0xf8383852, Data2: 0xfcd3, Data3: 0x11d1, Data4: [8]byte{0xa6, 0xb9, 0, 0x60, 0x97, 0xdf, 0x5b, 0xd4}},
		&syscall.GUID{Data1: 0xebbc7c04, Data2: 0x315e, Data3: 0x11d2, Data4: [8]byte{0xb6, 0x2f, 0, 0x60, 0x97, 0xdf, 0x5b, 0xd4}})
	if err != nil {
		return nil, err
	}
	title := wide("正在校验并安装工作流平台")
	d.call(5, uintptr(unsafe.Pointer(title)))
	runtime.KeepAlive(title)
	if err = d.call(3, 0, 0, 0x20|0x04, 0); err != nil {
		d.call(2)
		return nil, err
	}
	return d, nil
}

func deploy(dir string) error {
	progress, _ := showProgress()
	if progress != nil {
		defer progress.call(2)
		defer progress.call(4)
	}
	path, err := os.Executable()
	if err != nil {
		return err
	}
	src, err := os.Open(path)
	if err != nil {
		return err
	}
	defer src.Close()
	info, err := src.Stat()
	if err != nil {
		return err
	}
	z, err := payload(src, info.Size())
	if err != nil {
		return err
	}
	return install(z, dir, func(current, total int) {
		if progress != nil {
			progress.call(8, uintptr(current), uintptr(total))
		}
	})
}

func run() error {
	local, err := folder(0x1c) // CSIDL_LOCAL_APPDATA
	if err != nil {
		return err
	}
	if len(payloadSHA256) != 64 {
		return errors.New("安装包未完成构建。")
	}
	if _, err := hex.DecodeString(payloadSHA256); err != nil {
		return err
	}
	dir := filepath.Join(local, "Programs", "WorkflowStudio", "app-"+strings.ToLower(payloadSHA256[:16]))
	title := "是否为当前用户安装工作流平台？"
	if _, err = os.Lstat(dir); err == nil {
		title = "本版本已安装。是否校验现有安装并继续？"
	}
	if !message(title+"\n\n程序目录\n"+dir+"\n\n不会更改系统 PATH 或覆盖其他版本和工作区。", ask) {
		return nil
	}
	if err = deploy(dir); err != nil {
		return err
	}
	exe := filepath.Join(dir, appName)
	if message("工作流平台已就绪。是否创建或更新当前用户的桌面快捷方式？", ask) {
		desk, err := folder(0x10) // CSIDL_DESKTOPDIRECTORY
		if err == nil {
			err = shortcut(exe, filepath.Join(desk, "Workflow Studio.lnk"))
		}
		if err != nil {
			message("未能创建桌面快捷方式，可手动启动应用。\n"+err.Error(), 0x30)
		}
	}
	if message("是否现在启动工作流平台？\n\n"+exe, ask) {
		cmd := exec.Command(exe)
		cmd.Dir = dir
		if err = cmd.Start(); err != nil {
			return fmt.Errorf("已完成安装，但启动失败：%w", err)
		}
		cmd.Process.Release()
	}
	return nil
}

func main() {
	runtime.LockOSThread()
	hr, _, _ := ole32.NewProc("CoInitializeEx").Call(0, 2)
	if int32(hr) >= 0 {
		defer ole32.NewProc("CoUninitialize").Call()
	}
	if err := run(); err != nil {
		message(err.Error(), 0x10)
		os.Exit(1)
	}
}
