#!/usr/bin/env bash
set -euo pipefail
umask 077

repo=$(cd -- "$(dirname -- "$0")" && pwd -P)
app="$HOME/apps/paseo-dot-mcp"
config="$HOME/.config/paseo-dot-mcp"
relay="$HOME/.config/paseo-slack-wake"
units="$HOME/.config/systemd/user"
python=${PYTHON:-python3.12}

"$python" -c 'import sys; assert sys.version_info >= (3, 12), "Python 3.12+ required"'
node -e 'const [major,minor]=process.versions.node.split(".").map(Number); if(major<22 || major===22 && minor<13) process.exit(1)'
command -v npm >/dev/null
if [[ -e "$app" ]]; then
  printf 'Каталог уже существует: %s. Установка предназначена для чистого хоста. Сверьте версию перед обновлением.\n' "$app" >&2
  exit 1
fi
for unit in "$repo"/systemd/*; do
  if [[ -e "$units/${unit##*/}" || -L "$units/${unit##*/}" ]]; then
    printf 'Найден существующий unit: %s\n' "$units/${unit##*/}" >&2
    exit 1
  fi
done
mkdir -p "$HOME/apps"
staging=$(mktemp -d "$HOME/apps/.paseo-dot-install-XXXXXXXX")
trap 'rm -rf -- "$staging"' EXIT
cp -- "$repo"/*.mjs "$repo"/*.py "$repo"/package*.json "$repo/requirements.txt" "$staging/"
(cd "$staging" && npm ci --ignore-scripts --no-audit --no-fund && npm test)
mkdir -p "$app"
cp -a -- "$staging/." "$app/"
"$python" -m venv "$app/.venv"
"$app/.venv/bin/python" -m pip install -r "$app/requirements.txt"
(cd "$app" && .venv/bin/python -B -m unittest -v)
mkdir -p "$config" "$relay" "$units" "$HOME/.local/state/paseo-slack-wake" "$HOME/.secrets/paseo-slack-wake"
for entry in "$config:paseo.env" "$relay:relay.env"; do
  folder=${entry%:*}; name=${entry##*:}
  if [[ ! -e "$folder/$name" ]]; then install -m 600 "$repo/examples/$name.example" "$folder/$name"; fi
done
for unit in "$repo"/systemd/*; do install -m 600 "$unit" "$units/${unit##*/}"; done
printf 'Файлы подготовлены. Заполните конфигурацию и включите нужные службы по README.md.\n'
