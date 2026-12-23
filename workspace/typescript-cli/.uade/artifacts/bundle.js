// src/parser.ts
function parseSpec(line) {
  const [name, version, arch = "arm64-v8a"] = line.trim().split("@");
  if (!name || !version) {
    throw new Error(`Invalid package spec: ${line}`);
  }
  const normalizedArch = arch === "x86_64" || arch === "noarch" ? arch : "arm64-v8a";
  return { name, version, arch: normalizedArch };
}

// src/index.ts
var rawList = [
  "gcc-arm64@12.2.0@arm64-v8a",
  "python3-core@3.11.2@arm64-v8a",
  "esbuild-mobile@0.25.0@arm64-v8a",
  "sqlite3-runtime@3.45.0@noarch"
];
var parsed = rawList.map(parseSpec);
console.log("Validated UADE Toolchain Specs:");
for (const pkg of parsed) {
  console.log(`  - ${pkg.name} v${pkg.version} [${pkg.arch}]`);
}
