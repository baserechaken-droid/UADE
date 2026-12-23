import fs from 'node:fs';
import path from 'node:path';
import type { BuildConfig } from '../shared/types.js';
import { WORKSPACE_ROOT, ensureDirectories, runProcess } from './sandbox.js';

export interface ProjectTemplate {
  id: string;
  name: string;
  language: string;
  description: string;
  entryFile: string;
  isScaffoldOnly?: boolean;
  buildConfig: BuildConfig;
  files: Record<string, string>;
}

export const PROJECT_TEMPLATES: ProjectTemplate[] = [
  {
    id: 'hello-c',
    name: 'Native C Engine',
    language: 'C',
    description: 'Multi-file C11 project with header separation, unit checks, and incremental Makefile build.',
    entryFile: 'main.c',
    buildConfig: {
      activeProfile: 'Debug',
      profiles: [
        {
          name: 'Debug',
          mode: 'debug',
          compilerFlags: '-std=c11 -O0 -g -Wall -Wextra',
          linkerFlags: '-lm',
          entryFile: 'main.c',
          buildSystem: 'make',
          env: {},
          timeoutMs: 12000,
        },
        {
          name: 'Release',
          mode: 'release',
          compilerFlags: '-std=c11 -O2 -Wall',
          linkerFlags: '-lm',
          entryFile: 'main.c',
          buildSystem: 'make',
          env: {},
          timeoutMs: 12000,
        },
      ],
    },
    files: {
      'main.c': `#include <stdio.h>
#include "math_utils.h"

int main(void) {
    int values[] = {12, 18, 24, 30, 36};
    size_t count = sizeof(values) / sizeof(values[0]);

    printf("UADE C11 Native Runtime Check\\n");
    printf("-----------------------------\\n");
    printf("Sum:  %d\\n", uade_sum(values, count));
    printf("Mean: %.2f\\n", uade_mean(values, count));
    printf("GCD(84, 36): %d\\n", uade_gcd(84, 36));
    printf("Prime check (97): %s\\n", uade_is_prime(97) ? "true" : "false");
    return 0;
}
`,
      'math_utils.h': `#ifndef MATH_UTILS_H
#define MATH_UTILS_H

#include <stddef.h>

int uade_sum(const int *arr, size_t n);
double uade_mean(const int *arr, size_t n);
int uade_gcd(int a, int b);
int uade_is_prime(int n);

#endif
`,
      'math_utils.c': `#include "math_utils.h"

int uade_sum(const int *arr, size_t n) {
    int total = 0;
    for (size_t i = 0; i < n; ++i) {
        total += arr[i];
    }
    return total;
}

double uade_mean(const int *arr, size_t n) {
    if (n == 0) return 0.0;
    return (double)uade_sum(arr, n) / (double)n;
}

int uade_gcd(int a, int b) {
    while (b != 0) {
        int t = b;
        b = a % b;
        a = t;
    }
    return a < 0 ? -a : a;
}

int uade_is_prime(int n) {
    if (n < 2) return 0;
    for (int d = 2; d * d <= n; ++d) {
        if (n % d == 0) return 0;
    }
    return 1;
}
`,
      Makefile: `CC := gcc
CFLAGS ?= -std=c11 -O0 -g -Wall -Wextra
OUT_DIR := .uade/artifacts
TARGET := $(OUT_DIR)/app
SRCS := main.c math_utils.c
OBJS := $(SRCS:.c=.o)

all: $(TARGET)

$(OUT_DIR):
\tmkdir -p $(OUT_DIR)

$(TARGET): $(OBJS) | $(OUT_DIR)
\t$(CC) $(CFLAGS) $(OBJS) -o $(TARGET) -lm

%.o: %.c math_utils.h
\t$(CC) $(CFLAGS) -c $< -o $@

clean:
\trm -f $(OBJS) $(TARGET)
`,
    },
  },
  {
    id: 'algorithms-cpp',
    name: 'Modern C++17 Graph Lab',
    language: 'C++',
    description: 'Header-only C++17 Dijkstra shortest-path solver compiled with g++ and Makefile.',
    entryFile: 'main.cpp',
    buildConfig: {
      activeProfile: 'Debug',
      profiles: [
        {
          name: 'Debug',
          mode: 'debug',
          compilerFlags: '-std=c++17 -O0 -g -Wall -Wextra',
          linkerFlags: '',
          entryFile: 'main.cpp',
          buildSystem: 'g++',
          env: {},
          timeoutMs: 12000,
        },
        {
          name: 'Release',
          mode: 'release',
          compilerFlags: '-std=c++17 -O3 -Wall',
          linkerFlags: '',
          entryFile: 'main.cpp',
          buildSystem: 'g++',
          env: {},
          timeoutMs: 12000,
        },
      ],
    },
    files: {
      'graph.hpp': `#pragma once
#include <limits>
#include <queue>
#include <utility>
#include <vector>

struct Edge {
    int to;
    int weight;
};

inline std::vector<int> dijkstra(const std::vector<std::vector<Edge>>& adj, int start) {
    constexpr int INF = std::numeric_limits<int>::max() / 4;
    std::vector<int> dist(adj.size(), INF);
    using Node = std::pair<int, int>;
    std::priority_queue<Node, std::vector<Node>, std::greater<Node>> pq;

    dist[start] = 0;
    pq.push({0, start});

    while (!pq.empty()) {
        auto [d, u] = pq.top();
        pq.pop();
        if (d > dist[u]) continue;
        for (const auto& edge : adj[u]) {
            if (dist[u] + edge.weight < dist[edge.to]) {
                dist[edge.to] = dist[u] + edge.weight;
                pq.push({dist[edge.to], edge.to});
            }
        }
    }
    return dist;
}
`,
      'main.cpp': `#include <iostream>
#include <string>
#include <vector>
#include "graph.hpp"

int main() {
    std::vector<std::string> names = {"Build", "Parse", "Compile", "Link", "Sign", "APK"};
    std::vector<std::vector<Edge>> adj(names.size());

    adj[0].push_back({1, 4});
    adj[0].push_back({2, 12});
    adj[1].push_back({2, 3});
    adj[1].push_back({3, 10});
    adj[2].push_back({3, 2});
    adj[3].push_back({4, 5});
    adj[4].push_back({5, 1});

    auto distances = dijkstra(adj, 0);
    std::cout << "Shortest pipeline latency from Build:\\n";
    for (size_t i = 0; i < names.size(); ++i) {
        std::cout << "  " << names[i] << " -> " << distances[i] << " ms\\n";
    }
    return 0;
}
`,
    },
  },
  {
    id: 'python-analytics',
    name: 'Python Benchmark Analyzer',
    language: 'Python',
    description: 'Interactive Python 3 script ideal for breakpoints, stepping, and variable inspection in Debugger.',
    entryFile: 'main.py',
    buildConfig: {
      activeProfile: 'Default',
      profiles: [
        {
          name: 'Default',
          mode: 'debug',
          compilerFlags: '',
          linkerFlags: '',
          entryFile: 'main.py',
          buildSystem: 'python',
          env: {},
          timeoutMs: 10000,
        },
      ],
    },
    files: {
      'data.json': `{
  "device": "ARM64 Mid-Range Target",
  "samples": [
    { "toolchain": "gcc", "compile_ms": 142, "run_ms": 9 },
    { "toolchain": "g++", "compile_ms": 388, "run_ms": 11 },
    { "toolchain": "python3", "compile_ms": 0, "run_ms": 48 },
    { "toolchain": "node", "compile_ms": 0, "run_ms": 62 },
    { "toolchain": "esbuild", "compile_ms": 35, "run_ms": 54 }
  ]
}
`,
      'analyzer.py': `from typing import Dict, List


def summarize_samples(samples: List[Dict]) -> Dict:
    totals = []
    fastest = None

    for item in samples:
        total_ms = item["compile_ms"] + item["run_ms"]
        entry = {
            "toolchain": item["toolchain"],
            "total_ms": total_ms,
        }
        totals.append(entry)
        if fastest is None or total_ms < fastest["total_ms"]:
            fastest = entry

    average_ms = sum(x["total_ms"] for x in totals) / len(totals)
    return {
        "count": len(totals),
        "average_ms": round(average_ms, 2),
        "fastest": fastest,
        "breakdown": totals,
    }
`,
      'main.py': `import json
from analyzer import summarize_samples


def main():
    with open("data.json", "r", encoding="utf-8") as f:
        payload = json.load(f)

    samples = payload["samples"]
    summary = summarize_samples(samples)

    print(f"Target: {payload['device']}")
    print(f"Samples analyzed: {summary['count']}")
    print(f"Average total time: {summary['average_ms']} ms")
    print(f"Fastest: {summary['fastest']['toolchain']} ({summary['fastest']['total_ms']} ms)")
    print("-" * 36)
    for row in summary["breakdown"]:
        bar = "#" * max(1, row["total_ms"] // 25)
        print(f"{row['toolchain']:<10} {row['total_ms']:>4} ms  {bar}")


if __name__ == "__main__":
    main()
`,
    },
  },
  {
    id: 'typescript-cli',
    name: 'TypeScript Strict CLI',
    language: 'TypeScript',
    description: 'Type-checked with tsc and bundled via esbuild into Node.js executable output.',
    entryFile: 'src/index.ts',
    buildConfig: {
      activeProfile: 'Default',
      profiles: [
        {
          name: 'Default',
          mode: 'debug',
          compilerFlags: '--strict --noEmit',
          linkerFlags: '',
          entryFile: 'src/index.ts',
          buildSystem: 'tsc',
          env: {},
          timeoutMs: 12000,
        },
      ],
    },
    files: {
      'package.json': `{
  "name": "uade-ts-cli",
  "version": "1.0.0",
  "type": "module",
  "scripts": {
    "build": "esbuild src/index.ts --bundle --platform=node --outfile=.uade/artifacts/bundle.js",
    "start": "node .uade/artifacts/bundle.js"
  },
  "dependencies": {},
  "devDependencies": {
    "typescript": "^5.0.0"
  }
}
`,
      'tsconfig.json': `{
  "compilerOptions": {
    "target": "ES2022",
    "module": "ESNext",
    "moduleResolution": "bundler",
    "strict": true,
    "noEmit": true,
    "skipLibCheck": true
  },
  "include": ["src/**/*.ts"]
}
`,
      'src/parser.ts': `export interface PackageSpec {
  name: string;
  version: string;
  arch: 'arm64-v8a' | 'x86_64' | 'noarch';
}

export function parseSpec(line: string): PackageSpec {
  const [name, version, arch = 'arm64-v8a'] = line.trim().split('@');
  if (!name || !version) {
    throw new Error(\`Invalid package spec: \${line}\`);
  }
  const normalizedArch =
    arch === 'x86_64' || arch === 'noarch' ? arch : 'arm64-v8a';
  return { name, version, arch: normalizedArch };
}
`,
      'src/index.ts': `import { parseSpec, type PackageSpec } from './parser.js';

const rawList: string[] = [
  'gcc-arm64@12.2.0@arm64-v8a',
  'python3-core@3.11.2@arm64-v8a',
  'esbuild-mobile@0.25.0@arm64-v8a',
  'sqlite3-runtime@3.45.0@noarch',
];

const parsed: PackageSpec[] = rawList.map(parseSpec);
console.log('Validated UADE Toolchain Specs:');
for (const pkg of parsed) {
  console.log(\`  - \${pkg.name} v\${pkg.version} [\${pkg.arch}]\`);
}
`,
    },
  },
  {
    id: 'node-api-server',
    name: 'Node.js Router Demo',
    language: 'JavaScript',
    description: 'Zero-dependency ESM Node.js service with clean request routing and unit assertions.',
    entryFile: 'index.js',
    buildConfig: {
      activeProfile: 'Default',
      profiles: [
        {
          name: 'Default',
          mode: 'debug',
          compilerFlags: '',
          linkerFlags: '',
          entryFile: 'index.js',
          buildSystem: 'node',
          env: {},
          timeoutMs: 10000,
        },
      ],
    },
    files: {
      'package.json': `{
  "name": "uade-node-router",
  "version": "1.0.0",
  "type": "module",
  "main": "index.js"
}
`,
      'router.js': `export function createRouter() {
  const routes = new Map();
  return {
    get(path, handler) {
      routes.set(\`GET \${path}\`, handler);
    },
    dispatch(method, path) {
      const fn = routes.get(\`\${method} \${path}\`);
      if (!fn) return { status: 404, body: { error: 'Not Found' } };
      return { status: 200, body: fn() };
    },
  };
}
`,
      'index.js': `import assert from 'node:assert/strict';
import { createRouter } from './router.js';

const router = createRouter();
router.get('/health', () => ({ status: 'ok', runtime: process.version }));
router.get('/targets', () => ({ primary: 'arm64-v8a', host: process.arch }));

const r1 = router.dispatch('GET', '/health');
const r2 = router.dispatch('GET', '/targets');
const r3 = router.dispatch('GET', '/missing');

assert.equal(r1.status, 200);
assert.equal(r3.status, 404);

console.log('GET /health  ->', JSON.stringify(r1));
console.log('GET /targets ->', JSON.stringify(r2));
console.log('GET /missing ->', JSON.stringify(r3));
console.log('All assertions passed.');
`,
    },
  },
  {
    id: 'web-dashboard',
    name: 'HTML/CSS/JS Unit Converter',
    language: 'HTML/CSS',
    description: 'Interactive web application previewed live inside the IDE sandboxed browser viewport.',
    entryFile: 'index.html',
    buildConfig: {
      activeProfile: 'Default',
      profiles: [
        {
          name: 'Default',
          mode: 'debug',
          compilerFlags: '',
          linkerFlags: '',
          entryFile: 'index.html',
          buildSystem: 'auto',
          env: {},
          timeoutMs: 8000,
        },
      ],
    },
    files: {
      'index.html': `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>ARM64 Memory Calculator</title>
  <link rel="stylesheet" href="styles.css" />
</head>
<body>
  <main class="card">
    <h1>Build Memory Estimator</h1>
    <p class="subtitle">Estimate heap headroom before compiling on Android ARM64 devices.</p>
    <div class="grid">
      <label>
        Device Free RAM (MB)
        <input id="ram" type="number" value="3072" min="256" max="32768" />
      </label>
      <label>
        Parallel Jobs (-j)
        <input id="jobs" type="number" value="4" min="1" max="16" />
      </label>
      <label>
        Toolchain Profile
        <select id="profile">
          <option value="220">C / GCC (-O2)</option>
          <option value="480" selected>C++ / G++ (STL)</option>
          <option value="720">Rust / Cargo</option>
          <option value="950">Android Gradle / Kotlin</option>
        </select>
      </label>
    </div>
    <section id="result" class="result"></section>
  </main>
  <script src="app.js"></script>
</body>
</html>
`,
      'styles.css': `* { box-sizing: border-box; font-family: system-ui, -apple-system, sans-serif; }
body { margin: 0; padding: 24px; background: #0b0d11; color: #e5e9f0; min-height: 100vh; }
.card { max-width: 560px; margin: 0 auto; background: #141821; border: 1px solid #252c3b; border-radius: 10px; padding: 24px; }
h1 { margin: 0 0 6px; font-size: 20px; }
.subtitle { margin: 0 0 20px; font-size: 13px; color: #94a3b8; }
.grid { display: grid; gap: 14px; }
label { display: grid; gap: 6px; font-size: 12px; color: #cbd5e1; }
input, select { background: #0d1017; color: #f8fafc; border: 1px solid #2c3547; border-radius: 6px; padding: 10px 12px; font-size: 14px; }
.result { margin-top: 20px; padding: 14px; border-radius: 8px; background: #0d1017; border: 1px solid #232a38; font-size: 13px; line-height: 1.6; }
.ok { color: #34d399; font-weight: 600; }
.warn { color: #fbbf24; font-weight: 600; }
.bad { color: #f87171; font-weight: 600; }
`,
      'app.js': `const ramEl = document.getElementById('ram');
const jobsEl = document.getElementById('jobs');
const profileEl = document.getElementById('profile');
const resultEl = document.getElementById('result');

function update() {
  const ram = Math.max(256, Number(ramEl.value) || 0);
  const jobs = Math.max(1, Number(jobsEl.value) || 1);
  const perJob = Number(profileEl.value) || 400;
  const estimated = jobs * perJob;
  const remaining = ram - estimated;

  let statusClass = 'ok';
  let verdict = 'Safe for local device compilation.';
  if (remaining < 256) {
    statusClass = 'bad';
    verdict = 'Risk of Android LMK kill. Reduce -j or use Cloud Build.';
  } else if (remaining < 768) {
    statusClass = 'warn';
    verdict = 'Tight headroom. Close background apps first.';
  }

  resultEl.innerHTML = '';
  const line1 = document.createElement('div');
  line1.textContent = 'Estimated Peak: ' + estimated + ' MB  |  Headroom: ' + remaining + ' MB';
  const line2 = document.createElement('div');
  line2.className = statusClass;
  line2.textContent = verdict;
  resultEl.append(line1, line2);
}

[ramEl, jobsEl, profileEl].forEach((el) => el.addEventListener('input', update));
update();
`,
    },
  },
  {
    id: 'sqlite-inventory',
    name: 'SQLite Analytics Queries',
    language: 'SQL',
    description: 'Real SQLite 3 database script with DDL, seed rows, and aggregation query output.',
    entryFile: 'queries.sql',
    buildConfig: {
      activeProfile: 'Default',
      profiles: [
        {
          name: 'Default',
          mode: 'debug',
          compilerFlags: '',
          linkerFlags: '',
          entryFile: 'queries.sql',
          buildSystem: 'sqlite',
          env: {},
          timeoutMs: 8000,
        },
      ],
    },
    files: {
      'queries.sql': `DROP TABLE IF EXISTS builds;
CREATE TABLE builds (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project TEXT NOT NULL,
  toolchain TEXT NOT NULL,
  duration_ms INTEGER NOT NULL,
  exit_code INTEGER NOT NULL
);

INSERT INTO builds (project, toolchain, duration_ms, exit_code) VALUES
  ('hello-c', 'gcc', 138, 0),
  ('algorithms-cpp', 'g++', 412, 0),
  ('python-analytics', 'python3', 44, 0),
  ('typescript-cli', 'esbuild', 51, 0),
  ('hello-c', 'gcc', 119, 0),
  ('algorithms-cpp', 'g++', 460, 1);

SELECT
  toolchain,
  COUNT(*) AS total_runs,
  SUM(CASE WHEN exit_code = 0 THEN 1 ELSE 0 END) AS passed,
  ROUND(AVG(duration_ms), 1) AS avg_ms
FROM builds
GROUP BY toolchain
ORDER BY avg_ms ASC;
`,
    },
  },
  {
    id: 'shell-perl-tools',
    name: 'Shell & Perl Diagnostics',
    language: 'Shell',
    description: 'POSIX shell and Perl 5 inspection utilities running inside the isolated user-space.',
    entryFile: 'inspect.sh',
    buildConfig: {
      activeProfile: 'Default',
      profiles: [
        {
          name: 'Default',
          mode: 'debug',
          compilerFlags: '',
          linkerFlags: '',
          entryFile: 'inspect.sh',
          buildSystem: 'bash',
          env: {},
          timeoutMs: 8000,
        },
      ],
    },
    files: {
      'inspect.sh': `#!/usr/bin/env bash
set -euo pipefail

echo "UADE User-Space Probe"
echo "---------------------"
echo "Shell:  $BASH_VERSION"
echo "Kernel: $(uname -srm)"
echo "CWD:    $(pwd)"
echo "Tools:"
for tool in gcc g++ python3 node perl git make; do
  if command -v "$tool" >/dev/null 2>&1; then
    printf "  [ok] %s -> %s\\n" "$tool" "$(command -v "$tool")"
  else
    printf "  [--] %s (not installed)\\n" "$tool"
  fi
done
`,
      'report.pl': `#!/usr/bin/env perl
use strict;
use warnings;

my @langs = qw(C C++ Python JavaScript TypeScript SQL Shell Perl);
print "Perl $^V Language Registry Check\\n";
for my $i (0 .. $#langs) {
    printf "%2d. %s\\n", $i + 1, $langs[$i];
}
`,
    },
  },
  {
    id: 'uade-android-core',
    name: 'UADE Android Kotlin Scaffold',
    language: 'Kotlin',
    description: 'Companion Android 10+ (ARM64) Kotlin & Jetpack Compose architecture, plugin spec, and limitations docs. Requires Android SDK/JDK to build APK.',
    entryFile: 'app/src/main/java/dev/uade/MainActivity.kt',
    isScaffoldOnly: true,
    buildConfig: {
      activeProfile: 'Android Debug',
      profiles: [
        {
          name: 'Android Debug',
          mode: 'debug',
          compilerFlags: '',
          linkerFlags: '',
          entryFile: 'app/src/main/java/dev/uade/MainActivity.kt',
          buildSystem: 'auto',
          env: {},
          timeoutMs: 12000,
        },
      ],
    },
    files: {
      'settings.gradle.kts': `pluginManagement {
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}
dependencyResolutionManagement {
    repositories {
        google()
        mavenCentral()
    }
}
rootProject.name = "UADE"
include(":app")
`,
      'app/build.gradle.kts': `plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "dev.uade"
    compileSdk = 35

    defaultConfig {
        applicationId = "dev.uade"
        minSdk = 29 // Android 10+
        targetSdk = 35
        versionCode = 1
        versionName = "1.0.0"

        ndk {
            abiFilters += listOf("arm64-v8a")
        }
    }

    buildFeatures { compose = true }
    composeOptions { kotlinCompilerExtensionVersion = "1.5.14" }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
}

dependencies {
    implementation(platform("androidx.compose:compose-bom:2024.09.00"))
    implementation("androidx.compose.material3:material3")
    implementation("androidx.activity:activity-compose:1.9.2")
    implementation("androidx.lifecycle:lifecycle-viewmodel-compose:2.8.5")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.8.1")
}
`,
      'app/src/main/AndroidManifest.xml': `<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android">
    <uses-permission android:name="android.permission.INTERNET" />
    <application
        android:label="UADE"
        android:allowBackup="false"
        android:extractNativeLibs="true"
        android:supportsRtl="true">
        <activity
            android:name=".MainActivity"
            android:exported="true"
            android:windowSoftInputMode="adjustResize">
            <intent-filter>
                <action android:name="android.intent.action.MAIN" />
                <category android:name="android.intent.category.LAUNCHER" />
            </intent-filter>
        </activity>
    </application>
</manifest>
`,
      'app/src/main/java/dev/uade/MainActivity.kt': `package dev.uade

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.darkColorScheme

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val toolchainRoot = filesDir.resolve("toolchains")
        toolchainRoot.mkdirs()

        setContent {
            MaterialTheme(colorScheme = darkColorScheme()) {
                Surface {
                    Text("UADE ARM64 Core initialized at \${toolchainRoot.absolutePath}")
                }
            }
        }
    }
}
`,
      'app/src/main/java/dev/uade/core/CompilerManager.kt': `package dev.uade.core

import java.io.File
import java.security.MessageDigest

data class ToolchainDescriptor(
    val id: String,
    val name: String,
    val version: String,
    val arch: String,
    val sha256: String,
    val entryBinary: String
)

class CompilerManager(private val baseDir: File) {
    fun installDir(id: String): File = File(baseDir, id).apply { mkdirs() }

    fun verifySha256(archive: File, expectedHex: String): Boolean {
        val digest = MessageDigest.getInstance("SHA-256")
        archive.inputStream().use { input ->
            val buf = ByteArray(8192)
            while (true) {
                val read = input.read(buf)
                if (read <= 0) break
                digest.update(buf, 0, read)
            }
        }
        val actual = digest.digest().joinToString("") { "%02x".format(it) }
        return actual.equals(expectedHex, ignoreCase = true)
    }

    fun isInstalled(desc: ToolchainDescriptor): Boolean =
        File(installDir(desc.id), desc.entryBinary).canExecute()
}
`,
      'app/src/main/java/dev/uade/core/SandboxExecutor.kt': `package dev.uade.core

import java.io.File
import java.util.concurrent.TimeUnit

data class ExecOutput(val exitCode: Int, val stdout: String, val stderr: String, val timedOut: Boolean)

class SandboxExecutor(private val workspaceRoot: File) {
    fun execute(
        command: List<String>,
        projectDir: File,
        timeoutSeconds: Long = 15,
        extraEnv: Map<String, String> = emptyMap()
    ): ExecOutput {
        val rootCanonical = workspaceRoot.canonicalPath + File.separator
        require(projectDir.canonicalPath.startsWith(rootCanonical)) {
            "Project directory escapes workspace sandbox"
        }

        val pb = ProcessBuilder(command).directory(projectDir)
        pb.environment().clear()
        pb.environment()["HOME"] = projectDir.absolutePath
        pb.environment()["TMPDIR"] = File(projectDir, ".tmp").apply { mkdirs() }.absolutePath
        extraEnv.forEach { (k, v) -> pb.environment()[k] = v }

        val process = pb.start()
        val finished = process.waitFor(timeoutSeconds, TimeUnit.SECONDS)
        if (!finished) {
            process.destroyForcibly()
            return ExecOutput(-1, "", "Execution timed out after \${timeoutSeconds}s", true)
        }
        return ExecOutput(
            exitCode = process.exitValue(),
            stdout = process.inputStream.bufferedReader().readText().take(262_144),
            stderr = process.errorStream.bufferedReader().readText().take(262_144),
            timedOut = false
        )
    }
}
`,
      'docs/ARCHITECTURE.md': `# UADE Architecture

## Modular Subsystems
1. **Compiler Manager**: Probes installed toolchains, resolves paths dynamically, enforces SHA-256 package integrity, and runs live smoke tests.
2. **Language Registry**: Tracks 35+ languages across Systems, Application, Web, Data/Scientific, and Additional categories without falsely claiming unverified support.
3. **Runtime Manager**: Dispatches native ELF binaries, Python bytecode, Node.js V8, TypeScript/esbuild bundles, SQLite queries, Bash, and Perl scripts.
4. **Build Engine**: Orchestrates Make, gcc/g++, tsc/esbuild, Python py_compile, and SQLite with build profiles, flags, cancellation, and artifact SHA-256 hashing.
5. **Code Editor**: Built on CodeMirror 6 with multi-tab buffers, folding, bracket matching, search/replace, live diagnostics, breakpoint gutters, and split diff view.
6. **Terminal Emulator**: Persistent interactive shell sessions isolated inside the workspace directory with ANSI rendering and secret-scrubbed environment variables.
7. **Debugger**: Genuine Python bdb interactive debugger with breakpoints, step over/into/out, continue, live variable inspection, call stack, and watch expressions.
8. **Cloud Compilation (Optional)**: Local-first execution with SSRF-protected remote build URL validation.
`,
      'docs/ANDROID_LIMITATIONS.md': `# Android 10+ Security & Platform Limitations

- **W^X (SELinux)**: Android 10+ (API 29+) restricts executing binaries written to writable app data directories. Native toolchains on device must be packaged inside nativeLibraryDir (APK jniLibs with extractNativeLibs=true) or shipped as signed dynamic feature modules.
- **No Root / No System Access**: UADE operates strictly inside app-private user-space and never modifies /system, /vendor, or unrelated app storage.
- **Background Execution & LMK**: Long compilations on devices with 2-4 GB free RAM require a Foreground Service notification and controlled concurrency (-j).
- **APK Building Locally**: Producing signed Android APKs requires OpenJDK 17+, Android SDK build-tools (aapt2, d8, apksigner), and Gradle. Use the optional Cloud Build endpoint when those SDK components are absent locally.
- **Native Debugging**: ptrace attachment on Android is constrained to debuggable processes owned by the same UID.
`,
      'docs/PLUGIN_SDK.md': `# UADE Plugin Manifest Specification

Install custom language/toolchain manifests directly in **Compiler Manager → Install Plugin**:

\`\`\`json
{
  "name": "Zig Android ARM64 Pack",
  "version": "0.13.0",
  "language": "Zig",
  "category": "Systems",
  "supportedArchitectures": ["arm64-v8a", "x86_64"],
  "extensions": [".zig"],
  "dependencies": [],
  "installCommand": "tar -xf zig-linux-aarch64-0.13.0.tar.xz",
  "buildCommand": "zig build-exe {entry}",
  "runCommand": "{out}",
  "features": ["syntax", "compile", "execute"],
  "minAndroidApi": 29,
  "sha256": "<64-hex-sha256-digest>"
}
\`\`\`

Plugins are schema-validated before registration and are never auto-executed upon installation.
`,
      'twa-manifest.json': `{
  "packageId": "dev.uade.ide",
  "name": "UADE — Universal Android IDE",
  "launcherName": "UADE IDE",
  "display": "standalone",
  "themeColor": "#0B0D11",
  "navigationColor": "#0B0D11",
  "backgroundColor": "#0B0D11",
  "startUrl": "/",
  "orientation": "any",
  "fallbackType": "customtabs",
  "minSdkVersion": 29,
  "signingKey": {
    "path": "./android.keystore",
    "alias": "uade-release"
  },
  "appVersionName": "1.0.0",
  "appVersionCode": 1,
  "iconUrl": "https://YOUR_PUBLISHED_HOST/pwa-512x512.png",
  "maskableIconUrl": "https://YOUR_PUBLISHED_HOST/pwa-maskable-512x512.png",
  "webManifestUrl": "https://YOUR_PUBLISHED_HOST/manifest.webmanifest",
  "generatorApp": "bubblewrap-cli"
}
`,
      'docs/PLAY_STORE_CHECKLIST.md': `# Publishing UADE to Google Play Store

Because AI Studio cannot submit apps directly into your Google Play Console / Play Store Library, UADE ships ready for **two genuine Android paths**:

## Option 1: Trusted Web Activity (Fastest — from the published HTTPS PWA)
1. Publish UADE from AI Studio using the **Publish** button and copy your HTTPS URL.
2. Install Bubblewrap CLI on your machine (\`npm i -g @bubblewrap/cli\`).
3. Replace \`YOUR_PUBLISHED_HOST\` in \`twa-manifest.json\` with your published domain.
4. Generate a signed Android App Bundle (\`.aab\`):
   \`\`\`bash
   bubblewrap init --manifest=https://YOUR_PUBLISHED_HOST/manifest.webmanifest
   bubblewrap build
   \`\`\`
5. Host \`/.well-known/assetlinks.json\` using the SHA-256 fingerprint from your Play App Signing key.
6. Upload \`app-release-bundle.aab\` to **Google Play Console → Internal / Closed Testing → Production**.

## Option 2: Native Kotlin + Jetpack Compose APK / AAB
1. Export \`uade-android-core\` as a ZIP from **Projects → Export ZIP**.
2. Open it in Android Studio (JDK 17, Android SDK API 35, NDK r26+ for \`arm64-v8a\`).
3. Configure your release keystore and run:
   \`\`\`bash
   ./gradlew bundleRelease
   \`\`\`
4. Upload the signed \`.aab\` to **Google Play Console**.
`,
    },
  },
];

export function writeProjectFiles(projectDir: string, template: ProjectTemplate, overwriteExisting = true): void {
  fs.mkdirSync(projectDir, { recursive: true });
  for (const [relPath, content] of Object.entries(template.files)) {
    const full = path.join(projectDir, relPath);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    if (overwriteExisting || !fs.existsSync(full)) {
      fs.writeFileSync(full, content, 'utf8');
    }
  }
  const metaDir = path.join(projectDir, '.uade');
  fs.mkdirSync(path.join(metaDir, 'artifacts'), { recursive: true });
  const projectJson = path.join(metaDir, 'project.json');
  if (overwriteExisting || !fs.existsSync(projectJson)) {
    fs.writeFileSync(
      projectJson,
      JSON.stringify(
        {
          name: template.name,
          language: template.language,
          template: template.id,
          description: template.description,
          entryFile: template.entryFile,
          isScaffoldOnly: Boolean(template.isScaffoldOnly),
        },
        null,
        2
      ),
      'utf8'
    );
  }
  const buildJson = path.join(metaDir, 'build.json');
  if (overwriteExisting || !fs.existsSync(buildJson)) {
    fs.writeFileSync(buildJson, JSON.stringify(template.buildConfig, null, 2), 'utf8');
  }
}

function hasAnySourceFile(dir: string): boolean {
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const e of entries) {
      if (e.name === '.uade' || e.name === '.git' || e.name === 'node_modules') continue;
      if (e.isFile()) return true;
      if (e.isDirectory() && hasAnySourceFile(path.join(dir, e.name))) return true;
    }
  } catch {
    return false;
  }
  return false;
}

export async function seedInitialWorkspace(): Promise<void> {
  ensureDirectories();
  const templateIds = new Set(PROJECT_TEMPLATES.map((t) => t.id));

  // Clean up broken empty orphan directories (zero source files & no .uade/project.json)
  for (const name of fs.readdirSync(WORKSPACE_ROOT)) {
    if (name.startsWith('.') || templateIds.has(name)) continue;
    const dir = path.join(WORKSPACE_ROOT, name);
    try {
      if (!fs.statSync(dir).isDirectory()) continue;
      const hasMeta = fs.existsSync(path.join(dir, '.uade', 'project.json'));
      if (!hasMeta && !hasAnySourceFile(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    } catch {
      // ignore
    }
  }

  // Restore any missing template project (or repair template missing .uade/project.json metadata)
  for (const tpl of PROJECT_TEMPLATES) {
    const dir = path.join(WORKSPACE_ROOT, tpl.id);
    const metaFile = path.join(dir, '.uade', 'project.json');
    if (!fs.existsSync(metaFile)) {
      writeProjectFiles(dir, tpl, false);
    }
  }

  // Ensure hello-c has a live git repository when git is available
  const helloCDir = path.join(WORKSPACE_ROOT, 'hello-c');
  if (fs.existsSync(helloCDir) && !fs.existsSync(path.join(helloCDir, '.git'))) {
    await runProcess('git', ['init', '-b', 'main'], { cwd: helloCDir, timeoutMs: 5000 });
    await runProcess('git', ['config', 'user.name', 'UADE Workspace'], { cwd: helloCDir, timeoutMs: 5000 });
    await runProcess('git', ['config', 'user.email', 'workspace@uade.local'], { cwd: helloCDir, timeoutMs: 5000 });
    await runProcess('git', ['add', '.'], { cwd: helloCDir, timeoutMs: 5000 });
    await runProcess('git', ['commit', '-m', 'Initial C11 multi-file project'], { cwd: helloCDir, timeoutMs: 5000 });
  }
}
