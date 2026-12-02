"""Shared driver for real pinned provider plugins against local compute API emulators."""

import json
import os
import pathlib
import shutil
import signal
import subprocess
import tempfile
from dataclasses import dataclass

ROOT = pathlib.Path(__file__).resolve().parents[3]
COMPILE = """import {readFileSync} from 'node:fs';
import {compileDeployment,writeDeployment} from './dist/public-api/deployment.js';
writeDeployment(process.argv[2],compileDeployment(JSON.parse(readFileSync(process.argv[1],'utf8'))));"""
OPERATE = """import {planDeployment,applyDeployment} from './dist/public-api/deployment.js';
import {execFileSync} from 'node:child_process';
const options={directory:process.argv[1],environment:process.env,process:async request => {
try { return execFileSync(request.command,request.args,{cwd:request.cwd,env:request.env,encoding:'utf8',timeout:request.timeoutMs,maxBuffer:request.maxOutputBytes}); }
catch(error) { console.error(String(error.stdout),String(error.stderr)); throw error; }
}};
const receipt=await planDeployment(options,process.argv[2]);
console.log(JSON.stringify(await applyDeployment(options,receipt.planDigest)));"""


@dataclass(frozen=True)
class EmulatorProvider:
    local_name: str
    overrides: dict


def stop_provider(process):
    os.killpg(process.pid, signal.SIGTERM)
    try:
        return process.communicate(timeout=5)
    except subprocess.TimeoutExpired:
        os.killpg(process.pid, signal.SIGKILL)
        return process.communicate()


def check_expected_failure(run, expected):
    if run.returncode == 0 or expected not in run.stderr:
        raise AssertionError(run.stdout + run.stderr)


class Deployment:
    def __init__(self, provider, emulator):
        self.run_directory = pathlib.Path(
            tempfile.mkdtemp(prefix="ii-" + provider + "-emulation-")
        )
        self.work = self.run_directory / "deployment"
        self.environment = {
            "PATH": os.environ["PATH"],
            "HOME": str(self.run_directory),
            "CHECKPOINT_DISABLE": "1",
        }
        self.result = {
            "provider": provider,
            "emulator": emulator,
            "runtimeRevision": os.environ.get("II_RUNTIME_REVISION")
            or subprocess.check_output(
                ["git", "rev-parse", "HEAD"], cwd=ROOT, text=True
            ).strip(),
            "status": "failed",
            "scope": "compute-api",
            "guestExecution": "not-tested",
            "iam": "not-tested",
        }

    def prepare(self, declaration, provider):
        source = self.run_directory / "declaration.json"
        source.write_text(json.dumps(declaration))
        subprocess.run(
            ["node", "--input-type=module", "-e", COMPILE, str(source), str(self.work)],
            cwd=ROOT,
            check=True,
        )
        path = self.work / "main.tf.json"
        document = json.loads(path.read_text())
        self.result["plugin"] = document["terraform"]["required_providers"][provider.local_name]
        # Only endpoint and synthetic credential settings change. Generated resources remain intact.
        document["provider"][provider.local_name].update(provider.overrides)
        path.write_text(json.dumps(document, indent=2))
        cache = os.environ.get("II_PROVIDER_VALIDATION_CACHE")
        if cache:
            (self.work / ".terraform").symlink_to(pathlib.Path(cache) / ".terraform")
            shutil.copyfile(
                pathlib.Path(cache) / ".terraform.lock.hcl",
                self.work / ".terraform.lock.hcl",
            )

    def operate(self, intent, denied=None):
        process = subprocess.Popen(
            ["node", "--input-type=module", "-e", OPERATE, str(self.work), intent],
            cwd=ROOT,
            env=self.environment,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            start_new_session=True,
        )
        try:
            stdout, stderr = process.communicate(timeout=240)
        except subprocess.TimeoutExpired:
            stdout, stderr = stop_provider(process)
            (self.run_directory / (intent + ".log")).write_text(stdout + stderr)
            raise RuntimeError("Provider operation timed out; process group terminated")
        run = subprocess.CompletedProcess(
            process.args, process.returncode, stdout, stderr
        )
        (self.run_directory / (("denied-" if denied else "") + intent + ".log")).write_text(
            run.stdout + run.stderr
        )
        if denied:
            check_expected_failure(run, denied)
            return None
        if run.returncode:
            raise RuntimeError(run.stdout + run.stderr)
        print(run.stdout.strip(), flush=True)
        return json.loads(run.stdout)

    def assert_empty_state(self):
        assert not json.loads((self.work / "terraform.tfstate").read_text()).get(
            "resources", []
        )

    def record(self):
        (self.run_directory / "result.json").write_text(
            json.dumps(self.result, indent=2) + "\n"
        )
        print(json.dumps(self.result, indent=2), flush=True)
        print("Evidence:", self.run_directory, flush=True)
