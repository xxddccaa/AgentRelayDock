package handler

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

func cleanupLocalAuthUser(t *testing.T, username string) {
	t.Helper()
	t.Cleanup(func() {
		_, _ = testPool.Exec(context.Background(), `DELETE FROM "user" WHERE LOWER(username) = LOWER($1)`, username)
	})
}

func withChiParam(req *http.Request, key, value string) *http.Request {
	rctx := chi.NewRouteContext()
	rctx.URLParams.Add(key, value)
	return req.WithContext(context.WithValue(req.Context(), chi.RouteCtxKey, rctx))
}

func withAuthUserID(req *http.Request, userID string) *http.Request {
	req.Header.Set("X-User-ID", userID)
	return req
}

func TestLocalAuthValidation(t *testing.T) {
	h := newTestHandler(Config{AllowSignup: true})

	w := postAuthJSON(h.Register, "/auth/register", map[string]string{
		"username": "ab",
		"password": "password123",
	})
	if w.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for short username, got %d: %s", w.Code, w.Body.String())
	}

	for _, invalid := range []string{"bad@", "@bad", "a@@b", "bad name!"} {
		w = postAuthJSON(h.Register, "/auth/register", map[string]string{
			"username": invalid,
			"password": "password123",
		})
		if w.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 for invalid username %q, got %d: %s", invalid, w.Code, w.Body.String())
		}
	}

	w = postAuthJSON(h.Register, "/auth/register", map[string]string{
		"username": "validuser",
		"password": "123",
	})
	if w.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for short password, got %d: %s", w.Code, w.Body.String())
	}
}

func TestLocalAuthRegisterApprovalAndLoginFlow(t *testing.T) {
	if testPool == nil {
		t.Skip("testPool not initialized")
	}

	suffix := fmt.Sprintf("%d", time.Now().UnixNano())
	adminUsername := "admin_" + suffix
	friendUsername := "friend_" + suffix
	rejectedUsername := "reject_" + suffix
	cleanupLocalAuthUser(t, adminUsername)
	cleanupLocalAuthUser(t, friendUsername)
	cleanupLocalAuthUser(t, rejectedUsername)

	// Seed an admin user and a non-admin user so CountLiveUsers > 0.
	adminRow, err := testHandler.Queries.CreateLocalUser(context.Background(), db.CreateLocalUserParams{
		Name:           adminUsername,
		Email:          adminUsername + "@local.agentrelaydock.invalid",
		Username:       strToText(adminUsername),
		PasswordHash:   strToText("unused"),
		IsAdmin:        true,
		ApprovalStatus: "active",
	})
	if err != nil {
		t.Fatalf("CreateLocalUser admin: %v", err)
	}
	adminID := uuidToString(adminRow.ID)

	// 1. Signup disabled when users exist -> 403.
	disabledHandler := *testHandler
	disabledHandler.cfg.AllowSignup = false
	w := postAuthJSON(disabledHandler.Register, "/auth/register", map[string]string{
		"username": friendUsername,
		"password": "password123",
	})
	if w.Code != http.StatusForbidden {
		t.Fatalf("expected 403 when signup disabled, got %d: %s", w.Code, w.Body.String())
	}

	// 2. Signup enabled -> 202 pending, no token.
	enabledHandler := *testHandler
	enabledHandler.cfg.AllowSignup = true
	w = postAuthJSON(enabledHandler.Register, "/auth/register", map[string]string{
		"username": friendUsername,
		"password": "password123",
	})
	if w.Code != http.StatusAccepted {
		t.Fatalf("expected 202 for pending registration, got %d: %s", w.Code, w.Body.String())
	}
	var regResp RegisterResponse
	if err := json.Unmarshal(w.Body.Bytes(), &regResp); err != nil {
		t.Fatalf("unmarshal register response: %v", err)
	}
	if regResp.Status != "pending" || regResp.Token != "" {
		t.Fatalf("expected pending status and empty token, got %+v", regResp)
	}
	friendID := regResp.User.ID

	// 3. Duplicate username -> 409.
	w = postAuthJSON(enabledHandler.Register, "/auth/register", map[string]string{
		"username": friendUsername,
		"password": "password123",
	})
	if w.Code != http.StatusConflict {
		t.Fatalf("expected 409 for duplicate username, got %d: %s", w.Code, w.Body.String())
	}

	// 4. Login while pending -> 403 account_pending_approval.
	w = postAuthJSON(enabledHandler.PasswordLogin, "/auth/login", map[string]string{
		"username": friendUsername,
		"password": "password123",
	})
	if w.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for pending login, got %d: %s", w.Code, w.Body.String())
	}

	// 5. Admin lists pending users -> contains friendID.
	req := withAuthUserID(httptest.NewRequest(http.MethodGet, "/api/admin/pending-users", nil), adminID)
	rec := httptest.NewRecorder()
	enabledHandler.ListPendingUsers(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("ListPendingUsers expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	var pendingList []PendingUserResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &pendingList); err != nil {
		t.Fatalf("unmarshal pending list: %v", err)
	}
	foundFriend := false
	for _, item := range pendingList {
		if item.ID == friendID {
			foundFriend = true
			break
		}
	}
	if !foundFriend {
		t.Fatalf("expected pending list to include %s, got %+v", friendID, pendingList)
	}

	// 6. Admin approves friend -> 200, then login succeeds.
	approveReq := withChiParam(
		withAuthUserID(httptest.NewRequest(http.MethodPost, "/api/admin/users/"+friendID+"/approve", nil), adminID),
		"id", friendID,
	)
	approveRec := httptest.NewRecorder()
	enabledHandler.ApproveUser(approveRec, approveReq)
	if approveRec.Code != http.StatusOK {
		t.Fatalf("ApproveUser expected 200, got %d: %s", approveRec.Code, approveRec.Body.String())
	}

	// Non-admin cannot list pending users -> 403.
	nonAdminReq := withAuthUserID(httptest.NewRequest(http.MethodGet, "/api/admin/pending-users", nil), friendID)
	nonAdminRec := httptest.NewRecorder()
	enabledHandler.ListPendingUsers(nonAdminRec, nonAdminReq)
	if nonAdminRec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for non-admin, got %d: %s", nonAdminRec.Code, nonAdminRec.Body.String())
	}

	// Friend login now succeeds -> 200 with token.
	w = postAuthJSON(enabledHandler.PasswordLogin, "/auth/login", map[string]string{
		"username": friendUsername,
		"password": "password123",
	})
	if w.Code != http.StatusOK {
		t.Fatalf("expected 200 after approval, got %d: %s", w.Code, w.Body.String())
	}
	var loginResp LoginResponse
	if err := json.Unmarshal(w.Body.Bytes(), &loginResp); err != nil {
		t.Fatalf("unmarshal login response: %v", err)
	}
	if loginResp.Token == "" || loginResp.User.ID != friendID {
		t.Fatalf("expected token and user ID %s, got %+v", friendID, loginResp)
	}

	// Wrong password -> 401.
	w = postAuthJSON(enabledHandler.PasswordLogin, "/auth/login", map[string]string{
		"username": friendUsername,
		"password": "wrong-password",
	})
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 for wrong password, got %d: %s", w.Code, w.Body.String())
	}

	// 7. Reject flow -> 403 on login.
	w = postAuthJSON(enabledHandler.Register, "/auth/register", map[string]string{
		"username": rejectedUsername,
		"password": "password123",
	})
	if w.Code != http.StatusAccepted {
		t.Fatalf("expected 202 for rejected candidate, got %d: %s", w.Code, w.Body.String())
	}
	var rejRegResp RegisterResponse
	_ = json.Unmarshal(w.Body.Bytes(), &rejRegResp)

	rejReq := withChiParam(
		withAuthUserID(httptest.NewRequest(http.MethodPost, "/api/admin/users/"+rejRegResp.User.ID+"/reject", nil), adminID),
		"id", rejRegResp.User.ID,
	)
	rejRec := httptest.NewRecorder()
	enabledHandler.RejectUser(rejRec, rejReq)
	if rejRec.Code != http.StatusOK {
		t.Fatalf("RejectUser expected 200, got %d: %s", rejRec.Code, rejRec.Body.String())
	}

	w = postAuthJSON(enabledHandler.PasswordLogin, "/auth/login", map[string]string{
		"username": rejectedUsername,
		"password": "password123",
	})
	if w.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for rejected login, got %d: %s", w.Code, w.Body.String())
	}
}

func TestLocalAuthAtUsernameAndDevVerificationLogin(t *testing.T) {
	if testPool == nil {
		t.Skip("testPool not initialized")
	}

	suffix := fmt.Sprintf("%d", time.Now().UnixNano())
	adminUsername := "at_admin_" + suffix
	atUsername := "User_" + suffix + "@localhost"
	atEmail := "user_" + suffix + "@localhost"
	devEmail := "dev_" + suffix + "@localhost"
	cleanupLocalAuthUser(t, adminUsername)
	cleanupLocalAuthUser(t, atUsername)
	t.Cleanup(func() {
		_, _ = testPool.Exec(context.Background(), `DELETE FROM "user" WHERE LOWER(email) IN (LOWER($1), LOWER($2))`, atEmail, devEmail)
	})

	adminRow, err := testHandler.Queries.CreateLocalUser(context.Background(), db.CreateLocalUserParams{
		Name:           adminUsername,
		Email:          adminUsername + "@local.agentrelaydock.invalid",
		Username:       strToText(adminUsername),
		PasswordHash:   strToText("unused"),
		IsAdmin:        true,
		ApprovalStatus: "active",
	})
	if err != nil {
		t.Fatalf("CreateLocalUser admin: %v", err)
	}
	adminID := uuidToString(adminRow.ID)

	enabledHandler := *testHandler
	enabledHandler.cfg.AllowSignup = true

	// Registering with an address containing '@' stores it directly as email.
	w := postAuthJSON(enabledHandler.Register, "/auth/register", map[string]string{
		"username": atUsername,
		"password": "password123",
	})
	if w.Code != http.StatusAccepted {
		t.Fatalf("expected 202 for @ username registration, got %d: %s", w.Code, w.Body.String())
	}
	var regResp RegisterResponse
	if err := json.Unmarshal(w.Body.Bytes(), &regResp); err != nil {
		t.Fatalf("unmarshal register response: %v", err)
	}
	if regResp.User.Email != atEmail {
		t.Fatalf("expected email %q, got %q", atEmail, regResp.User.Email)
	}

	// Duplicate registration checks email as well and fails with 409.
	w = postAuthJSON(enabledHandler.Register, "/auth/register", map[string]string{
		"username": atEmail,
		"password": "password123",
	})
	if w.Code != http.StatusConflict {
		t.Fatalf("expected 409 for duplicate email-style username, got %d: %s", w.Code, w.Body.String())
	}

	approveReq := withChiParam(
		withAuthUserID(httptest.NewRequest(http.MethodPost, "/api/admin/users/"+regResp.User.ID+"/approve", nil), adminID),
		"id", regResp.User.ID,
	)
	approveRec := httptest.NewRecorder()
	enabledHandler.ApproveUser(approveRec, approveReq)
	if approveRec.Code != http.StatusOK {
		t.Fatalf("ApproveUser expected 200, got %d: %s", approveRec.Code, approveRec.Body.String())
	}

	w = postAuthJSON(enabledHandler.PasswordLogin, "/auth/login", map[string]string{
		"username": atUsername,
		"password": "password123",
	})
	if w.Code != http.StatusOK {
		t.Fatalf("expected 200 logging in with @ username, got %d: %s", w.Code, w.Body.String())
	}

	// Passwordless dev user (such as dev@localhost) can sign in with MULTICA_DEV_VERIFICATION_CODE outside production.
	_, err = testHandler.Queries.CreateLocalUser(context.Background(), db.CreateLocalUserParams{
		Name:           "dev",
		Email:          devEmail,
		IsAdmin:        false,
		ApprovalStatus: "active",
	})
	if err != nil {
		t.Fatalf("CreateLocalUser dev: %v", err)
	}
	t.Setenv("APP_ENV", "development")
	t.Setenv("MULTICA_DEV_VERIFICATION_CODE", "888888")

	w = postAuthJSON(enabledHandler.PasswordLogin, "/auth/login", map[string]string{
		"username": devEmail,
		"password": "wrong-code",
	})
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 for wrong dev code, got %d: %s", w.Code, w.Body.String())
	}

	w = postAuthJSON(enabledHandler.PasswordLogin, "/auth/login", map[string]string{
		"username": devEmail,
		"password": "888888",
	})
	if w.Code != http.StatusOK {
		t.Fatalf("expected 200 for dev user with dev code, got %d: %s", w.Code, w.Body.String())
	}

	t.Setenv("APP_ENV", "production")
	w = postAuthJSON(enabledHandler.PasswordLogin, "/auth/login", map[string]string{
		"username": devEmail,
		"password": "888888",
	})
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 for dev code in production, got %d: %s", w.Code, w.Body.String())
	}
}
