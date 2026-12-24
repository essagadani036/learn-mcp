#!/usr/bin/env bash
#
# The architecture check for Step 19.
#
# It searches src/ (and widgets/) for the few boundaries in ARCHITECTURE.md that
# a text search can prove, and fails, naming the rule, file and line, when one
# is crossed. CI runs it on every push.
#
# What it CANNOT catch, so do not treat a pass as proof:
#   - whether a transaction really sets the tenant before it runs a query
#     (it only sees that set_config stays in src/db.ts);
#   - whether a tool checks its scope, asks for confirmation before a
#     destructive write, or validates its input;
#   - data that travels through variables: a connection string read in one
#     module and passed to another;
#   - dynamic imports, require() of a computed name, or code built from strings;
#   - SQL built outside src/db.ts: a tool can still write a query with a
#     client it was handed;
#   - whether a rule is still the right rule. That is a review decision in
#     ARCHITECTURE.md, and a rule is never changed in the same commit as the
#     code it governs.
#
# The tenant-field rule for tool inputs needs a running server, so it lives in
# test/architecture.test.ts (which CI also runs), not here.
#
# Usage: bash scripts/check-architecture.sh   (from the step folder or CI)

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR/.." || exit 1

failures=0

ok() {
  echo "ok   $1"
}

fail() {
  echo "FAIL $1: $2"
  failures=$((failures + 1))
}

# grep wrapper: prints matches. Returns 2 (after saying why) on a real search
# error, such as a missing path, so the caller fails instead of passing
# silently. No match is success with empty output.
search() {
  local pattern=$1 path=$2
  local out status=0
  out=$(grep -rnE -- "$pattern" "$path") || status=$?
  if [ "$status" -gt 1 ]; then
    echo "grep failed on $path (exit $status)" >&2
    return 2
  fi
  printf '%s\n' "$out"
  return 0
}

# Rule: only src/db.ts imports the pg driver at runtime (a type-only import is
# fine: it disappears at build time).
rule_driver_import() {
  local rule="driver-import" out line status failed=0
  out=$(search \
    '^[[:space:]]*import[[:space:]]+\{[^}]*\}[[:space:]]+from[[:space:]]+"pg"|(require|import)\([[:space:]]*["'"'"']pg["'"'"']\)' \
    src)
  status=$?
  if [ "$status" -eq 2 ]; then
    fail "$rule" "the search failed on src; fix the check, do not ignore it"
    return 1
  fi
  while IFS= read -r line; do
    [ -z "$line" ] && continue
    case "$line" in
      src/db.ts:*) ;;
      *) fail "$rule" "$line (only src/db.ts may import pg)"; failed=1 ;;
    esac
  done <<< "$out"
  [ "$failed" -eq 0 ] && ok "$rule"
}

# Rule: only src/db.ts opens a transaction or sets the tenant.
rule_tenant_setting() {
  local rule="tenant-setting" out line status failed=0
  out=$(search \
    'set_config\(["'"'"']app\.tenant_id|query\(["'"'"'](begin|commit|rollback)["'"'"']\)' \
    src)
  status=$?
  if [ "$status" -eq 2 ]; then
    fail "$rule" "the search failed on src; fix the check, do not ignore it"
    return 1
  fi
  while IFS= read -r line; do
    [ -z "$line" ] && continue
    case "$line" in
      src/db.ts:*) ;;
      *) fail "$rule" "$line (only src/db.ts may start a transaction or set the tenant)"; failed=1 ;;
    esac
  done <<< "$out"
  [ "$failed" -eq 0 ] && ok "$rule"
}

# Rule: the caller's company is resolved in one place, called from the Worker's
# request entry only.
rule_tenant_resolution() {
  local rule="tenant-resolution" out line status failed=0
  out=$(search 'resolveTenant\(' src)
  status=$?
  if [ "$status" -eq 2 ]; then
    fail "$rule" "the search failed on src; fix the check, do not ignore it"
    return 1
  fi
  while IFS= read -r line; do
    [ -z "$line" ] && continue
    case "$line" in
      src/tenant.ts:* | src/index.ts:*) ;;
      *) fail "$rule" "$line (only src/index.ts may resolve a tenant)"; failed=1 ;;
    esac
  done <<< "$out"
  [ "$failed" -eq 0 ] && ok "$rule"
}

# Rule: every KV key and Durable Object name is built from the company, by the
# tenant helpers (or with an explicit org: prefix).
rule_company_scoped_state() {
  local rule="company-scoped-state" file failed=0 files status=0
  files=$(grep -rlE -- 'env\.CACHE\.|idFromName\(' src) || status=$?
  if [ "$status" -gt 1 ]; then
    fail "$rule" "the search failed on src (grep exit $status)"
    return 1
  fi
  for file in $files; do
    if ! grep -qE 'tenantKey\(|tenantObjectName\(|org:\$\{' "$file"; then
      fail "$rule" "$file touches KV or a Durable Object without a company-scoped key"
      failed=1
    fi
  done
  [ "$failed" -eq 0 ] && ok "$rule"
}

# Rule: a widget is client-side only, so it never imports server code.
rule_widgets_are_client_only() {
  local rule="widgets-client-only" out line status failed=0
  if [ ! -d widgets ]; then
    fail "$rule" "the widgets/ folder is missing; the check cannot run"
    return 1
  fi
  out=$(search \
    'from[[:space:]]+["'"'"'](\.\./src|cloudflare:workers|agents|@modelcontextprotocol/server)' \
    widgets)
  status=$?
  if [ "$status" -eq 2 ]; then
    fail "$rule" "the search failed on widgets; fix the check, do not ignore it"
    return 1
  fi
  while IFS= read -r line; do
    [ -z "$line" ] && continue
    fail "$rule" "$line (a widget must not import server code)"
    failed=1
  done <<< "$out"
  [ "$failed" -eq 0 ] && ok "$rule"
}

# Rule: auth is built in src/auth.ts and wired in src/index.ts, nowhere else.
rule_auth_boundary() {
  local rule="auth-boundary" out line status failed=0
  out=$(search 'createAuth\(|requireMcpAuth\(' src)
  status=$?
  if [ "$status" -eq 2 ]; then
    fail "$rule" "the search failed on src; fix the check, do not ignore it"
    return 1
  fi
  while IFS= read -r line; do
    [ -z "$line" ] && continue
    case "$line" in
      src/auth.ts:* | src/index.ts:*) ;;
      *) fail "$rule" "$line (only src/auth.ts and src/index.ts may touch auth)"; failed=1 ;;
    esac
  done <<< "$out"
  [ "$failed" -eq 0 ] && ok "$rule"
}

# Rule: the owner connection is for migrations and scripts, never for a tool.
rule_owner_connection() {
  local rule="owner-connection" out line status failed=0
  out=$(search 'withOwnerDatabase\(' src)
  status=$?
  if [ "$status" -eq 2 ]; then
    fail "$rule" "the search failed on src; fix the check, do not ignore it"
    return 1
  fi
  while IFS= read -r line; do
    [ -z "$line" ] && continue
    case "$line" in
      src/db.ts:*) ;;
      *) fail "$rule" "$line (a request must use forTenant, not the owner connection)"; failed=1 ;;
    esac
  done <<< "$out"
  [ "$failed" -eq 0 ] && ok "$rule"
}

echo "Architecture check (Step 19)"

if [ ! -d src ]; then
  fail "setup" "the src/ folder is missing; run this from the step folder"
  echo ""
  echo "Architecture check failed: $failures problem(s)."
  exit 1
fi

rule_driver_import
rule_tenant_setting
rule_tenant_resolution
rule_company_scoped_state
rule_widgets_are_client_only
rule_auth_boundary
rule_owner_connection

echo ""
if [ "$failures" -gt 0 ]; then
  echo "Architecture check failed: $failures problem(s). See ARCHITECTURE.md for each rule."
  exit 1
fi
echo "Architecture check passed."
