package agent

import (
	"context"
	"log/slog"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestXdcodeCatalogAndExecution(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("requires a POSIX shell")
	}
	fakePath := writeFakeCodexAppServer(t, `
set -eu
case "$1" in
models)
  [ "$2" = list ] && [ "$3" = --json ]
  echo '{"models":[{"id":"primary-shared","model":"shared","provider":"primary","reasoning_efforts":[]},{"id":"secondary-shared","name":"Secondary model","model":"shared","provider":"secondary","compatibility":"unverified","reasoning_efforts":["none","low","high","custom-level"],"default_reasoning_effort":"high"},{"id":"incompatible","model":"bad","provider":"primary","compatibility":"incompatible"}]}'
  exit 0 ;;
app-server) [ "$XDCODE_HOME" = "$CODEX_HOME" ] ;;
*) exit 1 ;;
esac
IFS= read -r request
echo '{"jsonrpc":"2.0","id":1,"result":{}}'
IFS= read -r request
IFS= read -r request
case "$request" in
  *'"method":"thread/start"'*'"model":null'*) expected_effort=high ;;
  *'"method":"thread/resume"'*'"model":null'*'"threadId":"thread-test"'*) expected_effort=custom-level ;;
  *) exit 2 ;;
esac
echo '{"jsonrpc":"2.0","id":2,"result":{"thread":{"id":"thread-test"}}}'
IFS= read -r request
case "$request" in
  *'"method":"thread/settings/update"'*'"catalogId":"secondary-shared"'*'"effort":"'"$expected_effort"'"'*'"model":"shared"'*'"provider":"secondary"'*) ;;
  *) exit 3 ;;
esac
echo '{"jsonrpc":"2.0","id":3,"result":{}}'
IFS= read -r request
case "$request" in *'"method":"turn/start"'*) ;; *) exit 4 ;; esac
echo '{"jsonrpc":"2.0","id":4,"result":{"turn":{"id":"turn-test"}}}'
echo '{"jsonrpc":"2.0","method":"turn/started","params":{"threadId":"thread-test","turn":{"id":"turn-test"}}}'
echo '{"jsonrpc":"2.0","method":"item/completed","params":{"threadId":"thread-test","turnId":"turn-test","item":{"type":"agentMessage","id":"msg-test","text":"OK"}}}'
echo '{"jsonrpc":"2.0","method":"turn/completed","params":{"threadId":"thread-test","turn":{"id":"turn-test","status":"completed"}}}'
while IFS= read -r request; do :; done
`)
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	catalog, err := ListModels(ctx, "xdcode", Command{Path: fakePath})
	if err != nil || len(catalog.Models) != 2 || catalog.Models[1].ID != "secondary-shared" || catalog.Models[1].Provider != "secondary" || catalog.Models[1].Label != "Secondary model" {
		t.Fatalf("unexpected catalog: %+v, %v", catalog, err)
	}
	thinking := catalog.Models[1].Thinking
	if catalog.Models[0].Thinking != nil || thinking == nil || thinking.DefaultLevel != "high" || len(thinking.SupportedLevels) != 4 {
		t.Fatalf("unexpected thinking capabilities: %+v, %+v", catalog.Models[0].Thinking, thinking)
	}
	for _, check := range []struct {
		model string
		level string
		valid bool
	}{
		{model: "secondary-shared", level: "custom-level", valid: true},
		{model: "secondary-shared", level: "max"},
		{model: "primary-shared", level: "low"},
		{level: "high"},
	} {
		valid, err := ValidateThinkingLevelWith(func() (Catalog, error) { return catalog, nil }, "xdcode", check.model, check.level)
		if err != nil || valid != check.valid {
			t.Fatalf("model %q level %q: valid=%t, err=%v", check.model, check.level, valid, err)
		}
	}
	if !IsKnownThinkingValue("xdcode", "custom-level") || !ThinkingLevelRejectedWithoutModel("xdcode") {
		t.Fatal("xdcode must accept catalog-native levels with an explicit model")
	}
	taskHome := t.TempDir()
	backend, err := ResolveBackend("xdcode", Config{
		ExecutablePath: fakePath,
		Env:            map[string]string{"CODEX_HOME": taskHome, "XDCODE_HOME": taskHome},
		Logger:         slog.Default(),
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := backend.Execute(ctx, "prompt", ExecOptions{Model: "incompatible"}); err == nil || !strings.Contains(err.Error(), "unavailable") {
		t.Fatalf("expected incompatible model rejection, got %v", err)
	}
	for _, run := range []struct{ previous, level string }{{}, {previous: "thread-test", level: "custom-level"}} {
		session, err := backend.Execute(ctx, "prompt", ExecOptions{Model: "secondary-shared", ThinkingLevel: run.level, Cwd: taskHome, ResumeSessionID: run.previous, Timeout: 5 * time.Second})
		if err != nil {
			t.Fatal(err)
		}
		for range session.Messages {
		}
		if result := <-session.Result; result.Status != "completed" || result.Output != "OK" || result.SessionID != "thread-test" {
			t.Fatalf("previous session %q: unexpected result %+v", run.previous, result)
		}
	}
}
