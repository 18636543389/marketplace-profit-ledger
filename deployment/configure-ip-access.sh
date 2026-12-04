#!/usr/bin/env bash
set -euo pipefail
umask 077

# PREVIEW ONLY: inspect the existing listener/nginx, snapshot configuration,
# and validate a proposed dedicated virtual host. Never install or reload it.
[[ $EUID -eq 0 && $# -eq 2 && $2 == /* ]] || {
  printf 'Usage: sudo bash configure-ip-access.sh http://PUBLIC_IPV4[:PORT] /absolute/new-preview-directory\n' >&2
  exit 1
}
for tool in python3 ss tar realpath; do
  command -v "$tool" >/dev/null || { printf 'Missing required tool: %s\n' "$tool" >&2; exit 1; }
done
nginx_bin=$(command -v nginx || true)
if [[ -z $nginx_bin && -x /www/server/nginx/sbin/nginx ]]; then nginx_bin=/www/server/nginx/sbin/nginx; fi
[[ -n $nginx_bin && -x $nginx_bin ]] || { printf 'Existing nginx was not found. No service or package was installed.\n' >&2; exit 1; }
origin=$1
endpoint=$(python3 - "$origin" <<'PY'
import ipaddress, sys, urllib.parse
try:
    url=urllib.parse.urlsplit(sys.argv[1])
    address=ipaddress.IPv4Address(url.hostname or '')
    port=url.port or 80
    assert url.scheme=='http' and not url.username and not url.password
    assert url.netloc in (str(address),str(address)+':'+str(port)) and 1<=port<=65535
    assert port not in (9000,47831)
    assert not url.path or url.path=='/'
    assert not url.query and not url.fragment
    assert not address.is_unspecified and not address.is_multicast and not address.is_loopback
except (AssertionError,ValueError):
    raise SystemExit('Expected an HTTP IPv4 root address, optionally with a web port; panel 9000 and backend 47831 are reserved.')
print(str(address)+' '+str(port))
PY
)
read -r ip web_port <<< "$endpoint"
origin="http://$ip"
if [[ $web_port != 80 ]]; then origin="$origin:$web_port"; fi
preview_parent=$(realpath -e -- "$(dirname -- "$2")")
preview="$preview_parent/$(basename -- "$2")"
[[ ! -e $preview && ! -L $2 && $(basename -- "$2") != '.' && $(basename -- "$2") != '..' ]] || {
  printf 'Preview destination must be a new directory. Nothing was overwritten.\n' >&2; exit 1;
}
mkdir -m 0700 -- "$preview"
printf 'Existing listeners and nginx configuration are inspected; no running configuration will be changed.\n'
ss -H -ltnp "sport = :$web_port" > "$preview/port-$web_port.txt"
"$nginx_bin" -V > "$preview/nginx-version.txt" 2>&1
"$nginx_bin" -T > "$preview/nginx-current.txt" 2> "$preview/nginx-current-check.txt" || {
  printf 'Current nginx configuration is invalid. Review the private diagnostic in %s.\n' "$preview" >&2; exit 1;
}
python3 - "$preview" "$ip" "$web_port" <<'PY'
from pathlib import Path
import re,sys
directory=Path(sys.argv[1]); address=sys.argv[2]; port=int(sys.argv[3])
listeners=(directory/f'port-{port}.txt').read_text()
for line in listeners.splitlines():
    if not re.search(r'\("nginx"',line):
        raise SystemExit(f'Port {port} is occupied by a non-nginx or unidentified process. Review port-{port}.txt; nothing was changed.')
text=(directory/'nginx-current.txt').read_text()
paths=[]
for name in re.findall(r'^# configuration file (/.+):$',text,re.M):
    p=Path(name)
    if not p.is_file():raise SystemExit('Loaded nginx configuration file is no longer readable.')
    paths.append(str(p.resolve()).lstrip('/'))
if not paths:raise SystemExit('Could not determine loaded nginx configuration files; stop for manual review.')
(directory/'nginx-files.nul').write_bytes(b''.join(p.encode()+b'\0' for p in dict.fromkeys(paths)))
# Read direct server-level directives, retaining server boundaries. The same
# IP can belong to an existing site on 80/443 while this candidate uses 8088.
tokens=re.findall(r'''"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\#[^\n]*|[{};]|[^\s{};]+''',text)
stack=[]; directive=[]; servers=[]
for token in tokens:
    if token.startswith('#'):continue
    if token=='{':
        kind=directive[0] if directive else ''
        block={'kind':kind,'directives':[]};stack.append(block);directive=[]
    elif token=='}':
        if not stack:raise SystemExit('Unbalanced nginx configuration; manual review required.')
        block=stack.pop()
        if block['kind']=='server':servers.append(block['directives'])
        directive=[]
    elif token==';':
        if stack and stack[-1]['kind']=='server':stack[-1]['directives'].append(directive)
        directive=[]
    else:directive.append(token.strip('"\''))
if stack:raise SystemExit('Unbalanced nginx configuration; manual review required.')
for directives in servers:
    names=[item for values in directives if values and values[0]=='server_name' for item in values[1:]]
    if address not in names:continue
    listens=[values[1] for values in directives if len(values)>1 and values[0]=='listen']
    ports=[]
    for listen in listens or ['80']:
        if listen.startswith('unix:'):continue
        suffix=listen.rsplit(':',1)[-1]
        ports.append(int(suffix) if suffix.isdigit() else 80)
    if port in ports:
        raise SystemExit(f'This IP and port {port} already belong to an existing nginx virtual host. Review it manually; nothing was overwritten.')
PY
tar -czf "$preview/nginx-configuration.tar.gz" -C / --null -T "$preview/nginx-files.nul"
if [[ -f /etc/ozon-ledger/ledger.env && ! -L /etc/ozon-ledger/ledger.env ]]; then
  install -m 0600 /etc/ozon-ledger/ledger.env "$preview/ledger.env.backup"
fi
if [[ -f /etc/systemd/system/ozon-ledger.service && ! -L /etc/systemd/system/ozon-ledger.service ]]; then
  install -m 0600 /etc/systemd/system/ozon-ledger.service "$preview/ozon-ledger.service.backup"
fi
python3 - "$preview" "$ip" "$web_port" "$origin" <<'PY'
from pathlib import Path
import sys
directory=Path(sys.argv[1]); address=sys.argv[2]; port=int(sys.argv[3]); origin=sys.argv[4]
site='''# Dedicated IP virtual host. Do not replace another site or nginx.conf.
server {
    listen WEB_PORT;
    server_name ADDRESS;
    access_log off;
    client_max_body_size 5m;
    location / {
        proxy_pass http://127.0.0.1:47831;
        proxy_http_version 1.1;
        proxy_set_header Connection "";
        proxy_set_header Host $http_host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_connect_timeout 10s;
        proxy_read_timeout 600s;
        proxy_send_timeout 600s;
        proxy_buffering off;
    }
}
'''.replace('ADDRESS',address).replace('WEB_PORT',str(port))
(directory/'ozon-ledger-ip.conf.suggested').write_text(site)
# A standalone syntax check does not prove that the site is included in the
# running nginx. Full nginx -t is still required after a reviewed installation.
quoted=str(directory/'ozon-ledger-ip.conf.suggested').replace('\\','\\\\').replace('"','\\"')
(directory/'nginx-preview.conf').write_text('error_log stderr;\npid nginx-preview.pid;\nevents {}\nhttp {\n  access_log off;\n  include "'+quoted+'";\n}\n')
(directory/'ledger-access.env.suggested').write_text('OZON_ACCESS_MODE=direct\nOZON_PUBLIC_URL='+origin+'\nOZON_HOST=127.0.0.1\nOZON_PORT=47831\n')
(directory/'REVIEW.txt').write_text('''Prepared only; no nginx, systemd, firewall, security group, or application configuration was changed.
1. Review port-WEB_PORT.txt, nginx-current.txt and nginx-version.txt. Keep these private.
2. Verify the actual nginx include directory and confirm no existing site owns this IP on port WEB_PORT. Preserve all existing sites and their ports.
3. Install the proposed virtual host as a NEW dedicated file only after review.
4. Merge ledger-access.env.suggested into the existing ledger.env, retaining all other settings and secrets. Do not replace the entire environment file.
5. Run the actual nginx -t before reload. Keep the service using scripts/cloud-service.mjs.
6. Restart the ledger, check loopback /api/health, then reload the existing nginx.
7. Allow only the required web port WEB_PORT in the actual firewall/security group if needed. Do not expose 47831 or open/change panel port 9000.
8. Verify the public IP /api/health, login, unauthenticated 401 protection, invitation origin, and Host/Origin rejection before publishing the address.
The HTTP address does not encrypt browser traffic. The selected direct mode makes this an explicit deployment choice.
'''.replace('WEB_PORT',str(port)))
PY
"$nginx_bin" -t -p "$preview/" -c "$preview/nginx-preview.conf" > "$preview/proposed-check.txt" 2>&1 || {
  printf 'Proposed virtual host failed isolated syntax validation. No configuration was installed.\n' >&2; exit 1;
}
printf 'Protected backup and reviewed candidate directory: %s\n' "$preview"
printf 'Fixed address candidate: %s\n' "$origin"
printf 'Isolated syntax check passed. Read REVIEW.txt before installing anything; no changes were activated.\n'
