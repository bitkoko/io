#!/usr/bin/env bash
# Writes every dependency of the Bins program and client with its version and license:
#   licenses/rust-crates.tsv   crate, version, license, scope
#   licenses/npm-packages.tsv  package, version, license, scope
# Rust scope: "program" for normal dependencies on any target (a superset of what the on-chain
# build links), "tests/build" for dev and build dependencies only. npm scope: "runtime" for
# packages reachable from `dependencies`, "dev" otherwise. A crate that names a license file
# instead of an SPDX id is reported by that file's title. Reads only local files; needs the
# client's node_modules installed (npm ci in client/).
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p licenses

normal=$(mktemp) all=$(mktemp) meta=$(mktemp)
trap 'rm -f "$normal" "$all" "$meta"' EXIT
tree() { cargo tree -p bitkoko_bins --target all --prefix none --format '{p}' -e "$1" | sed 's/ (\*)//; s/ (proc-macro)//; s/ (\/.*)//' | sort -u; }
tree normal > "$normal"
tree normal,dev,build > "$all"
cargo metadata --format-version 1 --locked > "$meta"
python3 - "$normal" "$all" "$meta" <<'PY'
import json, os, sys
normal = set(open(sys.argv[1]).read().split("\n"))
wanted = [line for line in open(sys.argv[2]).read().split("\n") if line]
packages = {f"{p['name']} v{p['version']}": p for p in json.load(open(sys.argv[3]))["packages"]}
rows = []
for key in wanted:
    p = packages.get(key)
    if p is None or p["source"] is None:
        continue  # the program itself
    license = p["license"]
    if not license and p.get("license_file"):
        path = os.path.join(os.path.dirname(p["manifest_path"]), p["license_file"])
        title = next(line.strip() for line in open(path, encoding="utf-8") if line.strip())
        license = f"license file: {title}"
    rows.append((p["name"], p["version"], license or "NONE STATED", "program" if key in normal else "tests/build"))
with open("licenses/rust-crates.tsv", "w") as out:
    out.write("crate\tversion\tlicense\tscope\n")
    out.writelines("\t".join(row) + "\n" for row in rows)
print(f"rust: {len(rows)} crates, {sum(row[3] == 'program' for row in rows)} in program scope")
PY

(cd client && node --input-type=module -e '
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
const runtime = new Set();
const visit = (deps) => Object.entries(deps ?? {}).forEach(([n, d]) => { runtime.add(`${n}@${d.version}`); visit(d.dependencies); });
visit(JSON.parse(execSync("npm ls --all --omit=dev --json", { encoding: "utf8" })).dependencies);
const rows = new Map();
const walk = (dir) => {
  if (!fs.existsSync(dir)) return;
  for (const n of fs.readdirSync(dir)) {
    if (n.startsWith(".")) continue;
    const p = path.join(dir, n);
    if (n.startsWith("@")) { walk(p); continue; }
    const pj = path.join(p, "package.json");
    if (fs.existsSync(pj)) {
      const j = JSON.parse(fs.readFileSync(pj, "utf8"));
      let l = typeof j.license === "object" ? j.license?.type : j.license;
      if (!l && Array.isArray(j.licenses)) l = j.licenses.map((x) => x.type ?? x).join(" OR ");
      const file = ["LICENSE", "LICENSE.md", "LICENSE.txt"].map((f) => path.join(p, f)).find((f) => fs.existsSync(f));
      if (!l && file) {
        const text = fs.readFileSync(file, "utf8");
        l = text.includes("released into the public domain") ? "license file: public domain (Unlicense text)" : "license file: see package";
      }
      const key = `${j.name}@${j.version}`;
      rows.set(key, [j.name, j.version, l ?? "NONE STATED", runtime.has(key) ? "runtime" : "dev"]);
    }
    walk(path.join(p, "node_modules"));
  }
};
walk("node_modules");
const sorted = [...rows.values()].sort((a, b) => (a[0] + a[1]).localeCompare(b[0] + b[1]));
fs.writeFileSync("../licenses/npm-packages.tsv", "package\tversion\tlicense\tscope\n" + sorted.map((r) => r.join("\t")).join("\n") + "\n");
console.log(`npm: ${sorted.length} packages, ${sorted.filter((r) => r[3] === "runtime").length} runtime`);
')

echo "licenses by count (program-scope crates, then runtime npm packages):"
awk -F'\t' 'NR > 1 && $4 == "program" { c[$3]++ } END { for (l in c) printf "  %4d  %s\n", c[l], l }' licenses/rust-crates.tsv | sort -rn
awk -F'\t' 'NR > 1 && $4 == "runtime" { c[$3]++ } END { for (l in c) printf "  %4d  %s\n", c[l], l }' licenses/npm-packages.tsv | sort -rn
