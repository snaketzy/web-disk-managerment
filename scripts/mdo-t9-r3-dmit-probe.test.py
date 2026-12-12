import io
import runpy
import unittest
from pathlib import Path
from unittest.mock import MagicMock, Mock, patch


verify = runpy.run_path(str(Path(__file__).with_name('mdo-t9-r3-dmit-probe.py')))['verify']
HOST = 'fixture.cdn.123clouddisk.com'


class DmitProbeTest(unittest.TestCase):
    def setUp(self):
        self.client = MagicMock()
        self.response = self.client.getresponse.return_value
        self.response.status = 206
        headers = {'Content-Range': 'bytes 0-0/42', 'Content-Length': '1'}
        self.response.getheader.side_effect = headers.get
        self.response.read.return_value = b'x'
        for change in [
            patch.dict('os.environ', {'SSH_CONNECTION': '45.32.56.92 1 fixture 22'}),
            patch('sys.stdin', Mock(buffer=io.BytesIO(
                f'{{"url":"https://{HOST}/test?auth_key=fixture","byteSize":42}}'.encode()))),
            patch('socket.getaddrinfo', return_value=[(None, None, None, None, ('192.0.0.9', 443))]),
            patch('socket.create_connection', return_value=MagicMock()),
            patch('ssl.create_default_context', return_value=MagicMock()),
            patch('http.client.HTTPConnection', return_value=self.client),
        ]:
            change.start()
            self.addCleanup(change.stop)

    def test_one_range_uses_verified_tls_and_no_api_credentials(self):
        import ssl

        verify()
        ssl.create_default_context.return_value.wrap_socket.assert_called_once()
        self.assertEqual(ssl.create_default_context.return_value.wrap_socket.call_args.kwargs['server_hostname'], HOST)
        self.client.request.assert_called_once_with('GET', '/test?auth_key=fixture',
            headers={'Range': 'bytes=0-0', 'Accept-Encoding': 'identity', 'Connection': 'close'})
        self.response.read.assert_called_once_with(2)

    def test_redirect_is_not_followed_or_read(self):
        self.response.status = 302
        with self.assertRaises(ValueError):
            verify()
        self.client.request.assert_called_once()
        self.response.read.assert_not_called()

    def test_wrong_total_is_rejected_before_body(self):
        self.response.getheader.side_effect = {'Content-Range': 'bytes 0-0/99'}.get
        with self.assertRaises(ValueError):
            verify()
        self.response.read.assert_not_called()

    def test_two_bytes_fail(self):
        self.response.read.return_value = b'xx'
        with self.assertRaises(ValueError):
            verify()

    def test_wrong_source_refuses_dns(self):
        import socket

        with patch.dict('os.environ', {'SSH_CONNECTION': '127.0.0.1 1 fixture 22'}):
            with self.assertRaises(ValueError):
                verify()
        socket.getaddrinfo.assert_not_called()


if __name__ == '__main__':
    unittest.main()
