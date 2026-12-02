#!/usr/bin/env bash
# Build, verify, checksum, and upload Node.js SDK release assets to a GitHub release.
#
# Expected assets (matching existing godellabs-ai/ggate-node releases):
#   - ggate-sdk-<version>.tgz
#   - SHA256SUMS
set -euo pipefail

CALLER_PWD="$(pwd)"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEFAULT_REPO="godellabs-ai/ggate-node"

STAGE_DIR=""
TEST_GGATE_HOME=""

cleanup() {
  if [ -n "$STAGE_DIR" ] && [ -d "$STAGE_DIR" ]; then
    rm -rf "$STAGE_DIR"
  fi
  if [ -n "$TEST_GGATE_HOME" ] && [ -d "$TEST_GGATE_HOME" ]; then
    rm -rf "$TEST_GGATE_HOME"
  fi
}
trap cleanup EXIT

log() {
  printf '==> %s\n' "$*"
}

warn() {
  printf 'WARNING: %s\n' "$*" >&2
}

die() {
  printf 'ERROR: %s\n' "$*" >&2
  exit 1
}

usage() {
  cat <<'EOF'
Usage: scripts/release-assets.sh [options] <release-tag>

Build the @ggate/sdk tarball, verify embedded versions and SHA256SUMS,
and upload the assets to a GitHub release.

Arguments:
  <release-tag>          Release tag or version (e.g. v0.5.0 or 0.5.0; normalized to v<version>)

Options:
  --repo OWNER/REPO      GitHub repository (default: inferred from origin, else godellabs-ai/ggate-node)
  --out-dir DIR          Copy generated assets and SHA256SUMS into DIR
  --build-only           Build and verify assets locally without uploading (default --out-dir: dist/release-<tag>)
  --dry-run              Run tests, build, verify, and print planned GitHub upload without modifying GitHub
  --skip-tests           Skip npm test validation before packaging
  --create               Create the GitHub release if it does not already exist
  --draft                When used with --create, create the release as a draft
  --prerelease           When used with --create, mark the release as a prerelease
  --target REF           When used with --create, target commit/branch for the release tag
  --title TITLE          When used with --create, release title (default: <release-tag>)
  --notes TEXT           When used with --create, release body text
  --notes-file PATH      When used with --create, read release body from PATH
  --generate-notes       When used with --create, auto-generate release notes (default if no notes given)
  -h, --help             Show this help message
EOF
}

resolve_caller_path() {
  local p="$1"
  if [[ "$p" = /* ]]; then
    printf '%s\n' "$p"
  else
    printf '%s/%s\n' "$CALLER_PWD" "$p"
  fi
}

infer_repo() {
  local url
  url="$(git -C "$ROOT" remote get-url origin 2>/dev/null || true)"
  url="${url%/}"
  url="${url%.git}"
  if [[ "$url" =~ github\.com[:/]([^/]+/[^/]+)$ ]]; then
    printf '%s\n' "${BASH_REMATCH[1]}"
  else
    printf '%s\n' "$DEFAULT_REPO"
  fi
}

sha256_entries() {
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$@"
  elif command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$@"
  else
    die "neither shasum nor sha256sum is installed"
  fi
}

sha256_verify() {
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 -c "$1"
  elif command -v sha256sum >/dev/null 2>&1; then
    sha256sum -c "$1"
  else
    die "neither shasum nor sha256sum is installed"
  fi
}

check_source_versions() {
  local expected_version="$1"

  node - "$ROOT" "$expected_version" <<'NODE'
const fs = require("node:fs");
const path = require("node:path");

const [root, expected] = process.argv.slice(2);
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const lock = JSON.parse(fs.readFileSync(path.join(root, "package-lock.json"), "utf8"));
const eventTs = fs.readFileSync(path.join(root, "src/core/event.ts"), "utf8");

const match = eventTs.match(/export\s+const\s+SDK_VERSION\s*=\s*"([^"]+)"/);
const eventVersion = match ? match[1] : null;
const lockRootVersion = lock.packages && lock.packages[""] ? lock.packages[""].version : null;

const errors = [];
if (pkg.name !== "@ggate/sdk") {
  errors.push(`package.json name is ${JSON.stringify(pkg.name)}, expected "@ggate/sdk"`);
}
if (pkg.version !== expected) {
  errors.push(`package.json version is ${JSON.stringify(pkg.version)}, expected ${JSON.stringify(expected)}`);
}
if (lock.version !== expected) {
  errors.push(`package-lock.json version is ${JSON.stringify(lock.version)}, expected ${JSON.stringify(expected)}`);
}
if (lockRootVersion !== expected) {
  errors.push(
    `package-lock.json packages[""].version is ${JSON.stringify(lockRootVersion)}, expected ${JSON.stringify(expected)}`
  );
}
if (eventVersion !== expected) {
  errors.push(`src/core/event.ts SDK_VERSION is ${JSON.stringify(eventVersion)}, expected ${JSON.stringify(expected)}`);
}

if (errors.length > 0) {
  console.error("ERROR: version mismatch:\n  - " + errors.join("\n  - "));
  process.exit(1);
}
NODE
}

build_project() {
  log "Compiling TypeScript output"
  rm -rf \
    "$ROOT/dist/adapters" \
    "$ROOT/dist/core" \
    "$ROOT/dist/tests" \
    "$ROOT/dist/index.js" \
    "$ROOT/dist/index.d.ts"
  (cd "$ROOT" && npm run build)
}

run_tests() {
  TEST_GGATE_HOME="$(mktemp -d "${TMPDIR:-/tmp}/ggate-node-test-home-XXXXXX")"
  log "Running node test suite"
  (
    cd "$ROOT"
    unset GGATE_CONFIG GGATE_CONSOLE_URL GGATE_API_KEY
    GGATE_HOME="$TEST_GGATE_HOME" npm test
  )
}

pack_tarball() {
  local stage_dir="$1"
  log "Packing npm tarball into staging directory"
  (cd "$ROOT" && npm pack --pack-destination "$stage_dir")
}

verify_tarball() {
  local stage_dir="$1"
  local expected_version="$2"
  local tgz_name="$3"
  local tgz_path="$stage_dir/$tgz_name"

  log "Verifying tarball contents and embedded versions"
  node - "$stage_dir" "$tgz_name" "$expected_version" <<'NODE'
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const [stageDir, tgzName, expected] = process.argv.slice(2);
const entries = fs.readdirSync(stageDir).sort();
if (entries.length !== 1 || entries[0] !== tgzName) {
  console.error(`ERROR: unexpected build output in ${stageDir}: ${JSON.stringify(entries)}`);
  process.exit(1);
}

const tgzPath = path.join(stageDir, tgzName);
const listing = execFileSync("tar", ["-tzf", tgzPath], { encoding: "utf8" })
  .split("\n")
  .map((s) => s.trim())
  .filter(Boolean);

for (const required of [
  "package/package.json",
  "package/README.md",
  "package/LICENSE",
  "package/dist/index.js",
  "package/dist/index.d.ts",
  "package/dist/core/event.js",
]) {
  if (!listing.includes(required)) {
    console.error(`ERROR: ${tgzName} is missing ${required}`);
    process.exit(1);
  }
}

if (listing.some((entry) => entry.startsWith("package/dist/tests/"))) {
  console.error(`ERROR: ${tgzName} unexpectedly includes test artifacts under package/dist/tests/`);
  process.exit(1);
}

const packedPkg = JSON.parse(
  execFileSync("tar", ["-xOzf", tgzPath, "package/package.json"], { encoding: "utf8" })
);
if (packedPkg.name !== "@ggate/sdk" || packedPkg.version !== expected) {
  console.error(
    `ERROR: packed package.json has ${packedPkg.name}@${packedPkg.version}, expected @ggate/sdk@${expected}`
  );
  process.exit(1);
}

const packedEventJs = execFileSync("tar", ["-xOzf", tgzPath, "package/dist/core/event.js"], {
  encoding: "utf8",
});
const m = packedEventJs.match(/SDK_VERSION\s*=\s*"([^"]+)"/);
if (!m || m[1] !== expected) {
  console.error(
    `ERROR: packed dist/core/event.js SDK_VERSION is ${JSON.stringify(m ? m[1] : null)}, expected ${JSON.stringify(expected)}`
  );
  process.exit(1);
}
NODE
}

main() {
  local raw_tag=""
  local repo=""
  local out_dir=""
  local skip_tests=0
  local build_only=0
  local dry_run=0
  local create_release=0
  local draft=0
  local prerelease=0
  local target=""
  local title=""
  local notes=""
  local has_notes=0
  local notes_file=""

  while [ "$#" -gt 0 ]; do
    case "$1" in
      --repo)
        [ "$#" -ge 2 ] || die "--repo requires a value"
        repo="$2"
        shift 2
        ;;
      --out-dir)
        [ "$#" -ge 2 ] || die "--out-dir requires a value"
        out_dir="$(resolve_caller_path "$2")"
        shift 2
        ;;
      --skip-tests)
        skip_tests=1
        shift
        ;;
      --build-only)
        build_only=1
        shift
        ;;
      --dry-run)
        dry_run=1
        shift
        ;;
      --create)
        create_release=1
        shift
        ;;
      --draft)
        draft=1
        shift
        ;;
      --prerelease)
        prerelease=1
        shift
        ;;
      --target)
        [ "$#" -ge 2 ] || die "--target requires a value"
        target="$2"
        shift 2
        ;;
      --title)
        [ "$#" -ge 2 ] || die "--title requires a value"
        title="$2"
        shift 2
        ;;
      --notes)
        [ "$#" -ge 2 ] || die "--notes requires a value"
        notes="$2"
        has_notes=1
        shift 2
        ;;
      --notes-file)
        [ "$#" -ge 2 ] || die "--notes-file requires a value"
        notes_file="$(resolve_caller_path "$2")"
        [ -f "$notes_file" ] || die "notes file not found: $notes_file"
        shift 2
        ;;
      --generate-notes)
        shift
        ;;
      -h|--help)
        usage
        exit 0
        ;;
      -*)
        die "unknown option: $1 (see --help)"
        ;;
      *)
        [ -z "$raw_tag" ] || die "unexpected extra argument: $1"
        raw_tag="$1"
        shift
        ;;
    esac
  done

  [ -n "$raw_tag" ] || {
    usage >&2
    exit 2
  }

  local version tag
  if [[ "$raw_tag" =~ ^v?([0-9]+\.[0-9]+\.[0-9]+([.-]?[0-9A-Za-z.-]+)?)$ ]]; then
    version="${BASH_REMATCH[1]}"
    tag="v${version}"
  else
    die "invalid release tag '$raw_tag' (expected e.g. v0.5.0 or 0.5.0)"
  fi

  command -v node >/dev/null 2>&1 || die "node is required"
  command -v npm >/dev/null 2>&1 || die "npm is required"
  command -v tar >/dev/null 2>&1 || die "tar is required"

  if [ -z "$repo" ]; then
    repo="$(infer_repo)"
  fi

  if [ -n "$(git -C "$ROOT" status --porcelain 2>/dev/null || true)" ]; then
    warn "git working tree has uncommitted changes"
  fi

  log "Checking repository version matches $version ($tag)"
  check_source_versions "$version"

  [ -d "$ROOT/node_modules" ] || die "node_modules is missing; run 'npm ci' or 'npm install' first"

  build_project
  if [ "$skip_tests" -eq 0 ]; then
    run_tests
  else
    log "Skipping tests (--skip-tests)"
  fi

  STAGE_DIR="$(mktemp -d "${TMPDIR:-/tmp}/ggate-node-release-XXXXXX")"
  pack_tarball "$STAGE_DIR"

  local tgz_name="ggate-sdk-${version}.tgz"
  verify_tarball "$STAGE_DIR" "$version" "$tgz_name"

  log "Generating and verifying SHA256SUMS"
  (
    cd "$STAGE_DIR"
    LC_ALL=C sha256_entries "$tgz_name" > SHA256SUMS
    sha256_verify SHA256SUMS
  )

  local assets=(
    "$STAGE_DIR/$tgz_name"
    "$STAGE_DIR/SHA256SUMS"
  )

  if [ "$build_only" -eq 1 ] && [ -z "$out_dir" ]; then
    out_dir="$ROOT/dist/release-$tag"
  fi

  if [ -n "$out_dir" ]; then
    mkdir -p "$out_dir"
    cp "${assets[@]}" "$out_dir/"
    log "Copied assets to $out_dir"
  fi

  printf '\nPrepared release assets for %s (%s):\n' "$tag" "$repo"
  cat "$STAGE_DIR/SHA256SUMS"

  if [ "$build_only" -eq 1 ]; then
    log "Build-only mode complete"
    return 0
  fi

  if [ "$dry_run" -eq 1 ]; then
    if command -v gh >/dev/null 2>&1 && gh auth status >/dev/null 2>&1; then
      if gh release view "$tag" --repo "$repo" >/dev/null 2>&1; then
        log "DRY RUN: release '$tag' exists in '$repo'; would run:"
        printf '  gh release upload %q %q %q --repo %q --clobber\n' \
          "$tag" "$tgz_name" "SHA256SUMS" "$repo"
      elif [ "$create_release" -eq 1 ]; then
        log "DRY RUN: release '$tag' does not exist in '$repo'; would run:"
        printf '  gh release create %q %q %q --repo %q --title %q\n' \
          "$tag" "$tgz_name" "SHA256SUMS" "$repo" "${title:-$tag}"
      else
        warn "DRY RUN: release '$tag' was not found in '$repo' (create it first or pass --create)"
        printf '  gh release upload %q %q %q --repo %q --clobber\n' \
          "$tag" "$tgz_name" "SHA256SUMS" "$repo"
      fi
    else
      log "DRY RUN: gh CLI unavailable or unauthenticated; planned upload:"
      printf '  gh release upload %q %q %q --repo %q --clobber\n' \
        "$tag" "$tgz_name" "SHA256SUMS" "$repo"
    fi
    return 0
  fi

  command -v gh >/dev/null 2>&1 || die "gh CLI is required to upload release assets"
  gh auth status >/dev/null 2>&1 || die "gh CLI is not authenticated (run 'gh auth login' or set GITHUB_TOKEN)"

  local release_check release_rc
  set +e
  release_check="$(gh release view "$tag" --repo "$repo" --json url,isDraft 2>&1)"
  release_rc=$?
  set -e

  if [ "$release_rc" -eq 0 ]; then
    log "Uploading assets to existing release $tag in $repo"
    gh release upload "$tag" "${assets[@]}" --repo "$repo" --clobber
  elif [[ "$release_check" == *"release not found"* ]]; then
    if [ "$create_release" -ne 1 ]; then
      die "release '$tag' does not exist in '$repo'. Create it on GitHub first, or re-run with --create."
    fi
    local create_args=("$tag" --repo "$repo" --title "${title:-$tag}")
    [ "$draft" -eq 1 ] && create_args+=(--draft)
    [ "$prerelease" -eq 1 ] && create_args+=(--prerelease)
    [ -n "$target" ] && create_args+=(--target "$target")
    if [ -n "$notes_file" ]; then
      create_args+=(--notes-file "$notes_file")
    elif [ "$has_notes" -eq 1 ]; then
      create_args+=(--notes "$notes")
    else
      create_args+=(--generate-notes)
    fi
    log "Creating release $tag in $repo and uploading assets"
    gh release create "${create_args[@]}" "${assets[@]}"
  else
    die "failed to query release '$tag' in '$repo': $release_check"
  fi

  log "Uploaded assets to https://github.com/$repo/releases/tag/$tag"
}

main "$@"
