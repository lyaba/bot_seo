#!/usr/bin/env bash
set -euo pipefail

project_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
runtime_dir="$project_dir/../.dgx-runtime"
runtime_config="$runtime_dir/runtime.json"
node_dir="$(python3 -c 'import json, sys; print(json.load(open(sys.argv[1]))["node_bin"])' "$runtime_config")"
AVITO_CHROME_PATH="$("$node_dir/node" -p 'require(process.argv[1]).browser' "$runtime_config")"
export AVITO_CHROME_PATH AVITO_CHROME_NO_SANDBOX=1

cd -- "$project_dir"
exec "$node_dir/node" run.mjs --config projects/avito-i164521558.json "$@"
