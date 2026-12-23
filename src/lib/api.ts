import type {
  ArtifactInfo,
  BuildConfig,
  BuildToolInfo,
  CloudBuildJob,
  CompatibilityTestResult,
  DebuggerToolInfo,
  ExecutionResult,
  FileNode,
  GitRemoteInfo,
  GitStatus,
  PackagesOverview,
  PluginManifest,
  ProjectSummary,
  SearchMatch,
  SystemMetrics,
  TerminalSessionInfo,
  ToolchainInfo,
} from '../../shared/types';

import { getFreshIdToken } from './firebase';

async function request<T>(url: string, options?: RequestInit, retryAuth = true): Promise<T> {
  const token = await getFreshIdToken(false);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'X-Requested-With': 'uade-ide',
    ...((options?.headers as Record<string, string>) || {}),
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  const res = await fetch(url, {
    ...options,
    headers,
  });
  if (res.status === 401 && retryAuth && token) {
    const refreshed = await getFreshIdToken(true);
    if (refreshed) {
      headers.Authorization = `Bearer ${refreshed}`;
      const retryRes = await fetch(url, { ...options, headers });
      const retryText = await retryRes.text();
      let retryData: any = null;
      try {
        retryData = retryText ? JSON.parse(retryText) : null;
      } catch {
        retryData = { error: retryText };
      }
      if (!retryRes.ok) {
        throw new Error(retryData?.error || retryData?.reason || `Request failed (${retryRes.status})`);
      }
      return retryData as T;
    }
  }
  const text = await res.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { error: text };
  }
  if (!res.ok) {
    throw new Error(data?.error || data?.reason || `Request failed (${res.status})`);
  }
  return data as T;
}

export async function downloadWithAuth(url: string, fallbackFilename: string): Promise<void> {
  const token = await getFreshIdToken(false);
  const headers: Record<string, string> = { 'X-Requested-With': 'uade-ide' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(url, { headers });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    let msg = `Download failed (${res.status})`;
    try {
      const parsed = JSON.parse(text);
      if (parsed.error) msg = parsed.error;
    } catch {
      if (text) msg = text.slice(0, 200);
    }
    throw new Error(msg);
  }
  const blob = await res.blob();
  const objUrl = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = objUrl;
  const cd = res.headers.get('content-disposition') || '';
  const m = /filename="([^"]+)"/.exec(cd);
  a.download = m ? m[1] : fallbackFilename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(objUrl), 5000);
}

export interface ProjectTemplateSummary {
  id: string;
  name: string;
  language: string;
  description: string;
  entryFile: string;
  isScaffoldOnly: boolean;
}

export interface ToolchainsResponse {
  toolchains: ToolchainInfo[];
  buildTools: BuildToolInfo[];
  debuggers: DebuggerToolInfo[];
  plugins: PluginManifest[];
}

export const api = {
  getMe: () =>
    request<{ uid: string; email: string; emailVerified: boolean; name?: string; isAdmin: boolean }>('/api/auth/me'),
  getStreamTicket: (scope: 'run-stream' | 'terminal-stream' | 'debug-stream' | 'preview', resourceId: string) =>
    request<{ ticket: string; expiresAt: number }>('/api/auth/stream-ticket', {
      method: 'POST',
      body: JSON.stringify({ scope, resourceId }),
    }),
  getSystem: () => request<SystemMetrics>('/api/system'),
  getTemplates: () => request<ProjectTemplateSummary[]>('/api/templates'),
  getProjects: () => request<ProjectSummary[]>('/api/projects'),
  createProject: (body: { name: string; templateId?: string; language?: string; description?: string }) =>
    request<{ id: string }>('/api/projects', { method: 'POST', body: JSON.stringify(body) }),
  deleteProject: (id: string) => request<{ ok: boolean }>(`/api/projects/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  getProjectFiles: (id: string) =>
    request<{
      tree: FileNode[];
      meta: { name: string; language: string; template: string; description: string; entryFile: string; isScaffoldOnly: boolean };
      artifacts: ArtifactInfo[];
    }>(`/api/projects/${encodeURIComponent(id)}/files`),
  readFile: (id: string, path: string) =>
    request<{ path: string; content: string; size: number; updatedAt: string }>(
      `/api/projects/${encodeURIComponent(id)}/file?path=${encodeURIComponent(path)}`
    ),
  saveFile: (id: string, path: string, content: string, baseMtime?: string) =>
    request<{ ok: boolean; path: string; size: number; updatedAt?: string }>(`/api/projects/${encodeURIComponent(id)}/file`, {
      method: 'PUT',
      body: JSON.stringify({ path, content, ...(baseMtime ? { baseMtime } : {}) }),
    }),
  mkdir: (id: string, path: string) =>
    request<{ ok: boolean }>(`/api/projects/${encodeURIComponent(id)}/mkdir`, {
      method: 'POST',
      body: JSON.stringify({ path }),
    }),
  renameFile: (id: string, from: string, to: string) =>
    request<{ ok: boolean }>(`/api/projects/${encodeURIComponent(id)}/rename`, {
      method: 'POST',
      body: JSON.stringify({ from, to }),
    }),
  deleteFile: (id: string, path: string) =>
    request<{ ok: boolean }>(`/api/projects/${encodeURIComponent(id)}/file?path=${encodeURIComponent(path)}`, {
      method: 'DELETE',
    }),
  uploadFile: (id: string, path: string, content: string) =>
    request<{ ok: boolean; path: string }>(`/api/projects/${encodeURIComponent(id)}/upload`, {
      method: 'POST',
      body: JSON.stringify({ path, content }),
    }),
  searchProject: (id: string, q: string) =>
    request<SearchMatch[]>(`/api/projects/${encodeURIComponent(id)}/search?q=${encodeURIComponent(q)}`),

  getBuildConfig: (id: string) => request<BuildConfig>(`/api/projects/${encodeURIComponent(id)}/build-config`),
  saveBuildConfig: (id: string, config: BuildConfig) =>
    request<{ ok: boolean }>(`/api/projects/${encodeURIComponent(id)}/build-config`, {
      method: 'PUT',
      body: JSON.stringify(config),
    }),
  buildProject: (id: string, body: { entryFile?: string; timeoutMs?: number; execId?: string }) =>
    request<ExecutionResult>(`/api/projects/${encodeURIComponent(id)}/build`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  runProject: (id: string, body: { entryFile?: string; stdin?: string; timeoutMs?: number; execId?: string }) =>
    request<ExecutionResult>(`/api/projects/${encodeURIComponent(id)}/run`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  cancelExecution: (execId: string) =>
    request<{ ok: boolean }>(`/api/executions/${encodeURIComponent(execId)}/cancel`, { method: 'POST' }),
  startInteractiveRun: (body: {
    projectId: string;
    entryFile?: string;
    initialStdin?: string;
    timeoutMs?: number;
    artifactName?: string;
  }) =>
    request<{ id: string }>('/api/runs/start', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  sendRunInput: (runId: string, body: { data?: string; eof?: boolean }) =>
    request<{ ok: boolean }>(`/api/runs/${encodeURIComponent(runId)}/input`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  killRun: (runId: string) =>
    request<{ ok: boolean }>(`/api/runs/${encodeURIComponent(runId)}/kill`, { method: 'POST' }),
  getArtifactDownloadUrl: (projectId: string, artifactName: string) =>
    `/api/projects/${encodeURIComponent(projectId)}/artifacts/${encodeURIComponent(artifactName)}`,

  getToolchains: () => request<ToolchainsResponse>('/api/toolchains'),
  probeToolchains: () => request<ToolchainsResponse>('/api/toolchains/probe', { method: 'POST' }),
  testToolchains: () =>
    request<ToolchainsResponse & { results: CompatibilityTestResult[] }>('/api/toolchains/test', { method: 'POST' }),
  installPlugin: (manifest: Partial<PluginManifest>) =>
    request<PluginManifest>('/api/plugins', { method: 'POST', body: JSON.stringify(manifest) }),
  removePlugin: (id: string) => request<{ ok: boolean }>(`/api/plugins/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  getPackages: (projectId?: string | null) =>
    request<PackagesOverview>(`/api/packages${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ''}`),
  cachePackage: (body: { name: string; version: string; payload: string }) =>
    request<{ name: string; version: string; sha256: string; sizeBytes: number; verifiedAt: string }>(
      '/api/packages/cache',
      { method: 'POST', body: JSON.stringify(body) }
    ),
  removeCachedPackage: (key: string) =>
    request<{ ok: boolean }>(`/api/packages/cache/${encodeURIComponent(key)}`, { method: 'DELETE' }),
  npmInstall: (projectId: string, packageName: string) =>
    request<{ ok: boolean; stdout: string; stderr: string; exitCode: number | null; durationMs: number }>(
      '/api/packages/npm-install',
      { method: 'POST', body: JSON.stringify({ projectId, packageName }) }
    ),

  getGitStatus: (id: string) => request<GitStatus>(`/api/projects/${encodeURIComponent(id)}/git/status`),
  gitInit: (id: string) => request<{ ok: boolean; stdout: string; stderr: string }>(`/api/projects/${encodeURIComponent(id)}/git/init`, { method: 'POST' }),
  gitStage: (id: string, path?: string) =>
    request<{ ok: boolean }>(`/api/projects/${encodeURIComponent(id)}/git/stage`, {
      method: 'POST',
      body: JSON.stringify({ path }),
    }),
  gitUnstage: (id: string, path: string) =>
    request<{ ok: boolean }>(`/api/projects/${encodeURIComponent(id)}/git/unstage`, {
      method: 'POST',
      body: JSON.stringify({ path }),
    }),
  gitCommit: (id: string, message: string) =>
    request<{ ok: boolean; stdout: string; stderr: string }>(`/api/projects/${encodeURIComponent(id)}/git/commit`, {
      method: 'POST',
      body: JSON.stringify({ message }),
    }),
  gitDiff: (id: string, path?: string) =>
    request<{ diff: string }>(`/api/projects/${encodeURIComponent(id)}/git/diff${path ? `?path=${encodeURIComponent(path)}` : ''}`),
  gitBranch: (id: string, name: string, create: boolean) =>
    request<{ ok: boolean; stdout: string; stderr: string }>(`/api/projects/${encodeURIComponent(id)}/git/branch`, {
      method: 'POST',
      body: JSON.stringify({ name, create }),
    }),

  listTerminals: () => request<TerminalSessionInfo[]>('/api/terminal/sessions'),
  createTerminal: (body: { title?: string; projectId?: string }) =>
    request<TerminalSessionInfo>('/api/terminal/sessions', { method: 'POST', body: JSON.stringify(body) }),
  terminalInput: (sid: string, data: string) =>
    request<{ ok: boolean }>(`/api/terminal/sessions/${encodeURIComponent(sid)}/input`, {
      method: 'POST',
      body: JSON.stringify({ data }),
    }),
  terminalResize: (sid: string, cols: number, rows: number) =>
    request<{ ok: boolean }>(`/api/terminal/sessions/${encodeURIComponent(sid)}/resize`, {
      method: 'POST',
      body: JSON.stringify({ cols, rows }),
    }),
  terminalInterrupt: (sid: string) =>
    request<{ ok: boolean }>(`/api/terminal/sessions/${encodeURIComponent(sid)}/interrupt`, { method: 'POST' }),
  deleteTerminal: (sid: string) =>
    request<{ ok: boolean }>(`/api/terminal/sessions/${encodeURIComponent(sid)}`, { method: 'DELETE' }),

  importProjectZip: (name: string, zipBase64: string) =>
    request<{ id: string; extractedFiles: number }>('/api/projects/import', {
      method: 'POST',
      body: JSON.stringify({ name, zipBase64 }),
    }),
  importProjectFolder: (name: string, files: { path: string; content: string }[]) =>
    request<{ id: string; fileCount: number; language: string; entryFile: string }>('/api/projects/import-folder', {
      method: 'POST',
      body: JSON.stringify({ name, files }),
    }),
  gitRemotes: (id: string) => request<GitRemoteInfo[]>(`/api/projects/${encodeURIComponent(id)}/git/remotes`),
  gitClone: (body: { name: string; url: string; token?: string }) =>
    request<{ id: string; ok: boolean; stdout: string; stderr: string }>('/api/projects/git/clone', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  gitPull: (id: string, body: { remote?: string; branch?: string; token?: string }) =>
    request<{ ok: boolean; stdout: string; stderr: string }>(`/api/projects/${encodeURIComponent(id)}/git/pull`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  gitPush: (id: string, body: { remote?: string; branch?: string; token?: string }) =>
    request<{ ok: boolean; stdout: string; stderr: string }>(`/api/projects/${encodeURIComponent(id)}/git/push`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  listCloudBuilds: () => request<CloudBuildJob[]>('/api/cloud-builds'),
  dispatchCloudBuild: (body: { projectId: string; target: string; endpointUrl: string; bearerToken?: string }) =>
    request<CloudBuildJob>('/api/cloud-builds/dispatch', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  cancelCloudBuild: (jobId: string) =>
    request<{ ok: boolean }>(`/api/cloud-builds/${encodeURIComponent(jobId)}/cancel`, { method: 'POST' }),

  startDebug: (body: { projectId: string; entryFile: string; breakpoints: Record<string, number[]> }) =>
    request<{ id: string }>('/api/debug/start', { method: 'POST', body: JSON.stringify(body) }),
  debugCommand: (did: string, cmd: Record<string, unknown>) =>
    request<{ ok: boolean; error?: string }>(`/api/debug/${encodeURIComponent(did)}/command`, {
      method: 'POST',
      body: JSON.stringify(cmd),
    }),

  cleanupTemp: () =>
    request<{ ok: boolean; reclaimedBytes: number; tempBytes: number }>('/api/settings/cleanup', { method: 'POST' }),
  checkRemoteBuildUrl: (url: string) =>
    request<{ valid: boolean; origin?: string; note?: string; reason?: string }>('/api/settings/remote-check', {
      method: 'POST',
      body: JSON.stringify({ url }),
    }),

  // Launch & Account APIs
  getQuotas: () =>
    request<{
      freeTierQuotaBytes: number;
      usedBytes: number;
      activeUserCount: number;
      totalWorkspaceBytes: number;
      estimatedMonthlyCostPerActiveUserUsd: number;
      costModelNote: string;
    }>('/api/account/quotas'),
  deleteAccount: (confirm: string) =>
    request<{ ok: boolean; deletedBytes: number; deletedFeedback: number }>('/api/account', {
      method: 'DELETE',
      body: JSON.stringify({ confirm }),
    }),
  submitFeedback: (body: { category: 'bug' | 'feature' | 'performance' | 'other'; message: string; route?: string }) =>
    request<{ ok: boolean; id: string; createdAt: string }>('/api/feedback', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  getAdminOverview: () =>
    request<{
      freeTierQuotaBytes: number;
      usedBytes: number;
      activeUserCount: number;
      totalWorkspaceBytes: number;
      estimatedMonthlyCostPerActiveUserUsd: number;
      costModelNote: string;
      live: { runs: number; terminals: number; debuggers: number };
      feedback: { id: string; uid: string; category: string; message: string; route?: string; createdAt: string }[];
      recentIssues: { ts: string; level: string; event: string; message?: string; meta?: Record<string, unknown> }[];
    }>('/api/admin/overview'),
};
