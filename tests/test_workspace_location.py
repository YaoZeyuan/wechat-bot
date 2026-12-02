import json
import unittest
from pathlib import Path

from fastapi import HTTPException, Request

from server import main


def local_request(*, host="localhost:8000", peer="127.0.0.1", origin=None):
    headers = [(b"host", host.encode())]
    if origin:
        headers.append((b"origin", origin.encode()))
    return Request({"type": "http", "method": "GET", "path": "/api/workspace/location", "scheme": "http",
                    "headers": headers, "client": (peer, 40000), "server": ("127.0.0.1", 8000)})


class WorkspaceLocationTests(unittest.TestCase):
    def test_returns_paths_from_the_running_server_module(self):
        response = main.workspace_location(local_request(origin="http://localhost:8133"))
        source = Path(main.__file__).resolve()
        self.assertEqual(json.loads(response.body), {"server_path": str(source), "repository_path": str(source.parents[1])})
        self.assertEqual(response.headers["Cache-Control"], "no-store")

    def test_rejects_nonlocal_peers_hosts_and_origins(self):
        for invalid in (local_request(peer="203.0.113.9"), local_request(host="example.test"),
                        local_request(origin="https://example.test")):
            with self.assertRaises(HTTPException) as result:
                main.workspace_location(invalid)
            self.assertEqual(result.exception.status_code, 403)
