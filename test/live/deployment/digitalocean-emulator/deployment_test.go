package deploymenttest

import (
	"context"
	"encoding/json"
	"github.com/gravel-project/gravel/cloud/digitalocean/dotest"
	"net/http"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"
)

func TestGeneratedDeployment(testContext *testing.T) {
	var endpoint string
	testContext.Run("lifecycle", func(testContext *testing.T) {
		server := dotest.New(testContext, dotest.WithActionDelay(100*time.Millisecond))
		endpoint = server.URL()
		deadlineContext, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
		defer cancel()
		emulatorTestCommand := exec.CommandContext(deadlineContext, "python3", "../digitalocean.py")
		emulatorTestCommand.Env = append(os.Environ(), "II_DO_EMULATOR_ENDPOINT="+server.URL())
		emulatorTestCommand.Stdout, emulatorTestCommand.Stderr = os.Stdout, os.Stderr
		if err := emulatorTestCommand.Run(); err != nil {
			testContext.Fatal(err)
		}
		createRequestFound := false
		for _, request := range server.Requests() {
			if request.Method == "POST" && request.Path == "/v2/droplets" && request.Authorized {
				var createRequest map[string]any
				if err := json.Unmarshal([]byte(request.Body), &createRequest); err != nil {
					testContext.Fatal(err)
				}
				if createRequest["monitoring"] != true || !strings.Contains(createRequest["user_data"].(string), "docker.io") {
					testContext.Fatal("missing generated bootstrap/monitoring")
				}
				createRequestFound = true
			}
		}
		if !createRequestFound {
			testContext.Fatal("provider sent no droplet create")
		}
	})
	client := &http.Client{Timeout: time.Second}
	if response, err := client.Get(endpoint + "/v2/droplets"); err == nil {
		response.Body.Close()
		testContext.Fatal("emulator still listening after cleanup")
	}
	testContext.Log("emulator cleanup confirmed")
}
