#!/usr/bin/env bash
# Lints the merchant integration code in data/integrations and runs the Go version against the sandbox.
# Needs: node (deps installed, built), php, python3, go.
set -euo pipefail
cd "$(dirname "$0")/.."

echo "== TypeScript (node-express)"
npx tsc -p tsconfig.integrations.json

echo "== PHP (laravel, woocommerce)"
find data/integrations -name '*.php' -print0 | xargs -0 -n1 php -l >/dev/null

echo "== Python (django)"
python3 -m py_compile $(find data/integrations/django -name '*.py')
find data/integrations -name __pycache__ -type d -exec rm -rf {} +

echo "== Go (vet, gofmt, flow against the sandbox)"
tmp=$(mktemp -d)
cp -r data/integrations/go/pep "$tmp/"
cp test/integrations/go_flow_test.go "$tmp/pep/"
printf 'module example.com/shop\n\ngo 1.22\n' > "$tmp/go.mod"
test -z "$(gofmt -l data/integrations/go)" || { gofmt -l data/integrations/go; echo "gofmt needed"; exit 1; }
node dist/sandbox-cli.js --port 18787 > "$tmp/sandbox.log" 2>&1 &
sb=$!
trap 'kill $sb 2>/dev/null || true; rm -rf "$tmp"' EXIT
for _ in $(seq 1 50); do curl -s -o /dev/null http://127.0.0.1:18787/ && break; sleep 0.2; done
(cd "$tmp" && go vet ./... && SANDBOX_URL=http://127.0.0.1:18787 go test ./...)
echo "integrations OK"
