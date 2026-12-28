package main

import (
	"bytes"
	"os"
	"testing"
)

func TestCommittedMethodsMatchContract(t *testing.T) {
	if _, err := os.Stat("../../../../proto/vox.proto"); os.IsNotExist(err) {
		t.Skip("standalone module has no shared proto")
	}
	t.Chdir("../..")
	want, err := generate()
	if err != nil {
		t.Fatal(err)
	}
	got, err := os.ReadFile("rpc_gen.go")
	if err != nil || !bytes.Equal(got, want) {
		t.Fatalf("shared vox.proto: got stale or missing rpc_gen.go (%v), want regenerated bindings per README", err)
	}
}
