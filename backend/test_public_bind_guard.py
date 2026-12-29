import os
import subprocess
import sys
import unittest
from pathlib import Path
from unittest import mock

from backend import main


class PublicBindGuardTests(unittest.TestCase):
    def test_non_loopback_no_auth_is_refused_before_bind(self):
        for host in ("0.0.0.0", "::", "192.168.1.20", "tavern.example"):
            with self.subTest(host=host), mock.patch.dict(os.environ, {}, clear=False):
                os.environ.pop("LIN_TAVERN_ALLOW_INSECURE_NO_AUTH", None)
                with self.assertRaisesRegex(RuntimeError, "Refusing to expose an unauthenticated web API"):
                    main._assert_safe_web_bind(host, False)

    def test_authenticated_non_loopback_allowed(self):
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("LIN_TAVERN_ALLOW_INSECURE_NO_AUTH", None)
            main._assert_safe_web_bind("0.0.0.0", True)

    def test_no_auth_loopback_allowed_except_unspecified_zero_host(self):
        for host in ("127.0.0.1", "127.0.0.2", "::1", "[::1]", "localhost"):
            with self.subTest(host=host):
                main._assert_safe_web_bind(host, False)
        for host in ("0.0.0.0", "::"):
            with self.assertRaises(RuntimeError):
                main._assert_safe_web_bind(host, False)

    def test_native_gate_is_not_browser_auth_path(self):
        main._assert_safe_web_bind("127.0.0.1", False, native_mode=True)

    def test_explicit_insecure_override_required_and_exact(self):
        with mock.patch.dict(os.environ, {"LIN_TAVERN_ALLOW_INSECURE_NO_AUTH": "1"}, clear=False):
            main._assert_safe_web_bind("192.168.1.20", False)
        for value in ("", "0", "true", "yes"):
            with self.subTest(value=value), mock.patch.dict(os.environ, {"LIN_TAVERN_ALLOW_INSECURE_NO_AUTH": value}, clear=False):
                with self.assertRaises(RuntimeError):
                    main._assert_safe_web_bind("192.168.1.20", False)

    def test_cli_public_no_auth_exits_without_starting_service(self):
        root = Path(__file__).resolve().parents[1]
        env = dict(os.environ)
        env.pop("LIN_TAVERN_ALLOW_INSECURE_NO_AUTH", None)
        env["LIN_TAVERN_AUTH_REQUIRED"] = "0"
        proc = subprocess.run([sys.executable, "-m", "backend.main", "--host", "0.0.0.0", "--port", "0"], cwd=root, env=env, capture_output=True, text=True, timeout=15)
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("Refusing to expose an unauthenticated web API", proc.stderr + proc.stdout)
        self.assertNotIn("normalized backend: http", proc.stdout)


if __name__ == "__main__":
    unittest.main()
