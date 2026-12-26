package handler

import (
	"context"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/multica-ai/multica/server/internal/service"
	"github.com/multica-ai/multica/server/internal/testutil"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

func cleanupModelProfileTestModels(t *testing.T, models ...string) {
	t.Helper()
	dbfx.Cleanup(t, `DELETE FROM workspace_model_profile WHERE workspace_id = $1 AND model = ANY($2::text[])`, testWorkspaceID, models)
}

func listModelProfiles(t *testing.T, userID, query string) []ModelProfileResponse {
	t.Helper()
	req := newRequestAs(userID, http.MethodGet, "/api/model-profiles"+query, nil)
	var out []ModelProfileResponse
	testutil.Call(t, testHandler.ListWorkspaceModelProfiles, req).Want(http.StatusOK).JSON(&out)
	return out
}

func newRawModelProfileRequest(method, path, rawBody string) *http.Request {
	return testutil.WithHeaders(
		testutil.JSONRequest(method, path, rawBody),
		"X-User-ID", testUserID,
		"X-Workspace-ID", testWorkspaceID,
	)
}

func waitForBlockedBackendOnPID(t *testing.T, done <-chan struct{}, blockerPID int) bool {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		select {
		case <-done:
			return false
		default:
		}
		var blocked int
		if err := testPool.QueryRow(context.Background(), `
			SELECT count(*) FROM pg_stat_activity
			WHERE datname = current_database()
			  AND wait_event_type = 'Lock'
			  AND $1::int = ANY(pg_blocking_pids(pid))
		`, blockerPID).Scan(&blocked); err == nil && blocked > 0 {
			return true
		}
		time.Sleep(20 * time.Millisecond)
	}
	return false
}

func TestWorkspaceModelProfileUpsertListScopeAndIdempotency(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	runtimeID := dbfx.Runtime(t, "Model profile scope runtime")
	const (
		fastModel    = "example-fast-coder"
		deepModel    = "example-deep-reviewer"
		plannerModel = "example-balanced-planner"
	)
	cleanupModelProfileTestModels(t, fastModel, deepModel, plannerModel)

	genericBody := map[string]any{
		"model":                     fastModel,
		"speed_tier":                "fast",
		"speed_note":                "~120 tok/s",
		"reasoning_tier":            "light",
		"best_roles":                []string{"coding", "audit", "coding", "lead"},
		"personality":               "Concise implementer",
		"strengths":                 "Quick edits",
		"weaknesses":                "Shallow architecture reasoning",
		"quota_note":                "internal fast lane quota",
		"avoid_by_default":          false,
		"priority":                  40,
		"steer_after_tool_calls":    20,
		"escalate_after_tool_calls": 60,
	}
	var generic ModelProfileResponse
	testutil.Call(t, testHandler.UpsertWorkspaceModelProfile, newRequest(http.MethodPut, "/api/model-profiles", genericBody)).Want(http.StatusOK).JSON(&generic)
	if generic.ID == "" || generic.RuntimeID != nil {
		t.Fatalf("workspace-wide profile has unexpected scope: %+v", generic)
	}
	if got := strings.Join(generic.BestRoles, ","); got != "coding,audit,lead" {
		t.Fatalf("best_roles = %q, want deduplicated order coding,audit,lead", got)
	}
	if generic.Priority != 40 || generic.SpeedTier != "fast" || generic.ReasoningTier != "light" ||
		generic.SteerAfterToolCalls == nil || *generic.SteerAfterToolCalls != 20 ||
		generic.EscalateAfterToolCalls == nil || *generic.EscalateAfterToolCalls != 60 ||
		generic.QuotaNote != "internal fast lane quota" {
		t.Fatalf("workspace-wide profile did not round-trip: %+v", generic)
	}
	if generic.UpdatedByActorType == nil || *generic.UpdatedByActorType != "member" ||
		generic.UpdatedByActorID == nil || *generic.UpdatedByActorID != testUserID {
		t.Fatalf("profile actor was not recorded as the member: %+v", generic)
	}
	if generic.CreatedAt == "" || generic.UpdatedAt == "" {
		t.Fatalf("profile timestamps missing: %+v", generic)
	}

	var runtimeOverride ModelProfileResponse
	testutil.Call(t, testHandler.UpsertWorkspaceModelProfile, newRequest(http.MethodPut, "/api/model-profiles", map[string]any{
		"model":          fastModel,
		"runtime_id":     runtimeID,
		"speed_tier":     "balanced",
		"reasoning_tier": "standard",
		"best_roles":     []string{"review"},
		"priority":       40,
	})).Want(http.StatusOK).JSON(&runtimeOverride)
	if runtimeOverride.ID == generic.ID || runtimeOverride.RuntimeID == nil || *runtimeOverride.RuntimeID != runtimeID {
		t.Fatalf("runtime override did not create a distinct scoped row: %+v", runtimeOverride)
	}

	var deep ModelProfileResponse
	testutil.Call(t, testHandler.UpsertWorkspaceModelProfile, newRequest(http.MethodPut, "/api/model-profiles", map[string]any{
		"model": deepModel, "reasoning_tier": "deep", "best_roles": []string{"review", "research"}, "priority": 40,
	})).Want(http.StatusOK).JSON(&deep)
	var planner ModelProfileResponse
	testutil.Call(t, testHandler.UpsertWorkspaceModelProfile, newRequest(http.MethodPut, "/api/model-profiles", map[string]any{
		"model": plannerModel, "priority": 90,
	})).Want(http.StatusOK).JSON(&planner)

	// Ordering across the rows this test created: priority DESC, model ASC,
	// runtime NULLS FIRST.
	all := listModelProfiles(t, testUserID, "")
	owned := map[string]bool{generic.ID: true, runtimeOverride.ID: true, deep.ID: true, planner.ID: true}
	order := make([]string, 0, len(owned))
	for _, profile := range all {
		if owned[profile.ID] {
			order = append(order, profile.ID)
		}
	}
	wantOrder := []string{planner.ID, deep.ID, generic.ID, runtimeOverride.ID}
	if strings.Join(order, ",") != strings.Join(wantOrder, ",") {
		t.Fatalf("profile order = %v, want %v", order, wantOrder)
	}

	byRuntime := listModelProfiles(t, testUserID, "?runtime_id="+runtimeID)
	if len(byRuntime) != 1 || byRuntime[0].ID != runtimeOverride.ID {
		t.Fatalf("runtime filter returned %+v, want only the runtime override", byRuntime)
	}
	byModel := listModelProfiles(t, testUserID, "?model="+fastModel)
	if len(byModel) != 2 || byModel[0].ID != generic.ID || byModel[1].ID != runtimeOverride.ID {
		t.Fatalf("model filter returned %+v, want workspace-wide then runtime override", byModel)
	}

	var updated ModelProfileResponse
	testutil.Call(t, testHandler.UpsertWorkspaceModelProfile, newRequest(http.MethodPut, "/api/model-profiles", map[string]any{
		"model":                  fastModel,
		"speed_tier":             "slow",
		"best_roles":             []string{"audit", "audit"},
		"priority":               45,
		"steer_after_tool_calls": 5,
	})).Want(http.StatusOK).JSON(&updated)
	if updated.ID != generic.ID {
		t.Fatalf("idempotent upsert replaced row id: got %s want %s", updated.ID, generic.ID)
	}
	if updated.Priority != 45 || updated.SpeedTier != "slow" || strings.Join(updated.BestRoles, ",") != "audit" ||
		updated.SteerAfterToolCalls == nil || *updated.SteerAfterToolCalls != 5 ||
		updated.EscalateAfterToolCalls != nil || updated.QuotaNote != "" {
		t.Fatalf("upsert did not replace optional fields: %+v", updated)
	}
	var storedCount int
	dbfx.QueryRow(t, `SELECT count(*) FROM workspace_model_profile WHERE workspace_id = $1 AND model = $2 AND runtime_id IS NULL`, testWorkspaceID, fastModel).Scan(&storedCount)
	if storedCount != 1 {
		t.Fatalf("workspace-wide upsert stored %d rows, want 1", storedCount)
	}
	stored, err := testHandler.Queries.GetWorkspaceModelProfileByScope(context.Background(), db.GetWorkspaceModelProfileByScopeParams{
		WorkspaceID: parseUUID(testWorkspaceID),
		Model:       fastModel,
	})
	if err != nil {
		t.Fatalf("load stored profile: %v", err)
	}
	if uuidToString(stored.ID) != generic.ID || stored.Priority != 45 || stored.AvoidByDefault {
		t.Fatalf("stored profile does not match upsert: %+v", stored)
	}
	storedOverride, err := testHandler.Queries.GetWorkspaceModelProfileByScope(context.Background(), db.GetWorkspaceModelProfileByScopeParams{
		WorkspaceID: parseUUID(testWorkspaceID),
		RuntimeID:   parseUUID(runtimeID),
		Model:       fastModel,
	})
	if err != nil {
		t.Fatalf("load stored runtime override: %v", err)
	}
	if uuidToString(storedOverride.ID) != runtimeOverride.ID {
		t.Fatalf("workspace-wide upsert touched the runtime override: %+v", storedOverride)
	}
}

func TestWorkspaceModelProfilePermissionsAndQuotaNote(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	const model = "example-fast-coder"
	cleanupModelProfileTestModels(t, model)
	memberID := dbfx.User(t, "Model profile member", "model-profile-member-"+uuid.NewString()+"@example.test")
	dbfx.Member(t, testWorkspaceID, memberID, "member")
	outsiderID := dbfx.User(t, "Model profile outsider", "model-profile-outsider-"+uuid.NewString()+"@example.test")

	testutil.Call(t, testHandler.UpsertWorkspaceModelProfile, newRequest(http.MethodPut, "/api/model-profiles", map[string]any{
		"model": model, "personality": "Concise implementer", "quota_note": "internal quota only for admins", "best_roles": []string{"coding"},
	})).Want(http.StatusOK)

	ownerList := listModelProfiles(t, testUserID, "?model="+model)
	if len(ownerList) != 1 || ownerList[0].QuotaNote != "internal quota only for admins" {
		t.Fatalf("owner should see quota_note, got %+v", ownerList)
	}
	memberList := listModelProfiles(t, memberID, "?model="+model)
	if len(memberList) != 1 || memberList[0].QuotaNote != "" || memberList[0].Personality != "Concise implementer" {
		t.Fatalf("member list must hide quota_note and keep other fields: %+v", memberList)
	}
	machineListReq := newRequest(http.MethodGet, "/api/model-profiles?model="+model, nil)
	machineListReq.Header.Set("X-Actor-Source", "task_token")
	machineListReq.Header.Set("X-Agent-ID", uuid.NewString())
	var machineList []ModelProfileResponse
	testutil.Call(t, testHandler.ListWorkspaceModelProfiles, machineListReq).Want(http.StatusOK).JSON(&machineList)
	if len(machineList) != 1 || machineList[0].QuotaNote != "" || machineList[0].Personality != "Concise implementer" {
		t.Fatalf("machine credential list must hide quota_note and keep other fields: %+v", machineList)
	}

	testutil.Call(t, testHandler.UpsertWorkspaceModelProfile, newRequestAs(memberID, http.MethodPut, "/api/model-profiles", map[string]any{
		"model": model, "personality": "member overwrite",
	})).Want(http.StatusForbidden)
	testutil.Call(t, testHandler.DeleteWorkspaceModelProfile, newRequestAs(memberID, http.MethodDelete, "/api/model-profiles?model="+model, nil)).Want(http.StatusForbidden)
	testutil.Call(t, testHandler.DeleteWorkspaceModelProfile, newRequestAs(memberID, http.MethodDelete, "/api/model-profiles", map[string]any{"model": model})).Want(http.StatusForbidden)
	testutil.Call(t, testHandler.ListWorkspaceModelProfiles, newRequestAs(outsiderID, http.MethodGet, "/api/model-profiles", nil)).Want(http.StatusNotFound)

	after := listModelProfiles(t, testUserID, "?model="+model)
	if len(after) != 1 || after[0].Personality != "Concise implementer" {
		t.Fatalf("member write attempts changed the profile: %+v", after)
	}
	machineUpsertReq := newRequest(http.MethodPut, "/api/model-profiles", map[string]any{
		"model": model, "personality": "Machine update", "quota_note": "machine supplied quota",
	})
	machineUpsertReq.Header.Set("X-Actor-Source", "task_token")
	machineUpsertReq.Header.Set("X-Agent-ID", uuid.NewString())
	var machineUpsert ModelProfileResponse
	testutil.Call(t, testHandler.UpsertWorkspaceModelProfile, machineUpsertReq).Want(http.StatusOK).JSON(&machineUpsert)
	if machineUpsert.QuotaNote != "" || machineUpsert.Personality != "Machine update" {
		t.Fatalf("machine credential upsert response must hide quota_note: %+v", machineUpsert)
	}
	machineAfter := listModelProfiles(t, testUserID, "?model="+model)
	if len(machineAfter) != 1 || machineAfter[0].QuotaNote != "machine supplied quota" {
		t.Fatalf("human owner should still see stored quota_note after machine upsert: %+v", machineAfter)
	}
	testutil.Call(t, testHandler.ListWorkspaceModelProfiles, newRequestAs(testUserID, http.MethodGet, "/api/model-profiles?runtime_id=not-a-uuid", nil)).Want(http.StatusBadRequest)
}

func TestWorkspaceModelProfileValidation(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	const model = "example-fast-coder"
	cleanupModelProfileTestModels(t, model)
	dbfx.Runtime(t, "Model profile validation runtime")
	long := func(n int) string { return strings.Repeat("x", n) }
	invalid := []struct {
		name string
		body map[string]any
	}{
		{"empty model", map[string]any{"model": ""}},
		{"padded model", map[string]any{"model": " example-fast-coder "}},
		{"nul model", map[string]any{"model": "example\x00coder"}},
		{"long model", map[string]any{"model": strings.Repeat("m", 257)}},
		{"bad speed tier", map[string]any{"model": model, "speed_tier": "turbo"}},
		{"bad reasoning tier", map[string]any{"model": model, "reasoning_tier": "extreme"}},
		{"unknown role", map[string]any{"model": model, "best_roles": []string{"coding", "ops"}}},
		{"empty role", map[string]any{"model": model, "best_roles": []string{""}}},
		{"nul speed note", map[string]any{"model": model, "speed_note": "fast\x00lane"}},
		{"nul personality", map[string]any{"model": model, "personality": "concise\x00"}},
		{"nul strengths", map[string]any{"model": model, "strengths": "quick\x00"}},
		{"nul weaknesses", map[string]any{"model": model, "weaknesses": "shallow\x00"}},
		{"nul quota note", map[string]any{"model": model, "quota_note": "private\x00"}},
		{"long speed note", map[string]any{"model": model, "speed_note": long(201)}},
		{"long personality", map[string]any{"model": model, "personality": long(1001)}},
		{"long strengths", map[string]any{"model": model, "strengths": long(1001)}},
		{"long weaknesses", map[string]any{"model": model, "weaknesses": long(1001)}},
		{"long quota note", map[string]any{"model": model, "quota_note": long(501)}},
		{"priority low", map[string]any{"model": model, "priority": -101}},
		{"priority high", map[string]any{"model": model, "priority": 101}},
		{"steer low", map[string]any{"model": model, "steer_after_tool_calls": 0}},
		{"steer high", map[string]any{"model": model, "steer_after_tool_calls": 1001}},
		{"escalate low", map[string]any{"model": model, "escalate_after_tool_calls": 0}},
		{"escalate high", map[string]any{"model": model, "escalate_after_tool_calls": 2001}},
		{"escalate equals steer", map[string]any{"model": model, "steer_after_tool_calls": 25, "escalate_after_tool_calls": 25}},
		{"escalate below steer", map[string]any{"model": model, "steer_after_tool_calls": 60, "escalate_after_tool_calls": 20}},
		{"bad runtime id", map[string]any{"model": model, "runtime_id": "not-a-uuid"}},
		{"empty runtime id", map[string]any{"model": model, "runtime_id": ""}},
		{"blank runtime id", map[string]any{"model": model, "runtime_id": "   "}},
		{"null runtime id", map[string]any{"model": model, "runtime_id": nil}},
	}
	for _, tc := range invalid {
		t.Run(tc.name, func(t *testing.T) {
			testutil.Call(t, testHandler.UpsertWorkspaceModelProfile, newRequest(http.MethodPut, "/api/model-profiles", tc.body)).Want(http.StatusBadRequest)
		})
	}
	malformed := testutil.WithHeaders(
		testutil.JSONRequest(http.MethodPut, "/api/model-profiles", "{not-json"),
		"X-User-ID", testUserID, "X-Workspace-ID", testWorkspaceID,
	)
	testutil.Call(t, testHandler.UpsertWorkspaceModelProfile, malformed).Want(http.StatusBadRequest)
	for _, rawQuery := range []string{
		"model=example%00coder",
		"model=example%FFcoder",
		"model=" + model + "&runtime_id=%ZZ",
	} {
		req := newRequest(http.MethodGet, "/api/model-profiles", nil)
		req.URL.RawQuery = rawQuery
		testutil.Call(t, testHandler.ListWorkspaceModelProfiles, req).Want(http.StatusBadRequest)
	}
	var count int
	dbfx.QueryRow(t, `SELECT count(*) FROM workspace_model_profile WHERE workspace_id = $1 AND model = $2`, testWorkspaceID, model).Scan(&count)
	if count != 0 {
		t.Fatalf("rejected upserts wrote %d rows", count)
	}

	var boundary ModelProfileResponse
	testutil.Call(t, testHandler.UpsertWorkspaceModelProfile, newRequest(http.MethodPut, "/api/model-profiles", map[string]any{
		"model":                     model,
		"priority":                  -100,
		"steer_after_tool_calls":    1,
		"escalate_after_tool_calls": 2,
		"best_roles":                []string{"audit", "coding", "audit", "management", "lead", "review", "research"},
	})).Want(http.StatusOK).JSON(&boundary)
	if boundary.Priority != -100 || boundary.SteerAfterToolCalls == nil || *boundary.SteerAfterToolCalls != 1 ||
		boundary.EscalateAfterToolCalls == nil || *boundary.EscalateAfterToolCalls != 2 {
		t.Fatalf("boundary values were not stored: %+v", boundary)
	}
	if got := strings.Join(boundary.BestRoles, ","); got != "audit,coding,management,lead,review,research" {
		t.Fatalf("best_roles = %q, want deduplicated order", got)
	}
	var onlySteer ModelProfileResponse
	testutil.Call(t, testHandler.UpsertWorkspaceModelProfile, newRequest(http.MethodPut, "/api/model-profiles", map[string]any{
		"model": model, "priority": 100, "steer_after_tool_calls": 1000,
	})).Want(http.StatusOK).JSON(&onlySteer)
	if onlySteer.SteerAfterToolCalls == nil || *onlySteer.SteerAfterToolCalls != 1000 || onlySteer.EscalateAfterToolCalls != nil {
		t.Fatalf("steer-only boundary was not stored: %+v", onlySteer)
	}
	var onlyEscalate ModelProfileResponse
	testutil.Call(t, testHandler.UpsertWorkspaceModelProfile, newRequest(http.MethodPut, "/api/model-profiles", map[string]any{
		"model": model, "escalate_after_tool_calls": 2000,
	})).Want(http.StatusOK).JSON(&onlyEscalate)
	if onlyEscalate.EscalateAfterToolCalls == nil || *onlyEscalate.EscalateAfterToolCalls != 2000 || onlyEscalate.SteerAfterToolCalls != nil {
		t.Fatalf("escalate-only boundary was not stored: %+v", onlyEscalate)
	}
}

func TestWorkspaceModelProfileRuntimeOwnershipAndDelete(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	const model = "example-fast-coder"
	cleanupModelProfileTestModels(t, model)
	runtimeID := dbfx.Runtime(t, "Model profile delete runtime")
	foreignWorkspace := dbfx.Workspace(t, "Model profile foreign workspace", "model-profile-foreign-"+uuid.NewString()[:8])
	foreignRuntime := dbfx.Runtime(t, "Model profile foreign runtime", testutil.Cols{"workspace_id": foreignWorkspace})

	for _, tc := range []struct{ name, runtimeID string }{
		{"foreign runtime", foreignRuntime},
		{"missing runtime", uuid.NewString()},
	} {
		t.Run(tc.name, func(t *testing.T) {
			testutil.Call(t, testHandler.UpsertWorkspaceModelProfile, newRequest(http.MethodPut, "/api/model-profiles", map[string]any{
				"model": model, "runtime_id": tc.runtimeID,
			})).Want(http.StatusNotFound)
		})
	}
	if got := listModelProfiles(t, testUserID, "?runtime_id="+foreignRuntime); len(got) != 0 {
		t.Fatalf("cross-workspace runtime filter leaked %+v", got)
	}

	var generic, override ModelProfileResponse
	testutil.Call(t, testHandler.UpsertWorkspaceModelProfile, newRequest(http.MethodPut, "/api/model-profiles", map[string]any{
		"model": model, "personality": "Generic profile", "quota_note": "generic quota",
	})).Want(http.StatusOK).JSON(&generic)
	testutil.Call(t, testHandler.UpsertWorkspaceModelProfile, newRequest(http.MethodPut, "/api/model-profiles", map[string]any{
		"model": model, "runtime_id": runtimeID, "personality": "Runtime profile", "quota_note": "runtime quota",
	})).Want(http.StatusOK).JSON(&override)

	invalidPuts := []struct {
		name    string
		body    any
		rawBody string
		wantErr string
	}{
		{"empty runtime_id", map[string]any{"model": model, "runtime_id": "", "personality": "overwrite"}, "", "invalid runtime_id"},
		{"blank runtime_id", map[string]any{"model": model, "runtime_id": "   ", "personality": "overwrite"}, "", "invalid runtime_id"},
		{"null runtime_id", map[string]any{"model": model, "runtime_id": nil, "personality": "overwrite"}, "", "invalid runtime_id"},
		{"unknown runtime field", map[string]any{"model": model, "runtimeId": runtimeID, "personality": "typo overwrite", "quota_note": "typo quota"}, "", "invalid request body"},
		{"unknown extra field", map[string]any{"model": model, "runtime_id": runtimeID, "personality": "overwrite", "scope": "runtime"}, "", "invalid request body"},
		{"duplicate model key", nil, `{"model":"` + model + `","model":"` + model + `","personality":"duplicate overwrite"}`, "invalid request body"},
		{"duplicate runtime_id key", nil, `{"model":"` + model + `","runtime_id":"` + runtimeID + `","runtime_id":"` + runtimeID + `","personality":"duplicate overwrite"}`, "invalid request body"},
		{"trailing put body value", nil, `{"model":"` + model + `"} {"model":"` + model + `"}`, "invalid request body"},
		{"trailing put body garbage", nil, `{"model":"` + model + `"} trailing`, "invalid request body"},
	}
	for _, tc := range invalidPuts {
		t.Run("reject put "+tc.name, func(t *testing.T) {
			var req *http.Request
			if tc.rawBody != "" {
				req = newRawModelProfileRequest(http.MethodPut, "/api/model-profiles", tc.rawBody)
			} else {
				req = newRequest(http.MethodPut, "/api/model-profiles", tc.body)
			}
			resp := testutil.Call(t, testHandler.UpsertWorkspaceModelProfile, req).Want(http.StatusBadRequest)
			if !strings.Contains(resp.Text(), tc.wantErr) {
				t.Fatalf("rejected PUT %q error = %s, want %q", tc.name, resp.Text(), tc.wantErr)
			}
		})
	}
	afterInvalidPuts := listModelProfiles(t, testUserID, "?model="+model)
	byID := make(map[string]ModelProfileResponse, len(afterInvalidPuts))
	for _, profile := range afterInvalidPuts {
		byID[profile.ID] = profile
	}
	if len(afterInvalidPuts) != 2 ||
		byID[generic.ID].Personality != "Generic profile" || byID[generic.ID].QuotaNote != "generic quota" ||
		byID[override.ID].Personality != "Runtime profile" || byID[override.ID].QuotaNote != "runtime quota" {
		t.Fatalf("rejected PUTs changed profiles: %+v", afterInvalidPuts)
	}

	invalidDeletes := []struct {
		name     string
		rawQuery string
		body     any
	}{
		{"malformed query escape", "model=" + model + "&runtime_id=%ZZ", nil},
		{"empty runtime query scope", "model=" + model + "&runtime_id=", nil},
		{"invalid runtime query scope", "model=" + model + "&runtime_id=bad", nil},
		{"runtime query without model", "runtime_id=" + runtimeID, nil},
		{"runtime query without model with body model", "runtime_id=" + runtimeID, map[string]any{"model": model}},
		{"unknown query field", "model=" + model + "&runtimeId=" + runtimeID, nil},
		{"unknown query field with workspace selector", "workspace_id=" + testWorkspaceID + "&model=" + model + "&runtimeId=" + runtimeID, nil},
		{"duplicate model query", "model=" + model + "&model=" + model, nil},
		{"empty runtime body scope", "", map[string]any{"model": model, "runtime_id": ""}},
		{"null runtime body scope", "", map[string]any{"model": model, "runtime_id": nil}},
		{"conflicting model scopes", "model=" + model, map[string]any{"model": "example-other-coder"}},
		{"conflicting runtime scopes", "model=" + model + "&runtime_id=" + runtimeID, map[string]any{"model": model, "runtime_id": uuid.NewString()}},
		{"runtime body against generic query", "model=" + model, map[string]any{"model": model, "runtime_id": runtimeID}},
		{"generic body against runtime query", "model=" + model + "&runtime_id=" + runtimeID, map[string]any{"model": model}},
		{"unknown delete body field", "", map[string]any{"model": model, "runtimeId": runtimeID}},
		{"unknown extra delete body field", "", map[string]any{"model": model, "runtime_id": runtimeID, "scope": "runtime"}},
		{"invalid utf8 delete model", "model=example%FFcoder", nil},
	}
	for _, tc := range invalidDeletes {
		t.Run("reject "+tc.name, func(t *testing.T) {
			req := newRequest(http.MethodDelete, "/api/model-profiles", tc.body)
			req.URL.RawQuery = tc.rawQuery
			testutil.Call(t, testHandler.DeleteWorkspaceModelProfile, req).Want(http.StatusBadRequest)
			remaining := listModelProfiles(t, testUserID, "?model="+model)
			found := map[string]bool{}
			for _, profile := range remaining {
				found[profile.ID] = true
			}
			if len(remaining) != 2 || !found[generic.ID] || !found[override.ID] {
				t.Fatalf("rejected delete %q changed profiles: %+v", tc.name, remaining)
			}
		})
	}

	rawInvalidDeletes := []struct {
		name     string
		rawQuery string
		rawBody  string
	}{
		{"duplicate model body field", "", `{"model":"` + model + `","model":"` + model + `"}`},
		{"duplicate runtime body field", "", `{"model":"` + model + `","runtime_id":"` + runtimeID + `","runtime_id":"` + runtimeID + `"}`},
		{"trailing delete body value", "", `{"model":"` + model + `"} {"model":"` + model + `"}`},
		{"trailing delete body garbage", "", `{"model":"` + model + `"} trailing`},
	}
	for _, tc := range rawInvalidDeletes {
		t.Run("reject "+tc.name, func(t *testing.T) {
			req := newRawModelProfileRequest(http.MethodDelete, "/api/model-profiles", tc.rawBody)
			req.URL.RawQuery = tc.rawQuery
			resp := testutil.Call(t, testHandler.DeleteWorkspaceModelProfile, req).Want(http.StatusBadRequest)
			if !strings.Contains(resp.Text(), "invalid request body") {
				t.Fatalf("rejected delete %q error = %s, want invalid request body", tc.name, resp.Text())
			}
			remaining := listModelProfiles(t, testUserID, "?model="+model)
			found := map[string]bool{}
			for _, profile := range remaining {
				found[profile.ID] = true
			}
			if len(remaining) != 2 || !found[generic.ID] || !found[override.ID] {
				t.Fatalf("rejected delete %q changed profiles: %+v", tc.name, remaining)
			}
		})
	}

	testutil.Call(t, testHandler.DeleteWorkspaceModelProfile, newRequest(http.MethodDelete, "/api/model-profiles?model="+model+"&runtime_id="+runtimeID, nil)).Want(http.StatusOK)
	if got := listModelProfiles(t, testUserID, "?runtime_id="+runtimeID); len(got) != 0 {
		t.Fatalf("runtime profile survived delete: %+v", got)
	}
	remaining := listModelProfiles(t, testUserID, "?model="+model)
	if len(remaining) != 1 || remaining[0].ID != generic.ID {
		t.Fatalf("runtime delete touched the workspace-wide profile: %+v", remaining)
	}
	testutil.Call(t, testHandler.DeleteWorkspaceModelProfile, newRequest(http.MethodDelete, "/api/model-profiles?model="+model+"&runtime_id="+runtimeID, nil)).Want(http.StatusNotFound)

	testutil.Call(t, testHandler.DeleteWorkspaceModelProfile, newRequest(http.MethodDelete, "/api/model-profiles", map[string]any{"model": model})).Want(http.StatusOK)
	empty := testutil.Call(t, testHandler.ListWorkspaceModelProfiles, newRequest(http.MethodGet, "/api/model-profiles?model="+model, nil)).Want(http.StatusOK)
	if strings.TrimSpace(empty.Text()) != "[]" {
		t.Fatalf("empty list = %s, want []", empty.Text())
	}
	testutil.Call(t, testHandler.DeleteWorkspaceModelProfile, newRequest(http.MethodDelete, "/api/model-profiles", map[string]any{"model": model})).Want(http.StatusNotFound)

	testutil.Call(t, testHandler.DeleteWorkspaceModelProfile, newRequest(http.MethodDelete, "/api/model-profiles?model="+model+"&runtime_id=bad", nil)).Want(http.StatusBadRequest)
	testutil.Call(t, testHandler.DeleteWorkspaceModelProfile, newRequest(http.MethodDelete, "/api/model-profiles", nil)).Want(http.StatusBadRequest)
	testutil.Call(t, testHandler.DeleteWorkspaceModelProfile, newRequest(http.MethodDelete, "/api/model-profiles", map[string]any{"model": " padded "})).Want(http.StatusBadRequest)
}

func TestWorkspaceModelProfileDeleteWithWorkspaceQuerySelectors(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	const model = "example-workspace-query-coder"
	cleanupModelProfileTestModels(t, model)
	runtimeID := dbfx.Runtime(t, "Model profile query selector runtime")

	var generic, override ModelProfileResponse
	testutil.Call(t, testHandler.UpsertWorkspaceModelProfile, newRequest(http.MethodPut, "/api/model-profiles", map[string]any{
		"model": model, "personality": "Generic via query selector",
	})).Want(http.StatusOK).JSON(&generic)
	testutil.Call(t, testHandler.UpsertWorkspaceModelProfile, newRequest(http.MethodPut, "/api/model-profiles", map[string]any{
		"model": model, "runtime_id": runtimeID, "personality": "Runtime via query selector",
	})).Want(http.StatusOK).JSON(&override)

	slugDelete := testutil.WithHeaders(
		testutil.JSONRequest(http.MethodDelete, "/api/model-profiles?workspace_slug="+handlerTestWorkspaceSlug+"&model="+model+"&runtime_id="+runtimeID, nil),
		"X-User-ID", testUserID,
	)
	testutil.Call(t, testHandler.DeleteWorkspaceModelProfile, slugDelete).Want(http.StatusOK)
	remaining := listModelProfiles(t, testUserID, "?model="+model)
	if len(remaining) != 1 || remaining[0].ID != generic.ID {
		t.Fatalf("workspace_slug delete removed the wrong profile: %+v", remaining)
	}

	idDelete := testutil.WithHeaders(
		testutil.JSONRequest(http.MethodDelete, "/api/model-profiles?workspace_id="+testWorkspaceID+"&model="+model, nil),
		"X-User-ID", testUserID,
	)
	testutil.Call(t, testHandler.DeleteWorkspaceModelProfile, idDelete).Want(http.StatusOK)
	empty := testutil.Call(t, testHandler.ListWorkspaceModelProfiles, newRequest(http.MethodGet, "/api/model-profiles?model="+model, nil)).Want(http.StatusOK)
	if strings.TrimSpace(empty.Text()) != "[]" {
		t.Fatalf("workspace_id delete left profiles: %s", empty.Text())
	}
}

func TestWorkspaceModelProfileInvalidUTF8JSONModelRejected(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	const model = "example-fast-coder"
	const replacementModel = "example\uFFFDcoder"
	cleanupModelProfileTestModels(t, model, replacementModel)
	runtimeID := dbfx.Runtime(t, "Model profile invalid UTF-8 runtime")

	var generic, override, replacement ModelProfileResponse
	testutil.Call(t, testHandler.UpsertWorkspaceModelProfile, newRequest(http.MethodPut, "/api/model-profiles", map[string]any{
		"model": model, "personality": "Generic profile", "quota_note": "generic quota",
	})).Want(http.StatusOK).JSON(&generic)
	testutil.Call(t, testHandler.UpsertWorkspaceModelProfile, newRequest(http.MethodPut, "/api/model-profiles", map[string]any{
		"model": model, "runtime_id": runtimeID, "personality": "Runtime profile", "quota_note": "runtime quota",
	})).Want(http.StatusOK).JSON(&override)
	testutil.Call(t, testHandler.UpsertWorkspaceModelProfile, newRequest(http.MethodPut, "/api/model-profiles", map[string]any{
		"model": replacementModel, "personality": "Replacement profile", "quota_note": "replacement quota",
	})).Want(http.StatusOK).JSON(&replacement)

	assertUnchanged := func(label string) {
		t.Helper()
		scopedAfter := listModelProfiles(t, testUserID, "?model="+model)
		byID := make(map[string]ModelProfileResponse, len(scopedAfter))
		for _, profile := range scopedAfter {
			byID[profile.ID] = profile
		}
		if len(scopedAfter) != 2 ||
			byID[generic.ID].Personality != "Generic profile" || byID[generic.ID].QuotaNote != "generic quota" ||
			byID[override.ID].Personality != "Runtime profile" || byID[override.ID].QuotaNote != "runtime quota" {
			t.Fatalf("%s changed scoped profiles: %+v", label, scopedAfter)
		}
		replacementAfter := listModelProfiles(t, testUserID, "?model="+url.QueryEscape(replacementModel))
		if len(replacementAfter) != 1 || replacementAfter[0].ID != replacement.ID ||
			replacementAfter[0].Personality != "Replacement profile" || replacementAfter[0].QuotaNote != "replacement quota" {
			t.Fatalf("%s changed replacement-ID profile: %+v", label, replacementAfter)
		}
	}

	invalidModel := "example\xffcoder"
	putReq := newRawModelProfileRequest(http.MethodPut, "/api/model-profiles",
		`{"model":"`+invalidModel+`","personality":"invalid put overwrite","quota_note":"invalid put quota"}`)
	putResp := testutil.Call(t, testHandler.UpsertWorkspaceModelProfile, putReq).Want(http.StatusBadRequest)
	if !strings.Contains(putResp.Text(), "invalid model ID") {
		t.Fatalf("invalid UTF-8 PUT error = %s, want invalid model ID", putResp.Text())
	}
	assertUnchanged("invalid UTF-8 PUT")

	deleteReq := newRawModelProfileRequest(http.MethodDelete, "/api/model-profiles",
		`{"model":"`+invalidModel+`"}`)
	deleteResp := testutil.Call(t, testHandler.DeleteWorkspaceModelProfile, deleteReq).Want(http.StatusBadRequest)
	if !strings.Contains(deleteResp.Text(), "invalid model ID") {
		t.Fatalf("invalid UTF-8 DELETE error = %s, want invalid model ID", deleteResp.Text())
	}
	assertUnchanged("invalid UTF-8 DELETE")
}

func TestWorkspaceModelProfileDeletedWithWorkspace(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	wsID := createDeleteLockTestWorkspace(t, "handler-tests-model-profile-cleanup-"+uuid.NewString()[:8])
	const model = "example-workspace-cleanup-coder"

	req := newRequest(http.MethodPut, "/api/model-profiles", map[string]any{
		"model": model, "personality": "Workspace-private profile", "quota_note": "private workspace quota note",
	})
	req.Header.Set("X-Workspace-ID", wsID)
	var created ModelProfileResponse
	testutil.Call(t, testHandler.UpsertWorkspaceModelProfile, req).Want(http.StatusOK).JSON(&created)
	if created.ID == "" {
		t.Fatal("workspace profile was not created")
	}
	if got := dbfx.Count(t, `SELECT count(*) FROM workspace_model_profile WHERE workspace_id = $1`, wsID); got != 1 {
		t.Fatalf("workspace has %d model profiles before deletion, want 1", got)
	}

	w := httptest.NewRecorder()
	delReq := withURLParam(newRequest(http.MethodDelete, "/api/workspaces/"+wsID, nil), "id", wsID)
	testHandler.DeleteWorkspace(w, delReq)
	if w.Code != http.StatusNoContent {
		t.Fatalf("DeleteWorkspace: expected 204, got %d: %s", w.Code, w.Body.String())
	}
	if got := dbfx.Count(t, `SELECT count(*) FROM workspace_model_profile WHERE workspace_id = $1`, wsID); got != 0 {
		t.Fatalf("workspace deletion left %d model profiles behind", got)
	}
}

func TestWorkspaceModelProfileDeletedWithRuntimeTeardown(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	const model = "example-runtime-teardown-coder"
	cleanupModelProfileTestModels(t, model)
	runtimeID := dbfx.Runtime(t, "Model profile teardown runtime")
	otherRuntimeID := dbfx.Runtime(t, "Model profile teardown other runtime")

	var generic, runtimeProfile, otherProfile ModelProfileResponse
	testutil.Call(t, testHandler.UpsertWorkspaceModelProfile, newRequest(http.MethodPut, "/api/model-profiles", map[string]any{
		"model": model, "personality": "Workspace-wide",
	})).Want(http.StatusOK).JSON(&generic)
	testutil.Call(t, testHandler.UpsertWorkspaceModelProfile, newRequest(http.MethodPut, "/api/model-profiles", map[string]any{
		"model": model, "runtime_id": runtimeID, "quota_note": "runtime-private quota",
	})).Want(http.StatusOK).JSON(&runtimeProfile)
	testutil.Call(t, testHandler.UpsertWorkspaceModelProfile, newRequest(http.MethodPut, "/api/model-profiles", map[string]any{
		"model": model, "runtime_id": otherRuntimeID,
	})).Want(http.StatusOK).JSON(&otherProfile)

	tx, err := testPool.Begin(t.Context())
	if err != nil {
		t.Fatalf("begin teardown transaction: %v", err)
	}
	defer tx.Rollback(t.Context())
	qtx := testHandler.Queries.WithTx(tx)
	if _, err := service.TeardownRuntime(t.Context(), qtx, parseUUID(runtimeID), service.RuntimeTeardownOptions{CancelNonTerminalTasks: true}); err != nil {
		t.Fatalf("TeardownRuntime: %v", err)
	}
	var profilesAfterTeardown int
	if err := tx.QueryRow(t.Context(), `SELECT count(*) FROM workspace_model_profile WHERE runtime_id = $1`, parseUUID(runtimeID)).Scan(&profilesAfterTeardown); err != nil {
		t.Fatalf("count profiles after TeardownRuntime: %v", err)
	}
	if profilesAfterTeardown != 0 {
		t.Fatalf("TeardownRuntime left %d runtime-scoped model profiles", profilesAfterTeardown)
	}
	if err := qtx.DeleteAgentRuntime(t.Context(), parseUUID(runtimeID)); err != nil {
		t.Fatalf("DeleteAgentRuntime: %v", err)
	}
	if err := tx.Commit(t.Context()); err != nil {
		t.Fatalf("commit teardown transaction: %v", err)
	}

	if got := dbfx.Count(t, `SELECT count(*) FROM workspace_model_profile WHERE workspace_id = $1 AND runtime_id = $2`, testWorkspaceID, runtimeID); got != 0 {
		t.Fatalf("runtime teardown left %d runtime-scoped model profiles", got)
	}
	if got := dbfx.Count(t, `SELECT count(*) FROM agent_runtime WHERE id = $1`, runtimeID); got != 0 {
		t.Fatalf("runtime teardown left %d runtime rows", got)
	}
	remaining := listModelProfiles(t, testUserID, "?model="+model)
	found := map[string]bool{}
	for _, profile := range remaining {
		found[profile.ID] = true
	}
	if len(remaining) != 2 || !found[generic.ID] || !found[otherProfile.ID] || found[runtimeProfile.ID] {
		t.Fatalf("profiles after runtime teardown = %+v, want workspace-wide and other-runtime profiles", remaining)
	}
	if got := listModelProfiles(t, testUserID, "?runtime_id="+runtimeID); len(got) != 0 {
		t.Fatalf("deleted runtime filter returned profiles: %+v", got)
	}
}

func TestWorkspaceModelProfileDeletedWithSharedRuntimeDelete(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	const model = "example-shared-runtime-delete-coder"
	cleanupModelProfileTestModels(t, model)
	oldRuntimeID := dbfx.Runtime(t, "Model profile shared delete old runtime")
	newRuntimeID := dbfx.Runtime(t, "Model profile shared delete new runtime")

	var generic, oldProfile, newProfile ModelProfileResponse
	testutil.Call(t, testHandler.UpsertWorkspaceModelProfile, newRequest(http.MethodPut, "/api/model-profiles", map[string]any{
		"model": model, "personality": "Workspace-wide",
	})).Want(http.StatusOK).JSON(&generic)
	testutil.Call(t, testHandler.UpsertWorkspaceModelProfile, newRequest(http.MethodPut, "/api/model-profiles", map[string]any{
		"model": model, "runtime_id": oldRuntimeID, "quota_note": "old runtime private quota",
	})).Want(http.StatusOK).JSON(&oldProfile)
	testutil.Call(t, testHandler.UpsertWorkspaceModelProfile, newRequest(http.MethodPut, "/api/model-profiles", map[string]any{
		"model": model, "runtime_id": newRuntimeID, "personality": "New runtime profile",
	})).Want(http.StatusOK).JSON(&newProfile)

	// Daemon legacy merge deletes the old runtime through DeleteAgentRuntime
	// without TeardownRuntime, so the shared delete statement owns cleanup.
	if err := testHandler.Queries.DeleteAgentRuntime(context.Background(), parseUUID(oldRuntimeID)); err != nil {
		t.Fatalf("DeleteAgentRuntime: %v", err)
	}

	if got := dbfx.Count(t, `SELECT count(*) FROM agent_runtime WHERE id = $1`, oldRuntimeID); got != 0 {
		t.Fatalf("DeleteAgentRuntime left %d old runtime rows", got)
	}
	if got := dbfx.Count(t, `SELECT count(*) FROM workspace_model_profile WHERE workspace_id = $1 AND runtime_id = $2`, testWorkspaceID, oldRuntimeID); got != 0 {
		t.Fatalf("DeleteAgentRuntime left %d old runtime model profiles", got)
	}
	remaining := listModelProfiles(t, testUserID, "?model="+model)
	found := map[string]bool{}
	for _, profile := range remaining {
		found[profile.ID] = true
	}
	if len(remaining) != 2 || !found[generic.ID] || !found[newProfile.ID] || found[oldProfile.ID] {
		t.Fatalf("profiles after shared runtime delete = %+v, want workspace-wide and new-runtime profiles", remaining)
	}
	if got := listModelProfiles(t, testUserID, "?runtime_id="+oldRuntimeID); len(got) != 0 {
		t.Fatalf("deleted old runtime filter returned profiles: %+v", got)
	}
	if got := listModelProfiles(t, testUserID, "?runtime_id="+newRuntimeID); len(got) != 1 || got[0].ID != newProfile.ID {
		t.Fatalf("new runtime filter returned %+v, want the preserved new-runtime profile", got)
	}
}

func TestWorkspaceModelProfileUpsertBlocksOnWorkspaceDeleteLock(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	ctx := context.Background()
	wsID := createDeleteLockTestWorkspace(t, "handler-tests-model-profile-ws-lock-"+uuid.NewString()[:8])
	dbfx.Cleanup(t, `DELETE FROM workspace_model_profile WHERE workspace_id = $1`, wsID)
	const model = "example-workspace-lock-coder"

	holder, err := testPool.Begin(ctx)
	if err != nil {
		t.Fatalf("begin workspace lock holder: %v", err)
	}
	defer holder.Rollback(ctx)
	if _, err := holder.Exec(ctx, `SELECT id FROM workspace WHERE id = $1 FOR UPDATE`, wsID); err != nil {
		t.Fatalf("lock workspace row: %v", err)
	}
	var holderPID int
	if err := holder.QueryRow(ctx, `SELECT pg_backend_pid()`).Scan(&holderPID); err != nil {
		t.Fatalf("read workspace lock holder pid: %v", err)
	}

	req := newRequest(http.MethodPut, "/api/model-profiles", map[string]any{
		"model": model, "personality": "Late workspace write", "quota_note": "private workspace note",
	})
	req.Header.Set("X-Workspace-ID", wsID)
	w := httptest.NewRecorder()
	done := make(chan struct{})
	go func() {
		defer close(done)
		testHandler.UpsertWorkspaceModelProfile(w, req)
	}()
	if !waitForBlockedBackendOnPID(t, done, holderPID) {
		_ = holder.Rollback(ctx)
		<-done
		t.Fatalf("UpsertWorkspaceModelProfile returned %d while the workspace delete lock was held: it did not lock the workspace row", w.Code)
	}
	if _, err := holder.Exec(ctx, `DELETE FROM workspace WHERE id = $1`, wsID); err != nil {
		t.Fatalf("delete workspace under lock: %v", err)
	}
	if err := holder.Commit(ctx); err != nil {
		t.Fatalf("commit workspace delete: %v", err)
	}
	<-done
	if w.Code != http.StatusNotFound {
		t.Fatalf("UpsertWorkspaceModelProfile after workspace deletion: expected 404, got %d: %s", w.Code, w.Body.String())
	}
	if got := dbfx.Count(t, `SELECT count(*) FROM workspace_model_profile WHERE workspace_id = $1`, wsID); got != 0 {
		t.Fatalf("upsert left %d model profiles after workspace deletion", got)
	}
}

func TestWorkspaceModelProfileUpsertBlocksOnRuntimeTeardownLock(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	ctx := context.Background()
	const model = "example-runtime-lock-coder"
	cleanupModelProfileTestModels(t, model)
	runtimeID := dbfx.Runtime(t, "Model profile upsert lock runtime")

	holder, err := testPool.Begin(ctx)
	if err != nil {
		t.Fatalf("begin runtime lock holder: %v", err)
	}
	defer holder.Rollback(ctx)
	if _, err := holder.Exec(ctx, `SELECT id FROM agent_runtime WHERE id = $1 FOR UPDATE`, runtimeID); err != nil {
		t.Fatalf("lock runtime row: %v", err)
	}
	var holderPID int
	if err := holder.QueryRow(ctx, `SELECT pg_backend_pid()`).Scan(&holderPID); err != nil {
		t.Fatalf("read runtime lock holder pid: %v", err)
	}

	req := newRequest(http.MethodPut, "/api/model-profiles", map[string]any{
		"model": model, "runtime_id": runtimeID, "personality": "Late runtime write", "quota_note": "private runtime note",
	})
	w := httptest.NewRecorder()
	done := make(chan struct{})
	go func() {
		defer close(done)
		testHandler.UpsertWorkspaceModelProfile(w, req)
	}()
	if !waitForBlockedBackendOnPID(t, done, holderPID) {
		_ = holder.Rollback(ctx)
		<-done
		t.Fatalf("UpsertWorkspaceModelProfile returned %d while the runtime teardown lock was held: it did not lock the runtime row", w.Code)
	}
	if _, err := holder.Exec(ctx, `DELETE FROM agent_runtime WHERE id = $1`, runtimeID); err != nil {
		t.Fatalf("delete runtime under lock: %v", err)
	}
	if err := holder.Commit(ctx); err != nil {
		t.Fatalf("commit runtime delete: %v", err)
	}
	<-done
	if w.Code != http.StatusNotFound {
		t.Fatalf("UpsertWorkspaceModelProfile after runtime deletion: expected 404, got %d: %s", w.Code, w.Body.String())
	}
	if got := dbfx.Count(t, `SELECT count(*) FROM workspace_model_profile WHERE workspace_id = $1 AND model = $2 AND runtime_id = $3`, testWorkspaceID, model, runtimeID); got != 0 {
		t.Fatalf("upsert left %d runtime model profiles after runtime deletion", got)
	}
}
