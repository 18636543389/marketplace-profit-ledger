#!/usr/bin/env bash
set -euo pipefail
umask 077

# Run as root: bash install-cloud.sh /absolute/decrypted/bundle [--start]
# The bundle must contain app/ and migration/{data,ledger.env,migration-manifest.json}.
# This installer does not change nginx, firewall rules, or existing application data.
die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }
[[ $EUID -eq 0 ]] || die 'Run as root.'
[[ $# -ge 1 && $# -le 2 ]] || die 'Usage: install-cloud.sh /absolute/bundle [--start]'
[[ $1 == /* ]] || die 'Bundle path must be absolute.'
start=false
if [[ $# -eq 2 ]]; then [[ $2 == --start ]] || die 'Unknown option.'; start=true; fi
[[ $(uname -s) == Linux && $(uname -m) == x86_64 ]] || die 'Requires Linux x86_64.'
for tool in curl python3 sha256sum tar xz install cp find chown chmod systemctl realpath getent id useradd groupadd mktemp cut; do
  command -v "$tool" >/dev/null || die "Missing prerequisite: $tool"
done
[[ -d $1 && ! -L $1 ]] || die 'Bundle must be a real directory.'
bundle=$(realpath -e -- "$1")
base=/opt/ozon-ledger
app=$base/app
runtime=$base/runtime
data=/var/lib/ozon-ledger
config=/etc/ozon-ledger
unit=/etc/systemd/system/ozon-ledger.service
for target in "$app" "$runtime" "$data" "$config" "$unit"; do
  [[ ! -e $target && ! -L $target ]] || die "Refusing to overwrite: $target"
done
[[ ! -L $base ]] || die 'Application parent must not be a symlink.'

# Validate the exact migration package and environment without printing secrets.
python3 - "$bundle" <<'PY'
import base64, hashlib, json, os, pathlib, re, sys
root = pathlib.Path(sys.argv[1])
def require(ok, message):
    if not ok: raise SystemExit('ERROR: ' + message)
for folder, dirs, files in os.walk(root, followlinks=False):
    for name in dirs + files:
        path = pathlib.Path(folder, name)
        require(not path.is_symlink(), 'Bundle contains a symbolic link.')
        require(path.is_dir() or path.is_file(), 'Bundle contains a non-regular file.')
for name in ['src/server.mjs', 'src/credentials.mjs', 'scripts/cloud-service.mjs', 'deployment/ozon-ledger.service', 'package.json']:
    require((root / 'app' / name).is_file(), 'Incomplete application bundle.')
migration = root / 'migration'
manifest = json.loads((migration / 'migration-manifest.json').read_text(encoding='utf-8-sig'))
require(manifest.get('format') == 'ozon-ledger-cloud-migration' and manifest.get('version') == 1 and manifest.get('complete') is True and manifest.get('sourceStoppedConfirmed') is True, 'Incomplete migration manifest.')
require(manifest.get('server', {}).get('dataDir') == '/var/lib/ozon-ledger' and manifest.get('server', {}).get('appDir') == '/opt/ozon-ledger/app', 'Migration target paths differ from this installer.')
listed = set()
for row in manifest.get('databases', []):
    relative = row.get('path', '')
    require(bool(re.fullmatch(r'data/(?:auth|shops|ledger)\.sqlite|data/shops/[A-Za-z0-9_-]+/ledger\.sqlite', relative)), 'Unsafe database manifest path.')
    require(relative not in listed, 'Duplicate database manifest path.')
    listed.add(relative)
    path = migration / relative
    require(path.is_file() and path.stat().st_size == row.get('bytes'), 'Missing database or size mismatch.')
    with path.open('rb') as stream: digest = hashlib.file_digest(stream, 'sha256').hexdigest()
    require(digest == row.get('sha256'), 'Database checksum mismatch.')
    require(row.get('integrity') == 'ok' and row.get('foreignKeys') == 'ok', 'Manifest reports failed database validation.')
require({'data/auth.sqlite', 'data/shops.sqlite', 'data/ledger.sqlite'} <= listed, 'Missing account, shop, or default ledger database.')
actual = {path.relative_to(migration).as_posix() for path in (migration / 'data').rglob('*') if path.is_file()}
require(actual == listed, 'Migration data contains unlisted files.')
values = {}
for line in (migration / 'ledger.env').read_text(encoding='utf-8-sig').splitlines():
    if not line or line.startswith('#'): continue
    key, sep, value = line.partition('=')
    require(bool(sep) and key not in values, 'Invalid or duplicate environment field.')
    values[key] = value
expected = {'OZON_DATA_DIR': '/var/lib/ozon-ledger', 'OZON_HOST': '127.0.0.1', 'OZON_PORT': '47831', 'OZON_PUBLIC_URL': '', 'OZON_ALLOW_REGISTRATION': 'false', 'OZON_AUTO_SYNC': 'false'}
require(set(values) == set(expected) | {'OZON_ENCRYPTION_KEY'}, 'Unexpected environment fields.')
require(all(values[key] == value for key, value in expected.items()), 'Unsafe initial service settings.')
encoded = values['OZON_ENCRYPTION_KEY']
require(bool(re.fullmatch(r'[A-Za-z0-9+/]{43}=', encoded)), 'Invalid encryption key format.')
decoded = base64.b64decode(encoded, validate=True)
require(len(decoded) == 32 and base64.b64encode(decoded).decode() == encoded, 'Invalid encryption key encoding.')
print('Migration manifest, database hashes and private environment validated.')
PY

temporary=$(mktemp -d /tmp/ozon-ledger-install.XXXXXXXX)
trap 'rm -rf -- "$temporary"' EXIT
download() { curl --fail --location --silent --show-error --retry 3 --retry-delay 2 --connect-timeout 20 --max-time 120 --proto '=https' --proto-redir '=https' --output "$2" "$1"; }
node_version=24.11.1
node_archive=node-v$node_version-linux-x64.tar.xz
node_digest=60e3b0a8500819514aca603487c254298cd776de0698d3cd08f11dba5b8289a8
cloud_version=2026.11.2
# Official release API asset.digest, independently verified on 2026-11-25.
cloud_digest=56f13335143ec0e22772963290683a84a04114a35ec64cbc794a4d39ff9bb8cf
printf 'Downloading pinned official Node.js and Cloudflare releases...\n'
download "https://nodejs.org/dist/v$node_version/SHASUMS256.txt" "$temporary/SHASUMS256.txt"
python3 - "$temporary/SHASUMS256.txt" "$node_archive" "$node_digest" <<'PY'
import pathlib, sys
rows = [line.split() for line in pathlib.Path(sys.argv[1]).read_text().splitlines()]
found = [row[0] for row in rows if len(row) == 2 and row[1] == sys.argv[2]]
if found != [sys.argv[3]]: raise SystemExit('ERROR: Official Node checksum manifest does not match the pinned release.')
PY
download "https://nodejs.org/dist/v$node_version/$node_archive" "$temporary/$node_archive"
printf '%s  %s\n' "$node_digest" "$temporary/$node_archive" | sha256sum --check --status || die 'Node archive checksum mismatch.'
download "https://github.com/cloudflare/cloudflared/releases/download/$cloud_version/cloudflared-linux-amd64" "$temporary/cloudflared"
printf '%s  %s\n' "$cloud_digest" "$temporary/cloudflared" | sha256sum --check --status || die 'Cloudflare executable checksum mismatch.'

if ! getent group ozon-ledger >/dev/null; then groupadd --system ozon-ledger; fi
if ! id ozon-ledger >/dev/null 2>&1; then
  useradd --system --gid ozon-ledger --home-dir "$data" --shell /sbin/nologin ozon-ledger
else
  [[ $(getent passwd ozon-ledger | cut -d: -f7) == /sbin/nologin ]] || die 'Existing service user is not the expected non-login account.'
fi
install -d -m 0755 "$base" "$runtime" "$runtime/node" "$app"
tar -xJf "$temporary/$node_archive" -C "$runtime/node" --strip-components=1 --no-same-owner
install -m 0755 "$temporary/cloudflared" "$runtime/cloudflared"
cp -a -- "$bundle/app/." "$app/"
chown -R root:root "$app" "$runtime"
find "$app" -type d -exec chmod 0755 {} +
find "$app" -type f -exec chmod 0644 {} +
chmod 0755 "$app/deployment/install-cloud.sh"
install -d -m 0700 -o ozon-ledger -g ozon-ledger "$data"
cp -a -- "$bundle/migration/data/." "$data/"
chown -R ozon-ledger:ozon-ledger "$data"
find "$data" -type d -exec chmod 0700 {} +
find "$data" -type f -exec chmod 0600 {} +
install -d -m 0700 -o root -g root "$config"
install -m 0600 -o root -g root "$bundle/migration/ledger.env" "$config/ledger.env"
printf '\nOZON_CLOUDFLARED_BIN=%s\n' "$runtime/cloudflared" >> "$config/ledger.env"
install -m 0600 -o root -g root "$bundle/migration/migration-manifest.json" "$config/migration-manifest.json"
install -m 0644 -o root -g root "$app/deployment/ozon-ledger.service" "$unit"

"$runtime/node/bin/node" --version
"$runtime/node/bin/node" --input-type=module -e "import {DatabaseSync} from 'node:sqlite'; if(typeof DatabaseSync!=='function')process.exit(1);"
"$runtime/cloudflared" --version
if command -v restorecon >/dev/null; then restorecon -RF "$base" "$data" "$config" "$unit"; fi
if command -v systemd-analyze >/dev/null; then systemd-analyze verify "$unit"; fi
systemctl daemon-reload
printf 'Installation complete. Automatic platform synchronization remains disabled.\n'
if $start; then
  systemctl enable --now ozon-ledger.service
  printf 'Service start requested. Verify health and the HTTPS URL before enabling synchronization.\n'
else
  printf 'Service is not started or enabled. Start explicitly after reviewing the migration.\n'
fi
