#!/usr/bin/env bash
set -euo pipefail
umask 077

# Upgrade application code only; credentials and current databases stay in place.
[[ $EUID -eq 0 && $# -eq 1 && $1 == /* ]] || { printf 'Usage: sudo bash update-cloud.sh /absolute/release\n' >&2; exit 1; }
release=$(realpath -e -- "$1")
app=/opt/ozon-ledger/app
node=/opt/ozon-ledger/runtime/node/bin/node
data=/var/lib/ozon-ledger
service=ozon-ledger.service
[[ -d $release && ! -L $1 && $release != "$app" && -d $data && -x $node ]] || exit 1
for item in src public scripts tests deployment docs package.json README.md; do
  [[ -e $release/$item && ! -L $release/$item ]] || { printf 'Missing or unsafe release item: %s\n' "$item" >&2; exit 1; }
done
[[ ! -e $release/data && ! -e $release/.env ]] || { printf 'Release must contain code only.\n' >&2; exit 1; }
[[ -z $(find "$release" -type l -print -quit) ]] || { printf 'Release symlinks are not accepted.\n' >&2; exit 1; }

backup=/opt/ozon-ledger-backups/$(date -u +%Y%m%dT%H%M%SZ)-$$
install -d -m 0700 "$backup"
cd "$release"
"$node" --test tests/*.test.mjs > "$backup/release-tests.log" 2>&1
tar -czf "$backup/application.tar.gz" -C "$app" .
systemctl stop "$service"
[[ $(systemctl show "$service" -p MainPID --value) == 0 ]] || { printf 'Service is not fully stopped.\n' >&2; exit 1; }

# Databases and their WAL files are captured together after the writer exits.
tar -czf "$backup/data.tar.gz" -C "$data" .
install -m 0600 /etc/ozon-ledger/ledger.env "$backup/ledger.env"
for item in src public scripts tests deployment docs package.json README.md; do
  cp -a -- "$release/$item" "$app/"
done
chown -R root:root "$app"
find "$app" -type d -exec chmod 0755 {} +
find "$app" -type f -exec chmod 0644 {} +
systemctl start "$service"
printf 'Protected rollback snapshot: %s\n' "$backup"
printf 'Application updated. Wait for HTTPS service readiness before publishing its address.\n'
