package deploymenttest

import (
	"context"
	"fmt"
	ociprovider "github.com/stackshy/cloudemu/v2/providers/oci"
	ociserver "github.com/stackshy/cloudemu/v2/server/oci"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"testing"
	"time"
)

func TestGeneratedDeployment(testContext *testing.T) {
	handler := ociserver.New(ociserver.DriversFrom(ociprovider.New()))
	server := httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		fmt.Fprintf(os.Stderr, "OCI emulator: %s %s\n", request.Method, request.URL.Path)
		handler.ServeHTTP(response, request)
	}))
	defer server.Close()
	deadlineContext, cancel := context.WithTimeout(context.Background(), 8*time.Minute)
	defer cancel()
	emulatorTestCommand := exec.CommandContext(deadlineContext, "python3", "../oci.py")
	emulatorTestCommand.Env = append(os.Environ(), "II_OCI_EMULATOR_ENDPOINT="+server.URL)
	emulatorTestCommand.Stdout, emulatorTestCommand.Stderr = os.Stdout, os.Stderr
	if err := emulatorTestCommand.Run(); err != nil {
		testContext.Fatal(err)
	}
	server.Close()
	client := &http.Client{Timeout: time.Second}
	if response, err := client.Get(server.URL); err == nil {
		response.Body.Close()
		testContext.Fatal("emulator still listening")
	}
	testContext.Log("emulator cleanup confirmed")
}
