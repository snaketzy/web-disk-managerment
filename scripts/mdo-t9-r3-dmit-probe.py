"""Single-file range verifier executed in memory on DMIT, not on Vultr."""

import http.client
import ipaddress
import json
import os
import re
import socket
import ssl
import sys
from urllib.parse import urlsplit


def verify():
    if os.environ.get('SSH_CONNECTION', '').split()[:1] != ['45.32.56.92']:
        raise ValueError()
    message = sys.stdin.buffer.read(16385)
    if len(message) > 16384:
        raise ValueError()
    packet = json.loads(message)
    raw, total = packet['url'], packet['byteSize']
    target = urlsplit(raw)
    host = target.hostname or ''
    if (target.scheme != 'https' or target.netloc != host or target.fragment or
            not re.fullmatch(r'([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+cdn\.123clouddisk\.com', host) or
            type(total) is not int or total < 2 or not target.path.startswith('/') or
            re.search(r'[\x00-\x20\x7f]', raw)):
        raise ValueError()
    entries = socket.getaddrinfo(host, 443, socket.AF_INET, socket.SOCK_STREAM)
    addresses = [ipaddress.IPv4Address(entry[4][0]) for entry in entries]
    if not addresses or any(not address.is_global or address.is_multicast for address in addresses):
        raise ValueError()
    with socket.create_connection((str(addresses[0]), 443), timeout=8) as raw_socket:
        with ssl.create_default_context().wrap_socket(raw_socket, server_hostname=host) as tls:
            client = http.client.HTTPConnection(host, 443, timeout=8)
            client.sock = tls
            path = target.path + ('?' + target.query if target.query else '')
            try:
                client.request('GET', path, headers={
                    'Range': 'bytes=0-0', 'Accept-Encoding': 'identity', 'Connection': 'close',
                })
                response = client.getresponse()
                if (response.status != 206 or
                        response.getheader('Content-Range') != f'bytes 0-0/{total}' or
                        response.getheader('Content-Encoding') not in (None, 'identity') or
                        response.getheader('Content-Length') not in (None, '1') or
                        len(response.read(2)) != 1):
                    raise ValueError()
            finally:
                client.close()


if __name__ == '__main__':
    try:
        verify()
    except Exception:
        print('T9_R3_DMIT_STOP', flush=True)
        sys.exit(1)
    print('T9_R3_DMIT_OK tls=verified status=206 bytes=1', flush=True)
