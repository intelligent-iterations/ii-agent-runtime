"""HTTP transport confined to a synthetic emulator on IPv4 loopback; no redirects."""
import http.client
import json
from dataclasses import dataclass
from urllib.parse import urlsplit


@dataclass(frozen=True)
class EmulatorRequest:
    path: str
    body: object = None
    token: str = 'synthetic-emulator-token'


def emulator_port(endpoint):
    url = urlsplit(endpoint)
    if url.scheme != 'http' or url.hostname != '127.0.0.1' or url.port is None:
        raise ValueError('Expected an explicit loopback HTTP emulator endpoint')
    if url.username or url.password or url.path or url.query or url.fragment:
        raise ValueError('Expected an explicit loopback HTTP emulator endpoint')
    return url.port


def read(endpoint, method, query):
    port = emulator_port(endpoint)
    if not query.path.startswith('/') or query.path.startswith('//'):
        raise ValueError('Expected an emulator API path')
    connection = http.client.HTTPConnection('127.0.0.1', port, timeout=10)
    try:
        body = None if query.body is None else json.dumps(query.body).encode()
        connection.request(method, query.path, body=body,
                           headers={'Content-Type': 'application/json', 'Authorization': 'Bearer ' + query.token})
        response = connection.getresponse()
        response_bytes = response.read()
        if response.status >= 400:
            raise RuntimeError(f'{method} {query.path}: {response.status}: {response_bytes.decode()}')
        return response_bytes
    finally:
        connection.close()


def request(endpoint, method, query):
    response_bytes = read(endpoint, method, query)
    return json.loads(response_bytes) if response_bytes else {}
