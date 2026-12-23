export type NavSection =
  | 'home'
  | 'projects'
  | 'editor'
  | 'terminal'
  | 'compilers'
  | 'packages'
  | 'debugger'
  | 'settings';

export type LanguageCategory =
  | 'Systems'
  | 'Application'
  | 'Web'
  | 'Data & Scientific'
  | 'Additional';

export type ToolchainStatus = 'verified' | 'installed' | 'not_installed';

export interface ToolchainInfo {
  id: string;
  name: string;
  language: string;
  category: LanguageCategory;
  extensions: string[];
  binary: string;
  resolvedPath: string | null;
  version: string | null;
  status: ToolchainStatus;
  runtimeType: string;
  buildSystems: string[];
  debuggerSupport: string;
  androidTargetNote: string;
  targetArch: string[];
  installRecipe: string;
  sha256Policy: string;
  isCoreRuntime: boolean;
  lastTestedAt?: string;
  lastTestPassed?: boolean;
  lastTestMs?: number;
  lastTestMessage?: string;
}

export interface BuildToolInfo {
  id: string;
  name: string;
  binary: string;
  resolvedPath: string | null;
  version: string | null;
  installed: boolean;
  purpose: string;
}

export interface DebuggerToolInfo {
  id: string;
  name: string;
  binary: string;
  resolvedPath: string | null;
  version: string | null;
  installed: boolean;
  languages: string[];
  mode: 'interactive-bridge' | 'native' | 'unavailable';
  note: string;
}

export interface SystemMetrics {
  platform: string;
  arch: string;
  release: string;
  hostname: string;
  nodeVersion: string;
  cpuCount: number;
  totalMemMb: number;
  freeMemMb: number;
  usedMemMb: number;
  uptimeSec: number;
  workspaceRoot: string;
  workspaceBytes: number;
  tempBytes: number;
  projectCount: number;
  androidPrimaryTarget: string;
  environmentNotice: string;
}

export interface ProjectSummary {
  id: string;
  name: string;
  language: string;
  template: string;
  description: string;
  entryFile: string;
  fileCount: number;
  sizeBytes: number;
  updatedAt: string;
  hasGit: boolean;
  gitBranch?: string;
  isScaffoldOnly?: boolean;
}

export interface FileNode {
  name: string;
  path: string;
  type: 'file' | 'directory';
  size?: number;
  updatedAt?: string;
  children?: FileNode[];
}

export interface SearchMatch {
  path: string;
  line: number;
  column: number;
  preview: string;
}

export interface DiagnosticItem {
  file: string;
  line: number;
  column: number;
  severity: 'error' | 'warning' | 'info';
  message: string;
  source: string;
}

export interface BuildProfile {
  name: string;
  mode: 'debug' | 'release';
  compilerFlags: string;
  linkerFlags: string;
  entryFile: string;
  buildSystem: 'auto' | 'make' | 'gcc' | 'g++' | 'python' | 'node' | 'tsc' | 'bash' | 'perl' | 'sqlite';
  env: Record<string, string>;
  timeoutMs: number;
}

export interface BuildConfig {
  activeProfile: string;
  profiles: BuildProfile[];
}

export interface ArtifactInfo {
  name: string;
  path: string;
  sizeBytes: number;
  modifiedAt: string;
  kind: 'binary' | 'bundle' | 'database' | 'report' | 'other';
  sha256: string;
}

export interface ExecutionResult {
  execId: string;
  ok: boolean;
  action: 'build' | 'run';
  toolchain: string;
  commandDisplay: string;
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  cancelled: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
  diagnostics: DiagnosticItem[];
  artifacts: ArtifactInfo[];
  sqlResult?: {
    columns: string[];
    rows: unknown[][];
    statementCount: number;
  }[];
  errorMessage?: string;
}

export interface RunEvent {
  type: 'status' | 'compiled' | 'compile_error' | 'stdout' | 'stderr' | 'stdin_echo' | 'sql_result' | 'preview_ready' | 'exited' | 'error';
  message?: string;
  toolchain?: string;
  commandDisplay?: string;
  durationMs?: number;
  cached?: boolean;
  text?: string;
  stderr?: string;
  diagnostics?: DiagnosticItem[];
  artifacts?: ArtifactInfo[];
  sqlResult?: {
    columns: string[];
    rows: unknown[][];
    statementCount: number;
  }[];
  previewFile?: string;
  exitCode?: number | null;
  signal?: string | null;
  timedOut?: boolean;
  cancelled?: boolean;
  error?: string;
}

export interface GitFileChange {
  path: string;
  status: string;
  staged: boolean;
}

export interface GitCommit {
  hash: string;
  shortHash: string;
  author: string;
  date: string;
  message: string;
}

export interface GitStatus {
  initialized: boolean;
  branch: string;
  branches: string[];
  changes: GitFileChange[];
  recentCommits: GitCommit[];
  error?: string;
}

export interface PluginManifest {
  id: string;
  name: string;
  version: string;
  language: string;
  category: LanguageCategory;
  supportedArchitectures: string[];
  extensions: string[];
  dependencies: string[];
  installCommand: string;
  buildCommand: string;
  runCommand: string;
  features: string[];
  minAndroidApi: number;
  sha256?: string;
  verifiedHash: boolean;
  installedAt: string;
  source: 'builtin' | 'user';
}

export interface PackageDependency {
  name: string;
  version: string;
  scope: 'dependencies' | 'devDependencies' | 'stdlib' | 'cached';
  source: string;
}

export interface PackagesOverview {
  projectId: string | null;
  npmAvailable: boolean;
  npmVersion: string | null;
  pipAvailable: boolean;
  pipVersion: string | null;
  npmDependencies: PackageDependency[];
  pythonModules: PackageDependency[];
  cachedArtifacts: {
    name: string;
    version: string;
    sha256: string;
    sizeBytes: number;
    verifiedAt: string;
  }[];
  cacheDir: string;
}

export interface DebugFrame {
  index: number;
  file: string;
  line: number;
  function: string;
}

export interface DebugVariable {
  name: string;
  value: string;
  type: string;
  scope: 'local' | 'global';
}

export interface DebugEvent {
  type: 'ready' | 'paused' | 'stdout' | 'stderr' | 'exception' | 'eval_result' | 'exited' | 'error';
  file?: string;
  line?: number;
  function?: string;
  frames?: DebugFrame[];
  variables?: DebugVariable[];
  text?: string;
  expression?: string;
  result?: string;
  error?: string;
  exitCode?: number;
}

export interface TerminalSessionInfo {
  id: string;
  title: string;
  cwd: string;
  createdAt: string;
  alive: boolean;
  exitCode: number | null;
  lastCommand?: string;
  ptyMode?: boolean;
}

export interface GitRemoteInfo {
  name: string;
  url: string;
}

export interface CloudBuildJob {
  id: string;
  projectId: string;
  projectName: string;
  target: string;
  endpointOrigin: string;
  status: 'queued' | 'uploading' | 'building' | 'completed' | 'failed' | 'cancelled';
  createdAt: string;
  updatedAt: string;
  archiveBytes: number;
  archiveSha256: string;
  logs: string[];
  artifactName?: string;
  error?: string;
}

export interface CompatibilityTestResult {
  toolchainId: string;
  language: string;
  status: 'pass' | 'fail' | 'skipped';
  durationMs: number;
  command: string;
  outputPreview: string;
  message: string;
  testedAt: string;
}

export type AccentColorId = 'cobalt' | 'emerald' | 'amber' | 'violet' | 'rose';

export interface AppSettings {
  theme: 'dark' | 'light';
  accent: AccentColorId;
  fontSize: number;
  tabSize: number;
  wordWrap: boolean;
  autosave: boolean;
  lineNumbers: boolean;
  execTimeoutSec: number;
  cloudBuildEnabled: boolean;
  cloudBuildUrl: string;
  aiAssistantEnabled: boolean;
  aiProvider: string;
  aiEndpoint: string;
}
