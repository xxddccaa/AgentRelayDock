package agentconfig

import (
	"strings"
	"testing"
)

func TestMaxConcurrentTasksBounds(t *testing.T) {
	t.Parallel()

	for _, value := range []int32{1, 6, 50, 100} {
		if !IsValidMaxConcurrentTasks(value) {
			t.Fatalf("IsValidMaxConcurrentTasks(%d) = false, want true", value)
		}
		if err := ValidateMaxConcurrentTasks(value); err != nil {
			t.Fatalf("ValidateMaxConcurrentTasks(%d) returned unexpected error: %v", value, err)
		}
	}

	for _, value := range []int32{-1, 0, 101} {
		if IsValidMaxConcurrentTasks(value) {
			t.Fatalf("IsValidMaxConcurrentTasks(%d) = true, want false", value)
		}
		err := ValidateMaxConcurrentTasks(value)
		if err == nil {
			t.Fatalf("ValidateMaxConcurrentTasks(%d) = nil, want error", value)
		}
		if !strings.Contains(err.Error(), "between 1 and 100") {
			t.Fatalf("ValidateMaxConcurrentTasks(%d) error = %q, want range 1 and 100", value, err.Error())
		}
	}
}
