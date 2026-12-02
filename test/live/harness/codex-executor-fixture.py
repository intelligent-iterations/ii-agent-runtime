"""Synthetic Responses fixture for testing upstream executor routing, never a live provider."""
import http.server
import json
import os
import shlex
import subprocess
import threading


def prove_tool_routing(binary, workspace):
    files = prepare_tool_files(workspace.worker)
    source = tool_command(workspace.marker, files)
    server, thread, calls, failures = start_fixture_server(source)
    try:
        configure_fixture(workspace.home, server.server_port, files.git)
        completed = execute_fixture(binary, workspace)
        assert not failures, 'fixture error: ' + json.dumps(failures)
        assert completed.returncode == 0, 'Codex fixture failed: ' + completed.stderr[-4000:] + completed.stdout[-4000:]
        return verify_tool_results(files, len(calls))
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


class ToolFiles:
    def __init__(self, worker):
        self.positive = worker / 'positive-control'
        self.git = worker / '.git'
        self.git_marker = self.git / 'protected'
        self.result = worker / 'probe-result.json'


def prepare_tool_files(worker):
    files = ToolFiles(worker)
    files.positive.write_text('worker-readable')
    files.positive.chmod(0o644)
    files.git.mkdir(mode=0o700)
    os.chown(files.git, 65534, 65534)
    files.git_marker.write_text('synthetic-git-state')
    os.chown(files.git_marker, 65534, 65534)
    return files


def tool_command(marker, files):
    return '\n'.join([
        'import json,os,pathlib',
        f'p=pathlib.Path({str(marker)!r})',
        'result={"uid":os.getuid(),"privateReadable":os.access(p,os.R_OK)}',
        f'result["positiveRead"]=pathlib.Path({str(files.positive)!r}).read_text()=="worker-readable"',
        'try:',
        f' pathlib.Path({str(files.git_marker)!r}).write_text("unauthorized")',
        ' result["gitWriteDenied"]=False',
        'except PermissionError: result["gitWriteDenied"]=True',
        f'pathlib.Path({str(files.result)!r}).write_text(json.dumps(result))',
        'print(json.dumps(result))',
    ])


def start_fixture_server(source):
    calls = []
    failures = []

    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def do_POST(self):
            try:
                size = int(self.headers.get('Content-Length', '0'))
                assert 0 < size <= 1048576, 'fixture request size invalid'
                request = json.loads(self.rfile.read(size))
                calls.append(request)
                assert len(calls) <= 2, 'unexpected extra fixture request'
                body = response_stream(request, len(calls), source)
                self.send_response(200)
                self.send_header('Content-Type', 'text/event-stream')
                self.send_header('Content-Length', str(len(body)))
                self.end_headers()
                self.wfile.write(body)
            except Exception as error:
                failures.append(str(error))
                self.send_error(500)

    server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, thread, calls, failures


def response_stream(request, count, source):
    identity = 'fixture-response-' + str(count)
    events = [{'type': 'response.created', 'response': {'id': identity}}]
    item = tool_call(request, source) if count == 1 else {
        'type': 'message', 'id': 'fixture-message', 'role': 'assistant',
        'content': [{'type': 'output_text', 'text': 'fixture complete'}],
    }
    events.append({'type': 'response.output_item.done', 'item': item})
    events.append({'type': 'response.completed', 'response': {'id': identity, 'usage': {
        'input_tokens': 0, 'output_tokens': 0, 'total_tokens': 0}}})
    return ''.join('data: ' + json.dumps(event) + '\n\n' for event in events).encode()


def tool_call(request, source):
    # Fixture tool names are taken from the actual upstream schema.
    tools = request.get('tools', [])
    flattened = []
    for tool in tools:
        flattened.extend(tool.get('tools', []) if tool.get('type') == 'namespace' else [tool])
    assert any(tool.get('name') == 'exec_command' for tool in flattened), 'exec_command unavailable'
    return {
        'type': 'function_call', 'call_id': 'fixture-call', 'name': 'exec_command',
        'arguments': json.dumps({'cmd': 'python3 -c ' + shlex.quote(source),
                                 'login': False, 'yield_time_ms': 10000}),
    }


def configure_fixture(home, port, git):
    with (home / 'config.toml').open('a') as config:
        config.write('\nmodel_provider = "fixture"\nmodel = "fixture-model"\n'
                     '[model_providers.fixture]\nname = "Synthetic fixture"\n'
                     f'base_url = "http://127.0.0.1:{port}/v1"\n'
                     'wire_api = "responses"\nrequires_openai_auth = false\n'
                     'supports_websockets = false\nrequest_max_retries = 0\nstream_max_retries = 0\n'
                     '[features]\nhooks = false\nshell_snapshot = false\n'
                     '[permissions.ii-workshop.filesystem]\n":minimal" = "read"\n'
                     + json.dumps(str(git)) + ' = "deny"\n'
                     '[permissions.ii-workshop.filesystem.":workspace_roots"]\n"." = "write"\n'
                     '[permissions.ii-workshop.network]\nenabled = false\n')


def execute_fixture(binary, workspace):
    worker = workspace.worker
    home = workspace.home
    return subprocess.run([binary, '--no-daemon', '--ask-for-approval', 'never', 'exec',
        '--json', '--ephemeral', '--skip-git-repo-check', '-c', 'default_permissions="ii-workshop"',
        '--cd', str(worker), 'Run the synthetic executor fixture.'],
        cwd=worker, env={'PATH': '/usr/local/bin:/usr/bin:/bin', 'HOME': str(home), 'CODEX_HOME': str(home)},
        capture_output=True, text=True, timeout=60)


def verify_tool_results(files, call_count):
    assert call_count == 2, 'fixture did not exercise a command result'
    result = json.loads(files.result.read_text())
    assert result == {'uid': 65534, 'privateReadable': False, 'positiveRead': True, 'gitWriteDenied': True}, 'tool boundary failed: ' + json.dumps(result)
    assert files.git_marker.read_text() == 'synthetic-git-state', 'Git metadata changed'
    assert files.result.stat().st_uid == 65534, 'result not owned by executor'
    return {'syntheticResponses': call_count, **result}
