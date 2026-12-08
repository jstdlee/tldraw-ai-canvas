// The moejs sidecar (M0 hello): a small localhost HTTP service that runs one
// JS node per request in a fresh moejs runtime.
//
//	POST /run  {"code": "<module source exporting run(input)>", "input": <any>}
//	           → {"ok": true, "result": <any>}
//	           → {"ok": false, "error": "..."}
//
// The runtime gets exactly two host functions — the M0 default shape of
// "outbound network allowed, server capability does not exist":
//
//	httpOut(url)   → string   Go http client GET (outbound only; nothing here can listen)
//	readFile(path) → string   file read, only under the declared data directory
package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/MoeForge/moejs"
)

// The declared data directory: readFile refuses anything outside it.
// Overridable with MOEJS_DATA_DIR (same layout in the workbench container and
// on the host: the repo root bind-mounts at /work).
var dataDir = envOr("MOEJS_DATA_DIR", "/work/data")

const (
	maxFileBytes  = 4 << 20 // 4 MB
	maxHTTPBytes  = 2 << 20 // 2 MB
	httpTimeout   = 30 * time.Second
	runTimeout    = 30 * time.Second
	defaultListen = "127.0.0.1:8927"
)

func envOr(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}

// resolveDataPath maps a request path under the declared data directory, or
// returns an error for anything outside it (absolute paths elsewhere, .., and
// even a symlinked escape would still be caught by the Clean+prefix check for
// the paths we control; the directory itself is plain files in M0).
func resolveDataPath(requested string) (string, error) {
	if requested == "" {
		return "", fmt.Errorf("readFile needs a path under %s", dataDir)
	}
	clean := filepath.Clean(requested)
	if !filepath.IsAbs(clean) {
		clean = filepath.Join(dataDir, clean)
	}
	if clean != dataDir && !strings.HasPrefix(clean, dataDir+string(filepath.Separator)) {
		return "", fmt.Errorf("readFile: %q is outside the declared data directory (%s)", requested, dataDir)
	}
	return clean, nil
}

// readFileHost is the only file capability: read a file under the declared
// data directory, up to maxFileBytes, as a string.
func readFileHost(r *moejs.Realm, this moejs.Value, args []moejs.Value) (moejs.Value, error) {
	path, err := resolveDataPath(moejs.Arg(args, 0).String())
	if err != nil {
		return moejs.Undefined(), r.RangeError("%s", err.Error())
	}
	file, err := os.Open(path)
	if err != nil {
		return moejs.Undefined(), fmt.Errorf("readFile: %v", err)
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return moejs.Undefined(), fmt.Errorf("readFile: %v", err)
	}
	if info.Size() > maxFileBytes {
		return moejs.Undefined(), r.RangeError("readFile: %q is larger than %d bytes", path, maxFileBytes)
	}
	content, err := io.ReadAll(io.LimitReader(file, maxFileBytes))
	if err != nil {
		return moejs.Undefined(), fmt.Errorf("readFile: %v", err)
	}
	return moejs.String(string(content)), nil
}

// httpOutHost is the only network capability: an outbound GET. Nothing in the
// runtime can bind or listen — the capability simply does not exist.
func httpOutHost(r *moejs.Realm, this moejs.Value, args []moejs.Value) (moejs.Value, error) {
	url := strings.TrimSpace(moejs.Arg(args, 0).String())
	if !strings.HasPrefix(url, "http://") && !strings.HasPrefix(url, "https://") {
		return moejs.Undefined(), r.TypeError("httpOut needs an http(s) URL")
	}
	client := &http.Client{Timeout: httpTimeout}
	res, err := client.Get(url)
	if err != nil {
		return moejs.Undefined(), fmt.Errorf("httpOut: %v", err)
	}
	defer res.Body.Close()
	body, err := io.ReadAll(io.LimitReader(res.Body, maxHTTPBytes))
	if err != nil {
		return moejs.Undefined(), fmt.Errorf("httpOut: %v", err)
	}
	return moejs.String(res.Status + "\n" + string(body)), nil
}

type runRequest struct {
	Code  string          `json:"code"`
	Input json.RawMessage `json:"input"`
	// Lang: "js" (default) or "ts". TypeScript is compiled with moejs's own
	// CompileTS (types erased; a type error is a compile error, not a runtime one).
	Lang string `json:"lang,omitempty"`
}

// runOnce builds a fresh runtime for one request: new runtime per node run,
// the host functions (httpOut, readFile, log), the module compiled from the
// request's code, and `run(input)` called under a run timeout. The returned
// result is the fulfillment value when run is async (a Call on an async
// function returns its promise; the jobs run before Call returns).
func runOnce(req runRequest) (result any, logs []string, err error) {
	compile := moejs.Compile
	if req.Lang == "ts" {
		compile = moejs.CompileTS
	}
	mod, err := compile("node.js", req.Code)
	if err != nil {
		return nil, nil, fmt.Errorf("compile: %v", err)
	}
	hook, err := mod.Hook("run")
	if err != nil {
		return nil, nil, fmt.Errorf("the code must export `run(input)`: %v", err)
	}
	rt := moejs.NewRuntime(moejs.Options{})
	// rt.Function only builds the function value; SetGlobal makes it a global.
	if err := rt.SetGlobal("httpOut", rt.Function("httpOut", 1, httpOutHost)); err != nil {
		return nil, nil, fmt.Errorf("attach httpOut: %v", err)
	}
	if err := rt.SetGlobal("readFile", rt.Function("readFile", 1, readFileHost)); err != nil {
		return nil, nil, fmt.Errorf("attach readFile: %v", err)
	}
	// `log` is the one output channel: the module (built by the server route)
	// defines a `console` shim over it. moejs itself ships no console.
	logHost := func(r *moejs.Realm, this moejs.Value, args []moejs.Value) (moejs.Value, error) {
		parts := make([]string, len(args))
		for i := range args {
			parts[i] = moejs.Arg(args, i).String()
		}
		logs = append(logs, strings.Join(parts, " "))
		return moejs.Undefined(), nil
	}
	if err := rt.SetGlobal("log", rt.Function("log", 1, logHost)); err != nil {
		return nil, nil, fmt.Errorf("attach log: %v", err)
	}
	if err := rt.Load(mod); err != nil {
		return nil, logs, fmt.Errorf("load: %v", err)
	}
	arg := moejs.Undefined()
	if len(req.Input) > 0 {
		arg, err = rt.ParseJSON(req.Input)
		if err != nil {
			return nil, logs, fmt.Errorf("input is not valid JSON: %v", err)
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), runTimeout)
	defer cancel()
	stop := context.AfterFunc(ctx, func() { rt.Interrupt(context.Cause(ctx)) })
	defer stop()
	value, err := rt.Call(hook, arg)
	if err != nil {
		return nil, logs, err
	}
	// An async run settles before Call returns (the jobs run at the end of a
	// Call): unwrap the promise so the response carries the value, and turn a
	// rejected run into the structured error (a Call on an async function
	// itself reports no error for a rejection).
	if state, inner, ok := moejs.PromiseResult(value); ok {
		if state == moejs.PromiseRejected {
			if msg, gerr := rt.Get(inner, "message"); gerr == nil {
				if text := msg.String(); text != "" && text != "undefined" {
					return nil, logs, fmt.Errorf("%s", text)
				}
			}
			return nil, logs, fmt.Errorf("the run failed (no error message)")
		}
		if state == moejs.PromiseFulfilled {
			value = inner
		}
	}
	result, err = rt.ToGo(value)
	return result, logs, err
}

func handleRun(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "POST only", http.StatusMethodNotAllowed)
		return
	}
	var req runRequest
	if err := json.NewDecoder(io.LimitReader(r.Body, 8<<20)).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "bad request body: " + err.Error()})
		return
	}
	if strings.TrimSpace(req.Code) == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "no code"})
		return
	}
	result, logs, err := runOnce(req)
	if err != nil {
		body := map[string]any{"ok": false, "error": err.Error()}
		if len(logs) > 0 {
			body["logs"] = logs
		}
		writeJSON(w, http.StatusOK, body)
		return
	}
	body := map[string]any{"ok": true, "result": result}
	if len(logs) > 0 {
		body["logs"] = logs
	}
	writeJSON(w, http.StatusOK, body)
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}

func main() {
	if _, err := os.Stat(dataDir); err != nil {
		log.Fatalf("declared data directory %s is not readable: %v", dataDir, err)
	}
	addr := envOr("EXECD_LISTEN", defaultListen)
	mux := http.NewServeMux()
	mux.HandleFunc("/run", handleRun)
	log.Printf("execd (moejs sidecar) listening on http://%s, data dir %s", addr, dataDir)
	server := &http.Server{Addr: addr, Handler: mux, ReadHeaderTimeout: 10 * time.Second}
	log.Fatal(server.ListenAndServe())
}
