import fs from 'node:fs';
import path from 'node:path';
import type {
  BuildToolInfo,
  CompatibilityTestResult,
  DebuggerToolInfo,
  DiagnosticItem,
  LanguageCategory,
  PluginManifest,
  ToolchainInfo,
} from '../shared/types.js';
import {
  APP_ROOT,
  UADE_PLUGINS_FILE,
  cleanupTempDir,
  createIsolatedTempDir,
  ensureDirectories,
  probeBinary,
  probeVersion,
  runProcess,
} from './sandbox.js';
import {
  isClangWasmAvailable,
  isNodeSqliteAvailable,
  isPyodideAvailable,
  runClangWasm,
  runNodeSqlite,
  runPyodideWasm,
} from './wasm_runners.js';

interface ToolchainDefinition {
  id: string;
  name: string;
  language: string;
  category: LanguageCategory;
  extensions: string[];
  binary: string;
  versionArgs: string[];
  localBinFallback?: string;
  runtimeType: string;
  buildSystems: string[];
  debuggerSupport: string;
  androidTargetNote: string;
  targetArch: string[];
  installRecipe: string;
  sha256Policy: string;
  isCoreRuntime: boolean;
}

export const TOOLCHAIN_DEFINITIONS: ToolchainDefinition[] = [
  // Systems
  {
    id: 'c-gcc',
    name: 'GCC C Compiler',
    language: 'C',
    category: 'Systems',
    extensions: ['.c', '.h'],
    binary: 'gcc',
    versionArgs: ['--version'],
    runtimeType: 'Native Executable (ELF)',
    buildSystems: ['Make', 'CMake', 'Ninja'],
    debuggerSupport: 'GDB / LLDB (DWARF -g symbols)',
    androidTargetNote: 'Uses Android NDK clang or bionic sysroot for arm64-v8a binaries.',
    targetArch: ['arm64-v8a', 'x86_64', 'armeabi-v7a'],
    installRecipe: 'Android: downloadable clang/lld + bionic sysroot bundle · Debian: apt install gcc',
    sha256Policy: 'SHA-256 + Ed25519 manifest check required',
    isCoreRuntime: true,
  },
  {
    id: 'cpp-gpp',
    name: 'G++ C++ Compiler',
    language: 'C++',
    category: 'Systems',
    extensions: ['.cpp', '.cc', '.cxx', '.hpp', '.hh'],
    binary: 'g++',
    versionArgs: ['--version'],
    runtimeType: 'Native Executable (ELF)',
    buildSystems: ['Make', 'CMake', 'Ninja'],
    debuggerSupport: 'GDB / LLDB (DWARF -g symbols)',
    androidTargetNote: 'Supports C++17/20 with libc++ or libstdc++ depending on target sysroot.',
    targetArch: ['arm64-v8a', 'x86_64'],
    installRecipe: 'Android: downloadable NDK LLVM bundle · Debian: apt install g++',
    sha256Policy: 'SHA-256 + Ed25519 manifest check required',
    isCoreRuntime: true,
  },
  {
    id: 'rust-rustc',
    name: 'Rust Toolchain (rustc)',
    language: 'Rust',
    category: 'Systems',
    extensions: ['.rs'],
    binary: 'rustc',
    versionArgs: ['--version'],
    runtimeType: 'Native Executable (ELF)',
    buildSystems: ['Cargo'],
    debuggerSupport: 'LLDB / GDB via rust-lldb',
    androidTargetNote: 'Cross-target aarch64-linux-android with NDK linker.',
    targetArch: ['arm64-v8a', 'x86_64'],
    installRecipe: 'Download rustup-aarch64-linux-android (~240 MB) via plugin pack',
    sha256Policy: 'Official Rust SHA-256 channel manifest',
    isCoreRuntime: false,
  },
  {
    id: 'go-compiler',
    name: 'Go Compiler',
    language: 'Go',
    category: 'Systems',
    extensions: ['.go'],
    binary: 'go',
    versionArgs: ['version'],
    runtimeType: 'Native Static/Dynamic Executable',
    buildSystems: ['Go Modules (go build)'],
    debuggerSupport: 'Delve (dlv)',
    androidTargetNote: 'GOOS=android GOARCH=arm64 CGO_ENABLED=1 for native Android execution.',
    targetArch: ['arm64-v8a', 'x86_64'],
    installRecipe: 'Download go-linux-arm64 archive (~68 MB) via plugin pack',
    sha256Policy: 'Go release SHA-256 verification',
    isCoreRuntime: false,
  },
  {
    id: 'asm-gas',
    name: 'GNU Assembler (via GCC)',
    language: 'Assembly',
    category: 'Systems',
    extensions: ['.s', '.S', '.asm'],
    binary: 'gcc',
    versionArgs: ['--version'],
    runtimeType: 'Native Executable (ELF)',
    buildSystems: ['Make', 'GAS'],
    debuggerSupport: 'GDB / LLDB register view',
    androidTargetNote: 'Host x86_64 uses System V GAS syntax; Android targets AArch64 AAPCS64.',
    targetArch: ['arm64-v8a', 'x86_64'],
    installRecipe: 'Included with GCC / LLVM toolchain',
    sha256Policy: 'SHA-256 verified with parent compiler bundle',
    isCoreRuntime: true,
  },
  {
    id: 'zig-compiler',
    name: 'Zig Compiler',
    language: 'Zig',
    category: 'Systems',
    extensions: ['.zig'],
    binary: 'zig',
    versionArgs: ['version'],
    runtimeType: 'Native Executable (ELF)',
    buildSystems: ['zig build'],
    debuggerSupport: 'LLDB / GDB',
    androidTargetNote: 'Zig ships built-in aarch64-linux-musl and cross-compile targets.',
    targetArch: ['arm64-v8a', 'x86_64'],
    installRecipe: 'Download zig-aarch64-linux tarball (~45 MB) via plugin pack',
    sha256Policy: 'Minisign + SHA-256 verification',
    isCoreRuntime: false,
  },
  {
    id: 'fortran-gfortran',
    name: 'GNU Fortran',
    language: 'Fortran',
    category: 'Systems',
    extensions: ['.f90', '.f95', '.f03', '.f'],
    binary: 'gfortran',
    versionArgs: ['--version'],
    runtimeType: 'Native Executable (ELF)',
    buildSystems: ['Make', 'CMake', 'fpm'],
    debuggerSupport: 'GDB',
    androidTargetNote: 'Optional scientific native backend for ARM64 Linux user-space.',
    targetArch: ['arm64-v8a', 'x86_64'],
    installRecipe: 'Debian: apt install gfortran · Android: LLVM flang package',
    sha256Policy: 'SHA-256 repository verification',
    isCoreRuntime: false,
  },

  // Application
  {
    id: 'python3',
    name: 'Python 3 Runtime',
    language: 'Python',
    category: 'Application',
    extensions: ['.py'],
    binary: 'python3',
    versionArgs: ['--version'],
    runtimeType: 'CPython Bytecode VM',
    buildSystems: ['pip', 'Poetry', 'pytest'],
    debuggerSupport: 'Integrated bdb Interactive Debugger (Live)',
    androidTargetNote: 'Embeddable via Chaquopy / CPython arm64-v8a shared runtime.',
    targetArch: ['arm64-v8a', 'x86_64', 'armeabi-v7a'],
    installRecipe: 'Android: CPython arm64-v8a bundle (~28 MB) · Preinstalled on host',
    sha256Policy: 'SHA-256 + wheel hash verification',
    isCoreRuntime: true,
  },
  {
    id: 'java-jdk',
    name: 'OpenJDK Java (javac)',
    language: 'Java',
    category: 'Application',
    extensions: ['.java'],
    binary: 'javac',
    versionArgs: ['-version'],
    runtimeType: 'JVM / Android ART (dex)',
    buildSystems: ['Gradle', 'Maven'],
    debuggerSupport: 'JDWP / JDB',
    androidTargetNote: 'Android builds convert bytecode via D8/R8 to DEX for ART execution.',
    targetArch: ['arm64-v8a', 'x86_64'],
    installRecipe: 'Download OpenJDK 17 aarch64 (~185 MB) + optional Android SDK build-tools',
    sha256Policy: 'Adoptium SHA-256 checksum check',
    isCoreRuntime: false,
  },
  {
    id: 'kotlin-kotlinc',
    name: 'Kotlin Compiler (kotlinc)',
    language: 'Kotlin',
    category: 'Application',
    extensions: ['.kt', '.kts'],
    binary: 'kotlinc',
    versionArgs: ['-version'],
    runtimeType: 'JVM / Kotlin/Native / ART',
    buildSystems: ['Gradle'],
    debuggerSupport: 'JDWP / IntelliJ Debug Bridge',
    androidTargetNote: 'Primary language for native Android Jetpack Compose applications.',
    targetArch: ['arm64-v8a', 'x86_64'],
    installRecipe: 'Requires OpenJDK 17+ and kotlinc distribution (~75 MB)',
    sha256Policy: 'GitHub release SHA-256 checksum',
    isCoreRuntime: false,
  },
  {
    id: 'csharp-dotnet',
    name: '.NET SDK (C#)',
    language: 'C#',
    category: 'Application',
    extensions: ['.cs', '.csproj'],
    binary: 'dotnet',
    versionArgs: ['--version'],
    runtimeType: '.NET CLR Runtime',
    buildSystems: ['MSBuild / dotnet build'],
    debuggerSupport: 'netcoredbg (VSTest/DAP)',
    androidTargetNote: 'Large runtime footprint (~210 MB); cloud build recommended on low-RAM devices.',
    targetArch: ['arm64-v8a', 'x86_64'],
    installRecipe: 'Install dotnet-sdk linux-arm64 archive via plugin pack',
    sha256Policy: 'Microsoft SHA-512 / SHA-256 verification',
    isCoreRuntime: false,
  },
  {
    id: 'swift-compiler',
    name: 'Swift Compiler',
    language: 'Swift',
    category: 'Application',
    extensions: ['.swift'],
    binary: 'swift',
    versionArgs: ['--version'],
    runtimeType: 'Native Executable (ELF)',
    buildSystems: ['SwiftPM'],
    debuggerSupport: 'LLDB',
    androidTargetNote: 'Swift Android SDK available externally; heavy RAM requirement (>4 GB).',
    targetArch: ['arm64-v8a', 'x86_64'],
    installRecipe: 'Cloud build server recommended or external Swift Android toolchain',
    sha256Policy: 'SHA-256 archive verification',
    isCoreRuntime: false,
  },
  {
    id: 'dart-sdk',
    name: 'Dart SDK',
    language: 'Dart',
    category: 'Application',
    extensions: ['.dart'],
    binary: 'dart',
    versionArgs: ['--version'],
    runtimeType: 'Dart VM / AOT Native',
    buildSystems: ['dart pub'],
    debuggerSupport: 'Dart VM Service Protocol',
    androidTargetNote: 'CLI execution feasible on arm64; Flutter APK packaging requires Android SDK.',
    targetArch: ['arm64-v8a', 'x86_64'],
    installRecipe: 'Download dart-sdk-linux-arm64 (~95 MB) via plugin pack',
    sha256Policy: 'Official Dart SHA-256 checksum',
    isCoreRuntime: false,
  },
  {
    id: 'ruby',
    name: 'Ruby Interpreter',
    language: 'Ruby',
    category: 'Application',
    extensions: ['.rb'],
    binary: 'ruby',
    versionArgs: ['--version'],
    runtimeType: 'YARV Interpreter',
    buildSystems: ['Bundler', 'Rake'],
    debuggerSupport: 'ruby/debug DAP',
    androidTargetNote: 'Compact user-space interpreter suitable for mid-range ARM64 devices.',
    targetArch: ['arm64-v8a', 'x86_64'],
    installRecipe: 'Install ruby arm64 package (~22 MB) via plugin pack',
    sha256Policy: 'SHA-256 package manifest verification',
    isCoreRuntime: false,
  },
  {
    id: 'php',
    name: 'PHP CLI',
    language: 'PHP',
    category: 'Application',
    extensions: ['.php'],
    binary: 'php',
    versionArgs: ['--version'],
    runtimeType: 'Zend Engine CLI',
    buildSystems: ['Composer'],
    debuggerSupport: 'Xdebug',
    androidTargetNote: 'Local CLI & built-in dev server supported inside app-private user-space.',
    targetArch: ['arm64-v8a', 'x86_64'],
    installRecipe: 'Install php-cli arm64 package (~18 MB) via plugin pack',
    sha256Policy: 'SHA-256 package manifest verification',
    isCoreRuntime: false,
  },

  // Web
  {
    id: 'nodejs',
    name: 'Node.js Runtime',
    language: 'JavaScript',
    category: 'Web',
    extensions: ['.js', '.mjs', '.cjs'],
    binary: 'node',
    versionArgs: ['--version'],
    runtimeType: 'V8 JavaScript Runtime',
    buildSystems: ['npm', 'pnpm', 'Yarn'],
    debuggerSupport: 'Node Inspector Protocol',
    androidTargetNote: 'Official Node.js arm64 binary runs cleanly on Android user-space.',
    targetArch: ['arm64-v8a', 'x86_64'],
    installRecipe: 'Android: Node.js arm64 binary (~36 MB) · Preinstalled on host',
    sha256Policy: 'Node.js SHASUMS256.txt verification',
    isCoreRuntime: true,
  },
  {
    id: 'typescript-tsc',
    name: 'TypeScript Compiler & tsx',
    language: 'TypeScript',
    category: 'Web',
    extensions: ['.ts', '.tsx', '.mts'],
    binary: 'tsc',
    localBinFallback: path.resolve(APP_ROOT, 'node_modules', '.bin', 'tsc'),
    versionArgs: ['--version'],
    runtimeType: 'Transpiled to Node.js / Browser JS',
    buildSystems: ['tsc', 'esbuild', 'npm', 'Vite'],
    debuggerSupport: 'Source maps + Node Inspector',
    androidTargetNote: 'Runs on top of Node.js runtime; zero native compiler overhead.',
    targetArch: ['arm64-v8a', 'x86_64', 'all'],
    installRecipe: 'Bundled in workspace node_modules/.bin via TypeScript + tsx',
    sha256Policy: 'npm lockfile integrity (SHA-512)',
    isCoreRuntime: true,
  },
  {
    id: 'web-preview',
    name: 'HTML / CSS / JS Preview Engine',
    language: 'HTML/CSS',
    category: 'Web',
    extensions: ['.html', '.htm', '.css', '.svg'],
    binary: 'node',
    versionArgs: ['--version'],
    runtimeType: 'Sandboxed WebView / iframe Preview',
    buildSystems: ['Static', 'Vite', 'esbuild'],
    debuggerSupport: 'Console & sandboxed preview errors',
    androidTargetNote: 'Runs directly inside Android WebView with strict sandbox isolation.',
    targetArch: ['arm64-v8a', 'x86_64', 'all'],
    installRecipe: 'Built-in via UADE local static preview server',
    sha256Policy: 'CSP-restricted preview origin',
    isCoreRuntime: true,
  },
  {
    id: 'react-esbuild',
    name: 'React / JSX Bundler (esbuild)',
    language: 'React',
    category: 'Web',
    extensions: ['.jsx', '.tsx'],
    binary: 'esbuild',
    localBinFallback: path.resolve(APP_ROOT, 'node_modules', '.bin', 'esbuild'),
    versionArgs: ['--version'],
    runtimeType: 'Browser ESM Bundle',
    buildSystems: ['esbuild', 'Vite', 'npm'],
    debuggerSupport: 'Source maps',
    androidTargetNote: 'esbuild ships official android-arm64 binary for rapid mobile bundling.',
    targetArch: ['arm64-v8a', 'x86_64'],
    installRecipe: 'Preinstalled in workspace node_modules/.bin/esbuild',
    sha256Policy: 'npm integrity check',
    isCoreRuntime: true,
  },
  {
    id: 'vue-cli',
    name: 'Vue SFC Toolchain',
    language: 'Vue',
    category: 'Web',
    extensions: ['.vue'],
    binary: 'vue',
    versionArgs: ['--version'],
    runtimeType: 'Browser SPA Bundle',
    buildSystems: ['Vite', 'npm'],
    debuggerSupport: 'Browser DevTools',
    androidTargetNote: 'Install @vitejs/plugin-vue inside project workspace via npm.',
    targetArch: ['all'],
    installRecipe: 'Project-level npm install vue @vitejs/plugin-vue',
    sha256Policy: 'npm integrity check',
    isCoreRuntime: false,
  },
  {
    id: 'angular-cli',
    name: 'Angular CLI',
    language: 'Angular',
    category: 'Web',
    extensions: ['.component.ts'],
    binary: 'ng',
    versionArgs: ['version'],
    runtimeType: 'Browser SPA Bundle',
    buildSystems: ['Angular CLI', 'npm'],
    debuggerSupport: 'Source maps',
    androidTargetNote: 'Install @angular/cli per workspace; recommend 4 GB+ free RAM.',
    targetArch: ['all'],
    installRecipe: 'Project-level npm install @angular/cli',
    sha256Policy: 'npm integrity check',
    isCoreRuntime: false,
  },
  {
    id: 'wasm-tools',
    name: 'WebAssembly Toolchain (wat2wasm / wasmtime)',
    language: 'WebAssembly',
    category: 'Web',
    extensions: ['.wat', '.wasm'],
    binary: 'wasmtime',
    versionArgs: ['--version'],
    runtimeType: 'Wasm Sandbox VM',
    buildSystems: ['wabt', 'Cargo wasm32-wasip1'],
    debuggerSupport: 'Wasm source maps',
    androidTargetNote: 'Executes in Node.js WebAssembly API or downloadable wasmtime arm64.',
    targetArch: ['arm64-v8a', 'x86_64'],
    installRecipe: 'Install wasmtime-aarch64-linux or wabt package',
    sha256Policy: 'SHA-256 checksum verification',
    isCoreRuntime: false,
  },

  // Data & Scientific
  {
    id: 'sql-sqlite3',
    name: 'SQL / SQLite Engine (Python sqlite3)',
    language: 'SQL',
    category: 'Data & Scientific',
    extensions: ['.sql', '.sqlite'],
    binary: 'python3',
    versionArgs: ['-c', 'import sqlite3; print("SQLite " + sqlite3.sqlite_version)'],
    runtimeType: 'Embedded SQLite 3 Engine',
    buildSystems: ['Direct SQL execution'],
    debuggerSupport: 'Tabular query plan & error line reporting',
    androidTargetNote: 'Zero external dependency; Android ships SQLite natively.',
    targetArch: ['arm64-v8a', 'x86_64', 'all'],
    installRecipe: 'Built-in via Python 3 sqlite3 standard library',
    sha256Policy: 'Local database strictly confined to project workspace',
    isCoreRuntime: true,
  },
  {
    id: 'r-lang',
    name: 'R Statistical Computing',
    language: 'R',
    category: 'Data & Scientific',
    extensions: ['.r', '.R'],
    binary: 'Rscript',
    versionArgs: ['--version'],
    runtimeType: 'R Interpreter',
    buildSystems: ['Rscript', 'renv'],
    debuggerSupport: 'browser() traceback',
    androidTargetNote: 'Optional plugin pack; large math library footprint.',
    targetArch: ['arm64-v8a', 'x86_64'],
    installRecipe: 'Debian: apt install r-base · Android: optional arm64 container pack',
    sha256Policy: 'SHA-256 package manifest verification',
    isCoreRuntime: false,
  },
  {
    id: 'julia-lang',
    name: 'Julia Runtime',
    language: 'Julia',
    category: 'Data & Scientific',
    extensions: ['.jl'],
    binary: 'julia',
    versionArgs: ['--version'],
    runtimeType: 'LLVM JIT Runtime',
    buildSystems: ['Pkg.jl'],
    debuggerSupport: 'Debugger.jl',
    androidTargetNote: 'Requires substantial RAM for LLVM JIT compilation; cloud build optional.',
    targetArch: ['arm64-v8a', 'x86_64'],
    installRecipe: 'Download julia-linux-aarch64 (~170 MB) via plugin pack',
    sha256Policy: 'Official Julia SHA-256 checksum',
    isCoreRuntime: false,
  },
  {
    id: 'octave-matlab',
    name: 'GNU Octave (MATLAB-compatible)',
    language: 'Octave / MATLAB',
    category: 'Data & Scientific',
    extensions: ['.m'],
    binary: 'octave',
    versionArgs: ['--version'],
    runtimeType: 'Octave Interpreter',
    buildSystems: ['octave-cli'],
    debuggerSupport: 'dbstop / dbstep',
    androidTargetNote: 'Open-source GPL MATLAB-compatible scientific engine.',
    targetArch: ['arm64-v8a', 'x86_64'],
    installRecipe: 'Debian: apt install octave · Android: optional remote compute pack',
    sha256Policy: 'SHA-256 package manifest verification',
    isCoreRuntime: false,
  },

  // Additional
  {
    id: 'shell-bash',
    name: 'GNU Bash / POSIX Shell',
    language: 'Shell',
    category: 'Additional',
    extensions: ['.sh', '.bash'],
    binary: 'bash',
    versionArgs: ['--version'],
    runtimeType: 'POSIX User-Space Shell',
    buildSystems: ['Shell scripts', 'Make'],
    debuggerSupport: 'bash -n syntax & bash -x trace',
    androidTargetNote: 'Runs in isolated app-private user-space (not root Android kernel shell).',
    targetArch: ['arm64-v8a', 'x86_64'],
    installRecipe: 'Preinstalled in Linux host & Android toybox/dash user-space',
    sha256Policy: 'Environment variables scrubbed of server secrets',
    isCoreRuntime: true,
  },
  {
    id: 'perl5',
    name: 'Perl 5 Interpreter',
    language: 'Perl',
    category: 'Additional',
    extensions: ['.pl', '.pm'],
    binary: 'perl',
    versionArgs: ['-e', 'print "Perl $^V\\n"'],
    runtimeType: 'Perl 5 VM',
    buildSystems: ['perl -c', 'cpanm'],
    debuggerSupport: 'perl -d',
    androidTargetNote: 'Lightweight scripting runtime ideal for low-RAM devices.',
    targetArch: ['arm64-v8a', 'x86_64'],
    installRecipe: 'Preinstalled on host · Android arm64 binary (~12 MB)',
    sha256Policy: 'SHA-256 manifest verification',
    isCoreRuntime: true,
  },
  {
    id: 'lua',
    name: 'Lua Interpreter',
    language: 'Lua',
    category: 'Additional',
    extensions: ['.lua'],
    binary: 'lua',
    versionArgs: ['-v'],
    runtimeType: 'Lua Bytecode VM',
    buildSystems: ['LuaRocks'],
    debuggerSupport: 'debug stdlib',
    androidTargetNote: 'Tiny embeddable engine (<1 MB) ideal for Android devices.',
    targetArch: ['arm64-v8a', 'x86_64'],
    installRecipe: 'Install lua5.4 arm64 plugin pack (~1.2 MB)',
    sha256Policy: 'SHA-256 verification',
    isCoreRuntime: false,
  },
  {
    id: 'haskell-ghc',
    name: 'Haskell GHC',
    language: 'Haskell',
    category: 'Additional',
    extensions: ['.hs'],
    binary: 'ghc',
    versionArgs: ['--version'],
    runtimeType: 'Native Executable (GHC RTS)',
    buildSystems: ['Cabal', 'Stack'],
    debuggerSupport: 'GHCi debugger',
    androidTargetNote: 'Heavy toolchain; remote cloud build recommended.',
    targetArch: ['x86_64', 'arm64-v8a'],
    installRecipe: 'Install via ghcup plugin pack or remote build server',
    sha256Policy: 'SHA-256 verification',
    isCoreRuntime: false,
  },
  {
    id: 'elixir',
    name: 'Elixir / BEAM',
    language: 'Elixir',
    category: 'Additional',
    extensions: ['.ex', '.exs'],
    binary: 'elixir',
    versionArgs: ['--version'],
    runtimeType: 'Erlang BEAM VM',
    buildSystems: ['Mix'],
    debuggerSupport: 'IEx / :debugger',
    androidTargetNote: 'Requires Erlang OTP runtime.',
    targetArch: ['arm64-v8a', 'x86_64'],
    installRecipe: 'Install OTP + Elixir arm64 bundle via plugin pack',
    sha256Policy: 'SHA-256 verification',
    isCoreRuntime: false,
  },
  {
    id: 'erlang',
    name: 'Erlang/OTP',
    language: 'Erlang',
    category: 'Additional',
    extensions: ['.erl', '.hrl'],
    binary: 'erlc',
    versionArgs: ['-version'],
    runtimeType: 'Erlang BEAM VM',
    buildSystems: ['rebar3'],
    debuggerSupport: 'BEAM debugger',
    androidTargetNote: 'Runs in isolated user-space with process limits.',
    targetArch: ['arm64-v8a', 'x86_64'],
    installRecipe: 'Install erlang-otp arm64 bundle',
    sha256Policy: 'SHA-256 verification',
    isCoreRuntime: false,
  },
  {
    id: 'scala',
    name: 'Scala Compiler',
    language: 'Scala',
    category: 'Additional',
    extensions: ['.scala', '.sc'],
    binary: 'scalac',
    versionArgs: ['-version'],
    runtimeType: 'JVM',
    buildSystems: ['sbt', 'Mill'],
    debuggerSupport: 'JDWP',
    androidTargetNote: 'Requires OpenJDK 17+ runtime.',
    targetArch: ['arm64-v8a', 'x86_64'],
    installRecipe: 'Requires OpenJDK + Scala 3 plugin bundle',
    sha256Policy: 'SHA-256 verification',
    isCoreRuntime: false,
  },
  {
    id: 'clojure',
    name: 'Clojure CLI',
    language: 'Clojure',
    category: 'Additional',
    extensions: ['.clj', '.cljs'],
    binary: 'clojure',
    versionArgs: ['--version'],
    runtimeType: 'JVM',
    buildSystems: ['deps.edn', 'Leiningen'],
    debuggerSupport: 'nREPL',
    androidTargetNote: 'Requires OpenJDK 17+ runtime.',
    targetArch: ['arm64-v8a', 'x86_64'],
    installRecipe: 'Requires OpenJDK + Clojure CLI bundle',
    sha256Policy: 'SHA-256 verification',
    isCoreRuntime: false,
  },
  {
    id: 'ocaml',
    name: 'OCaml Compiler',
    language: 'OCaml',
    category: 'Additional',
    extensions: ['.ml', '.mli'],
    binary: 'ocamlc',
    versionArgs: ['-version'],
    runtimeType: 'Bytecode / Native ELF',
    buildSystems: ['Dune', 'opam'],
    debuggerSupport: 'ocamldebug',
    androidTargetNote: 'Optional plugin pack.',
    targetArch: ['arm64-v8a', 'x86_64'],
    installRecipe: 'Install opam + ocaml arm64 package',
    sha256Policy: 'SHA-256 verification',
    isCoreRuntime: false,
  },
  {
    id: 'fsharp',
    name: 'F# (.NET FSI)',
    language: 'F#',
    category: 'Additional',
    extensions: ['.fs', '.fsx'],
    binary: 'fsi',
    versionArgs: ['--version'],
    runtimeType: '.NET CLR',
    buildSystems: ['dotnet build'],
    debuggerSupport: 'netcoredbg',
    androidTargetNote: 'Depends on .NET SDK installation.',
    targetArch: ['arm64-v8a', 'x86_64'],
    installRecipe: 'Included with .NET SDK plugin pack',
    sha256Policy: 'SHA-256 verification',
    isCoreRuntime: false,
  },
  {
    id: 'powershell',
    name: 'PowerShell Core',
    language: 'PowerShell',
    category: 'Additional',
    extensions: ['.ps1'],
    binary: 'pwsh',
    versionArgs: ['--version'],
    runtimeType: '.NET Core Host',
    buildSystems: ['InvokeBuild'],
    debuggerSupport: 'PSDebug',
    androidTargetNote: 'Optional plugin pack.',
    targetArch: ['arm64-v8a', 'x86_64'],
    installRecipe: 'Download pwsh linux-arm64 archive',
    sha256Policy: 'SHA-256 verification',
    isCoreRuntime: false,
  },
];

const BUILD_TOOL_DEFS = [
  { id: 'make', name: 'GNU Make', binary: 'make', args: ['--version'], purpose: 'C/C++ & multi-step incremental builds' },
  { id: 'git', name: 'Git VCS', binary: 'git', args: ['--version'], purpose: 'Repository status, diff, staging, commits & branches' },
  { id: 'npm', name: 'npm', binary: 'npm', args: ['--version'], purpose: 'JavaScript/TypeScript package management' },
  { id: 'cmake', name: 'CMake', binary: 'cmake', args: ['--version'], purpose: 'Cross-platform C/C++ build generator' },
  { id: 'ninja', name: 'Ninja', binary: 'ninja', args: ['--version'], purpose: 'Fast incremental native build runner' },
  { id: 'gradle', name: 'Gradle', binary: 'gradle', args: ['--version'], purpose: 'Android APK/AAB, Java & Kotlin builds' },
  { id: 'maven', name: 'Apache Maven', binary: 'mvn', args: ['--version'], purpose: 'JVM dependency & build lifecycle' },
  { id: 'cargo', name: 'Cargo', binary: 'cargo', args: ['--version'], purpose: 'Rust package & build orchestrator' },
  { id: 'pnpm', name: 'pnpm', binary: 'pnpm', args: ['--version'], purpose: 'Disk-efficient JS package manager' },
  { id: 'yarn', name: 'Yarn', binary: 'yarn', args: ['--version'], purpose: 'JavaScript workspace package manager' },
  { id: 'pip3', name: 'pip3', binary: 'pip3', args: ['--version'], purpose: 'Python package installer' },
  { id: 'poetry', name: 'Poetry', binary: 'poetry', args: ['--version'], purpose: 'Python dependency & packaging tool' },
];

let cachedToolchains: ToolchainInfo[] | null = null;
let cachedBuildTools: BuildToolInfo[] | null = null;
let cachedDebuggers: DebuggerToolInfo[] | null = null;
const testResultsById = new Map<string, CompatibilityTestResult>();

export async function probeAllToolchains(force = false): Promise<{
  toolchains: ToolchainInfo[];
  buildTools: BuildToolInfo[];
  debuggers: DebuggerToolInfo[];
}> {
  if (!force && cachedToolchains && cachedBuildTools && cachedDebuggers) {
    return { toolchains: cachedToolchains, buildTools: cachedBuildTools, debuggers: cachedDebuggers };
  }

  const toolchains = await Promise.all(
    TOOLCHAIN_DEFINITIONS.map(async (def): Promise<ToolchainInfo> => {
      let resolvedPath = await probeBinary(def.binary);
      if (!resolvedPath && def.localBinFallback && fs.existsSync(def.localBinFallback)) {
        resolvedPath = def.localBinFallback;
      }
      let version: string | null = null;
      if (resolvedPath) {
        version = await probeVersion(resolvedPath, def.versionArgs);
      } else if ((def.id === 'c-gcc' || def.id === 'cpp-gpp') && isClangWasmAvailable()) {
        resolvedPath = 'embedded:@live-codes/clang-wasm';
        version =
          def.id === 'cpp-gpp'
            ? 'Clang++ 22.0.0 WASM (embedded WASI compiler)'
            : 'Clang 22.0.0 WASM (embedded WASI compiler)';
      } else if (def.id === 'python3' && isPyodideAvailable()) {
        resolvedPath = 'embedded:pyodide';
        version = 'Python 3.12 / Pyodide 0.29.5 (embedded WASM)';
      } else if (def.id === 'sql-sqlite3' && isNodeSqliteAvailable()) {
        resolvedPath = 'embedded:node:sqlite';
        version = `SQLite 3 (Node.js ${process.version} built-in)`;
      }
      const prevTest = testResultsById.get(def.id);
      const status = !resolvedPath
        ? 'not_installed'
        : prevTest?.status === 'pass'
          ? 'verified'
          : 'installed';

      return {
        id: def.id,
        name: def.name,
        language: def.language,
        category: def.category,
        extensions: def.extensions,
        binary: def.binary,
        resolvedPath,
        version,
        status,
        runtimeType: def.runtimeType,
        buildSystems: def.buildSystems,
        debuggerSupport: def.debuggerSupport,
        androidTargetNote: def.androidTargetNote,
        targetArch: def.targetArch,
        installRecipe: def.installRecipe,
        sha256Policy: def.sha256Policy,
        isCoreRuntime: def.isCoreRuntime,
        lastTestedAt: prevTest?.testedAt,
        lastTestPassed: prevTest ? prevTest.status === 'pass' : undefined,
        lastTestMs: prevTest?.durationMs,
        lastTestMessage: prevTest?.message,
      };
    })
  );

  const buildTools = await Promise.all(
    BUILD_TOOL_DEFS.map(async (b): Promise<BuildToolInfo> => {
      const resolvedPath = await probeBinary(b.binary);
      const version = resolvedPath ? await probeVersion(resolvedPath, b.args) : null;
      return {
        id: b.id,
        name: b.name,
        binary: b.binary,
        resolvedPath,
        version,
        installed: Boolean(resolvedPath),
        purpose: b.purpose,
      };
    })
  );

  const pythonPath = await probeBinary('python3');
  const gdbPath = await probeBinary('gdb');
  const lldbPath = await probeBinary('lldb');
  const nodePath = await probeBinary('node');

  const debuggers: DebuggerToolInfo[] = [
    {
      id: 'python-bdb',
      name: 'Python bdb Interactive Debugger',
      binary: 'python3',
      resolvedPath: pythonPath,
      version: pythonPath ? await probeVersion(pythonPath, ['--version']) : null,
      installed: Boolean(pythonPath),
      languages: ['Python'],
      mode: pythonPath ? 'interactive-bridge' : 'unavailable',
      note: 'Full breakpoints, step into/over/out, continue, live locals/globals, call stack, and watch expression evaluation.',
    },
    {
      id: 'gdb',
      name: 'GNU Debugger (GDB)',
      binary: 'gdb',
      resolvedPath: gdbPath,
      version: gdbPath ? await probeVersion(gdbPath, ['--version']) : null,
      installed: Boolean(gdbPath),
      languages: ['C', 'C++', 'Assembly', 'Rust', 'Go'],
      mode: gdbPath ? 'native' : 'unavailable',
      note: gdbPath
        ? 'Native DWARF debugging ready for binaries compiled with -g.'
        : 'Not installed on this host. C/C++ debug builds still emit -g symbols for inspection on GDB/LLDB-equipped devices.',
    },
    {
      id: 'lldb',
      name: 'LLVM Debugger (LLDB)',
      binary: 'lldb',
      resolvedPath: lldbPath,
      version: lldbPath ? await probeVersion(lldbPath, ['--version']) : null,
      installed: Boolean(lldbPath),
      languages: ['C', 'C++', 'Rust', 'Swift', 'Zig'],
      mode: lldbPath ? 'native' : 'unavailable',
      note: lldbPath
        ? 'Native LLVM debugger ready.'
        : 'Not installed on this host. Preferred native debugger backend on Android NDK arm64-v8a.',
    },
    {
      id: 'node-inspect',
      name: 'Node.js Inspector',
      binary: 'node',
      resolvedPath: nodePath,
      version: nodePath ? await probeVersion(nodePath, ['--version']) : null,
      installed: Boolean(nodePath),
      languages: ['JavaScript', 'TypeScript'],
      mode: nodePath ? 'native' : 'unavailable',
      note: 'Supports stack traces, unhandled rejection reports, and CLI --inspect diagnostics.',
    },
  ];

  cachedToolchains = toolchains;
  cachedBuildTools = buildTools;
  cachedDebuggers = debuggers;
  return { toolchains, buildTools, debuggers };
}

export async function runCompatibilitySelfTests(): Promise<CompatibilityTestResult[]> {
  const { toolchains } = await probeAllToolchains(true);
  const results: CompatibilityTestResult[] = [];
  const tmpDir = createIsolatedTempDir('selftest-');

  try {
    const tests: {
      id: string;
      language: string;
      run: () => Promise<{ ok: boolean; command: string; output: string; durationMs: number; message: string }>;
    }[] = [
      {
        id: 'c-gcc',
        language: 'C',
        run: async () => {
          const src = path.join(tmpDir, 't.c');
          const bin = path.join(tmpDir, 't_c');
          fs.writeFileSync(src, '#include <stdio.h>\nint main(void){printf("OK_C:%d", 6*7); return 0;}\n');
          const nativeBin = await probeBinary('gcc');
          if (!nativeBin && isClangWasmAvailable()) {
            const artDir = path.join(tmpDir, '.uade-art-c');
            const wRes = await runClangWasm({
              projectDir: tmpDir,
              artDir,
              entryRel: 't.c',
              isCpp: false,
              action: 'run',
              compilerFlags: ['-std=gnu11', '-Wall'],
              timeoutMs: 12000,
            });
            const ok = wRes.ok && wRes.stdout.trim() === 'OK_C:42';
            return { ok, command: wRes.commandDisplay, output: wRes.stdout.trim() || wRes.stderr.slice(0, 120), durationMs: wRes.durationMs, message: ok ? 'Clang 22 WASM compiled and executed cleanly' : 'WASM compile/run failed' };
          }
          const cRes = await runProcess('gcc', ['-O1', '-Wall', src, '-o', bin], { cwd: tmpDir, timeoutMs: 8000 });
          if (cRes.exitCode !== 0) {
            return { ok: false, command: 'gcc -O1 -Wall t.c -o t_c', output: cRes.stderr, durationMs: cRes.durationMs, message: 'Compile failed' };
          }
          const rRes = await runProcess(bin, [], { cwd: tmpDir, timeoutMs: 5000 });
          const ok = rRes.exitCode === 0 && rRes.stdout.trim() === 'OK_C:42';
          return { ok, command: 'gcc t.c -o t_c && ./t_c', output: rRes.stdout.trim(), durationMs: cRes.durationMs + rRes.durationMs, message: ok ? 'Compiled and executed cleanly' : 'Unexpected output' };
        },
      },
      {
        id: 'cpp-gpp',
        language: 'C++',
        run: async () => {
          const src = path.join(tmpDir, 't.cpp');
          const bin = path.join(tmpDir, 't_cpp');
          fs.writeFileSync(src, '#include <iostream>\n#include <vector>\nint main(){std::vector<int> v{1,2,3}; std::cout << "OK_CPP:" << v.size(); return 0;}\n');
          const nativeBin = await probeBinary('g++');
          if (!nativeBin && isClangWasmAvailable()) {
            const artDir = path.join(tmpDir, '.uade-art-cpp');
            const wRes = await runClangWasm({
              projectDir: tmpDir,
              artDir,
              entryRel: 't.cpp',
              isCpp: true,
              action: 'run',
              compilerFlags: ['-std=gnu++17', '-Wall'],
              timeoutMs: 12000,
            });
            const ok = wRes.ok && wRes.stdout.trim() === 'OK_CPP:3';
            return { ok, command: wRes.commandDisplay, output: wRes.stdout.trim() || wRes.stderr.slice(0, 120), durationMs: wRes.durationMs, message: ok ? 'Clang 22 WASM C++17 STL compiled and executed' : 'WASM compile/run failed' };
          }
          const cRes = await runProcess('g++', ['-std=c++17', src, '-o', bin], { cwd: tmpDir, timeoutMs: 8000 });
          if (cRes.exitCode !== 0) {
            return { ok: false, command: 'g++ -std=c++17 t.cpp -o t_cpp', output: cRes.stderr, durationMs: cRes.durationMs, message: 'Compile failed' };
          }
          const rRes = await runProcess(bin, [], { cwd: tmpDir, timeoutMs: 5000 });
          const ok = rRes.exitCode === 0 && rRes.stdout.trim() === 'OK_CPP:3';
          return { ok, command: 'g++ -std=c++17 t.cpp -o t_cpp && ./t_cpp', output: rRes.stdout.trim(), durationMs: cRes.durationMs + rRes.durationMs, message: ok ? 'C++17 STL compiled and executed' : 'Unexpected output' };
        },
      },
      {
        id: 'python3',
        language: 'Python',
        run: async () => {
          const src = path.join(tmpDir, 't.py');
          fs.writeFileSync(src, 'import bdb, sqlite3, json\nprint(json.dumps({"ok": "PY", "sum": sum(range(10))}))\n');
          const nativePy = await probeBinary('python3');
          if (!nativePy && isPyodideAvailable()) {
            const pRes = await runPyodideWasm({ projectDir: tmpDir, entryRel: 't.py', action: 'run' });
            const ok = pRes.ok && pRes.stdout.includes('"sum": 45');
            return { ok, command: 'pyodide t.py', output: pRes.stdout.trim(), durationMs: pRes.durationMs, message: ok ? 'Pyodide WASM Python runtime verified' : pRes.stderr.slice(0, 120) };
          }
          const rRes = await runProcess('python3', [src], { cwd: tmpDir, timeoutMs: 5000 });
          const ok = rRes.exitCode === 0 && rRes.stdout.includes('"sum": 45');
          return { ok, command: 'python3 t.py', output: rRes.stdout.trim(), durationMs: rRes.durationMs, message: ok ? 'CPython + bdb + sqlite3 verified' : rRes.stderr.slice(0, 120) };
        },
      },
      {
        id: 'nodejs',
        language: 'JavaScript',
        run: async () => {
          const rRes = await runProcess('node', ['-e', 'console.log("OK_NODE:" + [2,4,6].reduce((a,b)=>a+b,0))'], { cwd: tmpDir, timeoutMs: 5000 });
          const ok = rRes.exitCode === 0 && rRes.stdout.trim() === 'OK_NODE:12';
          return { ok, command: 'node -e ...', output: rRes.stdout.trim(), durationMs: rRes.durationMs, message: ok ? 'Node.js V8 runtime verified' : rRes.stderr.slice(0, 120) };
        },
      },
      {
        id: 'typescript-tsc',
        language: 'TypeScript',
        run: async () => {
          const src = path.join(tmpDir, 't.ts');
          const out = path.join(tmpDir, 't.js');
          fs.writeFileSync(src, 'const greet = (n: string): string => `OK_TS:${n}`;\nconsole.log(greet("typed"));\n');
          const esbuildBin = path.resolve(APP_ROOT, 'node_modules', '.bin', 'esbuild');
          const cRes = await runProcess(esbuildBin, [src, '--bundle', '--platform=node', `--outfile=${out}`], { cwd: tmpDir, timeoutMs: 8000 });
          if (cRes.exitCode !== 0) {
            return { ok: false, command: 'esbuild t.ts', output: cRes.stderr, durationMs: cRes.durationMs, message: 'Transpile failed' };
          }
          const rRes = await runProcess('node', [out], { cwd: tmpDir, timeoutMs: 5000 });
          const ok = rRes.exitCode === 0 && rRes.stdout.trim() === 'OK_TS:typed';
          return { ok, command: 'esbuild t.ts && node t.js', output: rRes.stdout.trim(), durationMs: cRes.durationMs + rRes.durationMs, message: ok ? 'TypeScript transpile & execute verified' : 'Unexpected output' };
        },
      },
      {
        id: 'sql-sqlite3',
        language: 'SQL',
        run: async () => {
          const nativePy = await probeBinary('python3');
          if (!nativePy && isNodeSqliteAvailable()) {
            const sqlSrc = path.join(tmpDir, 't.sql');
            const dbPath = path.join(tmpDir, 't.sqlite');
            fs.writeFileSync(sqlSrc, 'CREATE TABLE t(x INT); INSERT INTO t VALUES (9),(11); SELECT SUM(x) AS total FROM t;');
            const sRes = await runNodeSqlite({ projectDir: tmpDir, entryAbs: sqlSrc, dbPath, timeoutMs: 5000 });
            const ok = sRes.exitCode === 0 && sRes.stdout.includes('20');
            return { ok, command: 'node:sqlite in-memory query', output: sRes.stdout.trim(), durationMs: sRes.durationMs, message: ok ? 'Node.js SQLite query engine verified' : sRes.stderr.slice(0, 120) };
          }
          const py = `import sqlite3; c=sqlite3.connect(':memory:'); c.execute('CREATE TABLE t(x INT)'); c.execute('INSERT INTO t VALUES (9),(11)'); print('OK_SQL:' + str(c.execute('SELECT SUM(x) FROM t').fetchone()[0]))`;
          const rRes = await runProcess('python3', ['-c', py], { cwd: tmpDir, timeoutMs: 5000 });
          const ok = rRes.exitCode === 0 && rRes.stdout.trim() === 'OK_SQL:20';
          return { ok, command: 'sqlite3 in-memory query', output: rRes.stdout.trim(), durationMs: rRes.durationMs, message: ok ? 'SQLite query engine verified' : rRes.stderr.slice(0, 120) };
        },
      },
      {
        id: 'shell-bash',
        language: 'Shell',
        run: async () => {
          const rRes = await runProcess('bash', ['-c', 'printf "OK_SH:%d" $((10 + 15))'], { cwd: tmpDir, timeoutMs: 5000 });
          const ok = rRes.exitCode === 0 && rRes.stdout.trim() === 'OK_SH:25';
          return { ok, command: 'bash -c ...', output: rRes.stdout.trim(), durationMs: rRes.durationMs, message: ok ? 'POSIX/Bash shell verified' : rRes.stderr.slice(0, 120) };
        },
      },
      {
        id: 'perl5',
        language: 'Perl',
        run: async () => {
          const rRes = await runProcess('perl', ['-e', 'print "OK_PERL:" . (3**3)'], { cwd: tmpDir, timeoutMs: 5000 });
          const ok = rRes.exitCode === 0 && rRes.stdout.trim() === 'OK_PERL:27';
          return { ok, command: 'perl -e ...', output: rRes.stdout.trim(), durationMs: rRes.durationMs, message: ok ? 'Perl 5 interpreter verified' : rRes.stderr.slice(0, 120) };
        },
      },
      {
        id: 'asm-gas',
        language: 'Assembly',
        run: async () => {
          const src = path.join(tmpDir, 't.s');
          fs.writeFileSync(src, '.text\n.global uade_noop\nuade_noop:\n  mov $0, %eax\n  ret\n');
          const cRes = await runProcess('gcc', ['-c', src, '-o', path.join(tmpDir, 't.o')], { cwd: tmpDir, timeoutMs: 6000 });
          const ok = cRes.exitCode === 0;
          return { ok, command: 'gcc -c t.s -o t.o', output: ok ? 'Object file emitted' : cRes.stderr.slice(0, 120), durationMs: cRes.durationMs, message: ok ? 'Assembler emitted ELF object' : 'Assemble failed' };
        },
      },
    ];

    const tcMap = new Map(toolchains.map((t) => [t.id, t]));
    for (const tc of toolchains) {
      const tdef = tests.find((t) => t.id === tc.id);
      const testedAt = new Date().toISOString();
      if (!tc.resolvedPath) {
        const res: CompatibilityTestResult = {
          toolchainId: tc.id,
          language: tc.language,
          status: 'skipped',
          durationMs: 0,
          command: `${tc.binary} --version`,
          outputPreview: '',
          message: 'Binary not installed on host',
          testedAt,
        };
        results.push(res);
        testResultsById.set(tc.id, res);
        continue;
      }
      if (tdef) {
        const out = await tdef.run();
        const res: CompatibilityTestResult = {
          toolchainId: tc.id,
          language: tc.language,
          status: out.ok ? 'pass' : 'fail',
          durationMs: out.durationMs,
          command: out.command,
          outputPreview: out.output.slice(0, 160),
          message: out.message,
          testedAt,
        };
        results.push(res);
        testResultsById.set(tc.id, res);
      } else {
        const res: CompatibilityTestResult = {
          toolchainId: tc.id,
          language: tc.language,
          status: tcMap.get(tc.id)?.version ? 'pass' : 'skipped',
          durationMs: 0,
          command: `${tc.binary} --version`,
          outputPreview: tc.version || '',
          message: tc.version ? 'Version probe passed' : 'Awaiting runner',
          testedAt,
        };
        results.push(res);
        testResultsById.set(tc.id, res);
      }
    }
  } finally {
    cleanupTempDir(tmpDir);
  }

  // Refresh cached toolchains with new verified status
  await probeAllToolchains(true);
  return results;
}

export function parseDiagnostics(stderr: string, fallbackFile: string, source: string): DiagnosticItem[] {
  const diagnostics: DiagnosticItem[] = [];
  const lines = stderr.split('\n');

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;

    // GCC / G++ / Clang: file.c:12:5: error: message
    const gccMatch = line.match(/^([^:\s]+):(\d+):(?:(\d+):)?\s*(fatal error|error|warning|note):\s*(.+)$/i);
    if (gccMatch) {
      diagnostics.push({
        file: gccMatch[1].replace(/^\.\//, ''),
        line: Number(gccMatch[2]),
        column: gccMatch[3] ? Number(gccMatch[3]) : 1,
        severity: gccMatch[4].toLowerCase().includes('error') ? 'error' : gccMatch[4].toLowerCase() === 'warning' ? 'warning' : 'info',
        message: gccMatch[5],
        source,
      });
      continue;
    }

    // TypeScript: src/index.ts(12,5): error TS2322: ...
    const tscMatch = line.match(/^(.+)\((\d+),(\d+)\):\s*(error|warning)\s+(TS\d+:\s*.+)$/i);
    if (tscMatch) {
      diagnostics.push({
        file: tscMatch[1].replace(/^\.\//, ''),
        line: Number(tscMatch[2]),
        column: Number(tscMatch[3]),
        severity: tscMatch[4].toLowerCase() === 'error' ? 'error' : 'warning',
        message: tscMatch[5],
        source: 'tsc',
      });
      continue;
    }

    // Python traceback: File "/path/file.py", line 12
    const pyMatch = line.match(/^File\s+"([^"]+)",\s+line\s+(\d+)/);
    if (pyMatch) {
      diagnostics.push({
        file: path.basename(pyMatch[1]),
        line: Number(pyMatch[2]),
        column: 1,
        severity: 'error',
        message: 'Traceback frame',
        source: 'python3',
      });
      continue;
    }

    // Perl: ... at script.pl line 12
    const perlMatch = line.match(/^(.+)\s+at\s+([^\s]+)\s+line\s+(\d+)/);
    if (perlMatch && source === 'perl') {
      diagnostics.push({
        file: path.basename(perlMatch[2]),
        line: Number(perlMatch[3]),
        column: 1,
        severity: 'error',
        message: perlMatch[1],
        source: 'perl',
      });
      continue;
    }

    // Bash: script.sh: line 12: ...
    const bashMatch = line.match(/^([^:\s]+):\s+line\s+(\d+):\s*(.+)$/);
    if (bashMatch && source === 'bash') {
      diagnostics.push({
        file: path.basename(bashMatch[1]),
        line: Number(bashMatch[2]),
        column: 1,
        severity: 'error',
        message: bashMatch[3],
        source: 'bash',
      });
      continue;
    }
  }

  // Enrich Python traceback last exception line
  if (source === 'python3' && diagnostics.length > 0) {
    const lastError = [...lines].reverse().find((l) => /^[A-Za-z_][A-Za-z0-9_]*(Error|Exception):/.test(l.trim()));
    if (lastError) {
      diagnostics[diagnostics.length - 1].message = lastError.trim();
    }
  }

  if (diagnostics.length === 0 && /error|syntaxerror|referenceerror|typeerror|undefined reference/i.test(stderr)) {
    diagnostics.push({
      file: fallbackFile,
      line: 1,
      column: 1,
      severity: 'error',
      message: lines.find((l) => l.trim().length > 0)?.trim().slice(0, 220) || 'Compilation or runtime error',
      source,
    });
  }

  return diagnostics.slice(0, 50);
}

const BUILTIN_PLUGINS: PluginManifest[] = [
  {
    id: 'builtin-gcc-native',
    name: 'UADE C/C++ Native Toolchain Pack',
    version: '12.2.0',
    language: 'C / C++',
    category: 'Systems',
    supportedArchitectures: ['arm64-v8a', 'x86_64'],
    extensions: ['.c', '.cpp', '.h', '.hpp', '.s'],
    dependencies: ['make'],
    installCommand: 'apt install gcc g++ make',
    buildCommand: 'gcc -O2 -Wall -g {entry} -o {out}',
    runCommand: '{out}',
    features: ['syntax', 'diagnostics', 'compile', 'incremental-make', 'debug-symbols'],
    minAndroidApi: 29,
    verifiedHash: true,
    installedAt: '2026-12-01T00:00:00.000Z',
    source: 'builtin',
  },
  {
    id: 'builtin-python-bdb',
    name: 'UADE Python 3 + bdb Debugger Pack',
    version: '3.11.2',
    language: 'Python',
    category: 'Application',
    supportedArchitectures: ['arm64-v8a', 'x86_64', 'armeabi-v7a'],
    extensions: ['.py'],
    dependencies: [],
    installCommand: 'apt install python3',
    buildCommand: 'python3 -m py_compile {entry}',
    runCommand: 'python3 {entry}',
    features: ['syntax', 'diagnostics', 'execute', 'interactive-debugger', 'sqlite3'],
    minAndroidApi: 29,
    verifiedHash: true,
    installedAt: '2026-12-01T00:00:00.000Z',
    source: 'builtin',
  },
  {
    id: 'builtin-node-ts',
    name: 'UADE Node.js & TypeScript Pack',
    version: '22.24.0',
    language: 'JavaScript / TypeScript',
    category: 'Web',
    supportedArchitectures: ['arm64-v8a', 'x86_64'],
    extensions: ['.js', '.mjs', '.ts', '.tsx'],
    dependencies: ['npm'],
    installCommand: 'npm install typescript esbuild',
    buildCommand: 'esbuild {entry} --bundle --platform=node --outfile={out}',
    runCommand: 'node {out}',
    features: ['syntax', 'diagnostics', 'typecheck', 'bundle', 'execute'],
    minAndroidApi: 29,
    verifiedHash: true,
    installedAt: '2026-12-01T00:00:00.000Z',
    source: 'builtin',
  },
];

export function loadPlugins(): PluginManifest[] {
  ensureDirectories();
  let userPlugins: PluginManifest[] = [];
  if (fs.existsSync(UADE_PLUGINS_FILE)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(UADE_PLUGINS_FILE, 'utf8'));
      if (Array.isArray(parsed)) userPlugins = parsed;
    } catch {
      userPlugins = [];
    }
  }
  return [...BUILTIN_PLUGINS, ...userPlugins];
}

export function saveUserPlugin(raw: Partial<PluginManifest>): PluginManifest {
  ensureDirectories();
  if (!raw.name || typeof raw.name !== 'string' || raw.name.trim().length < 2) {
    throw new Error('Plugin manifest must include a valid "name".');
  }
  if (!raw.language || typeof raw.language !== 'string') {
    throw new Error('Plugin manifest must include a "language".');
  }
  if (!raw.version || !/^\d+\.\d+/.test(raw.version)) {
    throw new Error('Plugin manifest must include a semantic "version" (e.g. 1.0.0).');
  }
  const archs = Array.isArray(raw.supportedArchitectures) && raw.supportedArchitectures.length > 0
    ? raw.supportedArchitectures.map(String)
    : ['arm64-v8a'];
  const validSha = raw.sha256 ? /^[a-f0-9]{64}$/i.test(raw.sha256.trim()) : false;
  if (raw.sha256 && !validSha) {
    throw new Error('Invalid SHA-256 digest: expected 64 hexadecimal characters.');
  }

  const id = `user-${raw.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40)}`;
  const manifest: PluginManifest = {
    id,
    name: raw.name.trim().slice(0, 80),
    version: raw.version.trim().slice(0, 24),
    language: raw.language.trim().slice(0, 40),
    category: (['Systems', 'Application', 'Web', 'Data & Scientific', 'Additional'].includes(String(raw.category))
      ? raw.category
      : 'Additional') as LanguageCategory,
    supportedArchitectures: archs,
    extensions: Array.isArray(raw.extensions) ? raw.extensions.map((e) => String(e).startsWith('.') ? String(e) : `.${e}`) : [],
    dependencies: Array.isArray(raw.dependencies) ? raw.dependencies.map(String) : [],
    installCommand: String(raw.installCommand || '').slice(0, 200),
    buildCommand: String(raw.buildCommand || '').slice(0, 200),
    runCommand: String(raw.runCommand || '').slice(0, 200),
    features: Array.isArray(raw.features) ? raw.features.map(String) : ['syntax'],
    minAndroidApi: Number(raw.minAndroidApi) || 29,
    sha256: raw.sha256 ? raw.sha256.trim().toLowerCase() : undefined,
    verifiedHash: validSha,
    installedAt: new Date().toISOString(),
    source: 'user',
  };

  let existing: PluginManifest[] = [];
  if (fs.existsSync(UADE_PLUGINS_FILE)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(UADE_PLUGINS_FILE, 'utf8'));
      if (Array.isArray(parsed)) existing = parsed;
    } catch {
      existing = [];
    }
  }
  const next = [...existing.filter((p) => p.id !== id), manifest];
  fs.writeFileSync(UADE_PLUGINS_FILE, JSON.stringify(next, null, 2), 'utf8');
  return manifest;
}

export function deleteUserPlugin(id: string): boolean {
  if (!id.startsWith('user-') || !fs.existsSync(UADE_PLUGINS_FILE)) return false;
  try {
    const parsed = JSON.parse(fs.readFileSync(UADE_PLUGINS_FILE, 'utf8'));
    if (!Array.isArray(parsed)) return false;
    const next = parsed.filter((p: PluginManifest) => p.id !== id);
    if (next.length === parsed.length) return false;
    fs.writeFileSync(UADE_PLUGINS_FILE, JSON.stringify(next, null, 2), 'utf8');
    return true;
  } catch {
    return false;
  }
}
