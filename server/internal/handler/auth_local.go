package handler

import (
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"regexp"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/auth"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

var (
	ErrAccountNotApproved = errors.New("account is not approved")
	usernamePattern       = regexp.MustCompile(`^[a-zA-Z0-9._-]{3,64}$`)
	emailUsernamePattern  = regexp.MustCompile(`^[a-zA-Z0-9._-]+@[a-zA-Z0-9-]+(\.[a-zA-Z0-9-]+)*$`)
)

func validLocalUsername(username string) bool {
	if len(username) < 3 || len(username) > 64 {
		return false
	}
	return usernamePattern.MatchString(username) || emailUsernamePattern.MatchString(username)
}

type PasswordLoginRequest struct {
	Username string `json:"username"`
	Password string `json:"password"`
}

type RegisterRequest struct {
	Username string `json:"username"`
	Password string `json:"password"`
}

type RegisterResponse struct {
	Status  string       `json:"status"`
	Token   string       `json:"token,omitempty"`
	User    UserResponse `json:"user"`
	Message string       `json:"message,omitempty"`
}

type PendingUserResponse struct {
	ID             string  `json:"id"`
	Name           string  `json:"name"`
	Username       *string `json:"username,omitempty"`
	ApprovalStatus string  `json:"approval_status"`
	CreatedAt      string  `json:"created_at"`
}

func (h *Handler) PasswordLogin(w http.ResponseWriter, r *http.Request) {
	var req PasswordLoginRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}

	username := strings.TrimSpace(req.Username)
	password := req.Password
	if username == "" || password == "" {
		writeError(w, http.StatusBadRequest, "username and password are required")
		return
	}

	user, err := h.Queries.GetUserByUsername(r.Context(), username)
	if errors.Is(err, pgx.ErrNoRows) && strings.Contains(username, "@") {
		user, err = h.Queries.GetUserByEmail(r.Context(), strings.ToLower(username))
	}
	if errors.Is(err, pgx.ErrNoRows) {
		writeError(w, http.StatusUnauthorized, "invalid username or password")
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load user")
		return
	}

	if !user.PasswordHash.Valid || user.PasswordHash.String == "" {
		// Dev accounts provisioned via /auth/verify-code have no password hash; allow the configured dev code in non-production.
		if !isDevVerificationCode(password) {
			writeError(w, http.StatusUnauthorized, "invalid username or password")
			return
		}
	} else {
		ok, err := auth.VerifyPassword(password, user.PasswordHash.String)
		if err != nil || !ok {
			writeError(w, http.StatusUnauthorized, "invalid username or password")
			return
		}
	}

	switch user.ApprovalStatus {
	case "pending":
		writeJSON(w, http.StatusForbidden, map[string]string{
			"error": "account is pending admin approval",
			"code":  "account_pending_approval",
		})
		return
	case "rejected":
		writeJSON(w, http.StatusForbidden, map[string]string{
			"error": "account registration was rejected",
			"code":  "account_rejected",
		})
		return
	}

	tokenString, err := h.issueJWT(user)
	if err != nil {
		if errors.Is(err, auth.ErrAccountDeleted) {
			writeError(w, http.StatusUnauthorized, "invalid username or password")
			return
		}
		if errors.Is(err, auth.ErrTemporarilyDisabledUser) {
			writeError(w, http.StatusForbidden, auth.TemporarilyDisabledUserError)
			return
		}
		writeError(w, http.StatusInternalServerError, "failed to generate token")
		return
	}

	_ = auth.SetAuthCookies(w, tokenString)
	writeJSON(w, http.StatusOK, LoginResponse{
		Token: tokenString,
		User:  h.userToResponse(user),
	})
}

func (h *Handler) Register(w http.ResponseWriter, r *http.Request) {
	var req RegisterRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}

	username := strings.TrimSpace(req.Username)
	password := req.Password
	if !validLocalUsername(username) {
		writeError(w, http.StatusBadRequest, "username must be 3-64 characters using letters, numbers, '.', '_', '-' or a valid address containing '@'")
		return
	}
	if len(password) < 6 || len(password) > 128 {
		writeError(w, http.StatusBadRequest, "password must be 6-128 characters")
		return
	}

	passwordHash, err := auth.HashPassword(password)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to hash password")
		return
	}

	var created db.User
	createInQueries := func(q *db.Queries) error {
		// Serialize first-admin check so concurrent initial registrations cannot mint multiple admins.
		if err := q.AcquireFirstAdminLock(r.Context()); err != nil {
			return err
		}
		adminCount, err := q.CountLiveAdmins(r.Context())
		if err != nil {
			return err
		}

		isAdmin := adminCount == 0
		approvalStatus := "pending"
		if isAdmin {
			approvalStatus = "active"
		} else if !h.isSignupEnabled() {
			return ErrSignupProhibited
		}

		email := strings.ToLower(username)
		if !strings.Contains(username, "@") {
			email += "@local.agentrelaydock.invalid"
		}

		if _, err := q.GetUserByUsername(r.Context(), username); err == nil {
			return errUsernameTaken
		} else if !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
		if _, err := q.GetUserByEmail(r.Context(), email); err == nil {
			return errUsernameTaken
		} else if !errors.Is(err, pgx.ErrNoRows) {
			return err
		}

		created, err = q.CreateLocalUser(r.Context(), db.CreateLocalUserParams{
			Name:           username,
			Email:          email,
			Username:       pgtype.Text{String: username, Valid: true},
			PasswordHash:   pgtype.Text{String: passwordHash, Valid: true},
			IsAdmin:        isAdmin,
			ApprovalStatus: approvalStatus,
		})
		return err
	}

	if h.TxStarter != nil {
		tx, err := h.TxStarter.Begin(r.Context())
		if err != nil {
			writeError(w, http.StatusInternalServerError, "failed to start registration transaction")
			return
		}
		defer tx.Rollback(r.Context())

		if err := createInQueries(h.Queries.WithTx(tx)); err != nil {
			h.writeRegisterError(w, err)
			return
		}
		if err := tx.Commit(r.Context()); err != nil {
			writeError(w, http.StatusInternalServerError, "failed to commit registration")
			return
		}
	} else {
		if err := createInQueries(h.Queries); err != nil {
			h.writeRegisterError(w, err)
			return
		}
	}

	userResp := h.userToResponse(created)
	if created.ApprovalStatus == "active" {
		tokenString, err := h.issueJWT(created)
		if err != nil {
			writeError(w, http.StatusInternalServerError, "failed to generate token")
			return
		}
		_ = auth.SetAuthCookies(w, tokenString)
		writeJSON(w, http.StatusCreated, RegisterResponse{
			Status: "active",
			Token:  tokenString,
			User:   userResp,
		})
		return
	}

	writeJSON(w, http.StatusAccepted, RegisterResponse{
		Status:  "pending",
		User:    userResp,
		Message: "registration submitted, waiting for admin approval",
	})
}

var errUsernameTaken = errors.New("username already exists")

func (h *Handler) isSignupEnabled() bool {
	return h.cfg.AllowSignup && os.Getenv("ALLOW_SIGNUP") != "false"
}

func (h *Handler) writeRegisterError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, ErrSignupProhibited):
		writeError(w, http.StatusForbidden, ErrSignupProhibited.Error())
	case errors.Is(err, errUsernameTaken):
		writeError(w, http.StatusConflict, errUsernameTaken.Error())
	default:
		writeError(w, http.StatusInternalServerError, "failed to register user")
	}
}

func (h *Handler) requireSystemAdmin(w http.ResponseWriter, r *http.Request) (db.User, bool) {
	userID, ok := requireUserID(w, r)
	if !ok {
		return db.User{}, false
	}
	user, err := h.Queries.GetUser(r.Context(), parseUUID(userID))
	if errors.Is(err, pgx.ErrNoRows) || user.DeletedAt.Valid {
		writeError(w, http.StatusUnauthorized, "user not found")
		return db.User{}, false
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load user")
		return db.User{}, false
	}
	if !user.IsAdmin {
		writeError(w, http.StatusForbidden, "admin access required")
		return db.User{}, false
	}
	return user, true
}

func (h *Handler) ListPendingUsers(w http.ResponseWriter, r *http.Request) {
	if _, ok := h.requireSystemAdmin(w, r); !ok {
		return
	}

	rows, err := h.Queries.ListPendingApprovalUsers(r.Context())
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to list pending users")
		return
	}

	res := make([]PendingUserResponse, 0, len(rows))
	for _, row := range rows {
		res = append(res, PendingUserResponse{
			ID:             uuidToString(row.ID),
			Name:           row.Name,
			Username:       textToPtr(row.Username),
			ApprovalStatus: row.ApprovalStatus,
			CreatedAt:      timestampToString(row.CreatedAt),
		})
	}
	writeJSON(w, http.StatusOK, res)
}

func (h *Handler) ApproveUser(w http.ResponseWriter, r *http.Request) {
	h.setUserApprovalStatus(w, r, "active")
}

func (h *Handler) RejectUser(w http.ResponseWriter, r *http.Request) {
	h.setUserApprovalStatus(w, r, "rejected")
}

func (h *Handler) setUserApprovalStatus(w http.ResponseWriter, r *http.Request, status string) {
	if _, ok := h.requireSystemAdmin(w, r); !ok {
		return
	}

	targetID, ok := parseUUIDOrBadRequest(w, chi.URLParam(r, "id"), "id")
	if !ok {
		return
	}

	updated, err := h.Queries.UpdateUserApprovalStatus(r.Context(), db.UpdateUserApprovalStatusParams{
		ID:             targetID,
		ApprovalStatus: status,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		writeError(w, http.StatusNotFound, "user not found")
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to update user approval status")
		return
	}

	writeJSON(w, http.StatusOK, h.userToResponse(updated))
}
