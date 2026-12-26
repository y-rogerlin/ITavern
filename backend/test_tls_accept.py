"""A stalled TLS handshake must not starve unrelated HTTPS requests."""
from __future__ import annotations

import datetime
import http.client
import ipaddress
import pathlib
import ssl
import tempfile
import threading
import time
import unittest

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import NameOID

from backend import main as backend_main


class TlsAcceptStarvationTests(unittest.TestCase):
    def test_stalled_raw_tcp_client_does_not_block_health(self):
        with tempfile.TemporaryDirectory(prefix="itavern-tls-") as td:
            root = pathlib.Path(td)
            key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
            name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "localhost")])
            now = datetime.datetime.now(datetime.timezone.utc)
            cert = (x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(key.public_key())
                    .serial_number(x509.random_serial_number()).not_valid_before(now - datetime.timedelta(minutes=1))
                    .not_valid_after(now + datetime.timedelta(days=1))
                    .add_extension(x509.SubjectAlternativeName([x509.DNSName("localhost"), x509.IPAddress(ipaddress.ip_address("127.0.0.1"))]), critical=False)
                    .sign(key, hashes.SHA256()))
            cert_path, key_path = root / "cert.pem", root / "key.pem"
            cert_path.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
            key_path.write_bytes(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()))
            server = backend_main.create_server("127.0.0.1", 0, site_dir=str(root / "site"), data_dir=str(root / "data"), auth_enabled=False,
                                                plugins_dir=str(root / "plugins"), package_dir=str(root / "catalog"), tls_cert=str(cert_path), tls_key=str(key_path))
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            stalled = None
            try:
                port = server.server_address[1]
                stalled = __import__("socket").create_connection(("127.0.0.1", port), timeout=3)
                time.sleep(0.15)  # let the accept loop hand this socket to its worker
                started = time.monotonic()
                ctx = ssl._create_unverified_context()
                conn = http.client.HTTPSConnection("127.0.0.1", port, timeout=3, context=ctx)
                conn.request("GET", "/api/health")
                response = conn.getresponse()
                body = response.read()
                self.assertEqual(response.status, 200)
                self.assertIn(b'"auth": "disabled"', body)
                self.assertLess(time.monotonic() - started, 2.5)
                conn.close()
            finally:
                if stalled is not None:
                    stalled.close()
                server.shutdown()
                server.server_close()
                thread.join(timeout=5)


if __name__ == "__main__":
    unittest.main()
