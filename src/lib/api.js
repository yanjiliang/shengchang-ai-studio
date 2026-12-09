async function apiRequest(path, options = {}) {
  const response = await fetch(path, { ...options, headers: options.body ? { 'Content-Type': 'application/json', ...options.headers } : options.headers });
  const payload = await response.json().catch(() => ({}));
  // 带上 status / code / field（400 LLM_CONFIG_INVALID 指明哪个输入框）/ 整个响应体（如 409 VOICE_NOT_READY 的 missingVoiceRoles）。
  if (!response.ok) throw Object.assign(new Error(payload.error || payload.message || `请求失败 (${response.status})`), { status: response.status, code: payload.code || '', field: payload.field || '', payload });
  return payload;
}

export const api = {
  health: () => apiRequest('/api/health'),
  getConfig: () => apiRequest('/api/config'),
  saveConfig: (config) => apiRequest('/api/config', { method: 'PUT', body: JSON.stringify(config) }),
  testLlm: (config) => apiRequest('/api/config/test-llm', { method: 'POST', body: JSON.stringify(config) }),
  testSfx: (config) => apiRequest('/api/config/test-sfx', { method: 'POST', body: JSON.stringify(config) }),
  testTts: (config) => apiRequest('/api/config/test-tts', { method: 'POST', body: JSON.stringify(config) }),
  testAsr: (config) => apiRequest('/api/config/test-asr', { method: 'POST', body: JSON.stringify(config) }),
  listProjects: ({ includeArchived = false } = {}) => apiRequest(`/api/projects${includeArchived ? '?includeArchived=1' : ''}`),
  createProject: (input) => apiRequest('/api/projects', { method: 'POST', body: JSON.stringify(input) }),
  getProject: (projectId) => apiRequest(`/api/projects/${projectId}`),
  saveProject: (projectId, input) => apiRequest(`/api/projects/${projectId}`, { method: 'PUT', body: JSON.stringify(input) }),
  updateProjectMeta: (projectId, patch) => apiRequest(`/api/projects/${projectId}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  archiveProject: (projectId) => apiRequest(`/api/projects/${projectId}`, { method: 'DELETE' }),
  restoreProject: (projectId) => apiRequest(`/api/projects/${projectId}/restore`, { method: 'POST' }),
  deleteProjectPermanently: (projectId) => apiRequest(`/api/projects/${projectId}?permanent=1`, { method: 'DELETE' }),
  analyzeNovel: (projectId, input) => apiRequest(`/api/projects/${projectId}/analyze`, { method: 'POST', body: JSON.stringify(input) }),
  reanalyzeScene: (projectId, sceneId, input = {}) => apiRequest(`/api/projects/${projectId}/scenes/${encodeURIComponent(sceneId)}/reanalyze`, { method: 'POST', body: JSON.stringify(input) }),
  createBookImport: (projectId, input) => apiRequest(`/api/projects/${projectId}/book-imports`, { method: 'POST', body: JSON.stringify(input) }),
  listBookImports: (projectId) => apiRequest(`/api/projects/${projectId}/book-imports`),
  getBookImport: (bookId) => apiRequest(`/api/book-imports/${bookId}`),
  getBookChapter: (bookId, chapterIndex) => apiRequest(`/api/book-imports/${bookId}/chapters/${chapterIndex}`),
  importBookChapter: (bookId, chapterIndex, input = {}) => apiRequest(`/api/book-imports/${bookId}/chapters/${chapterIndex}/import`, { method: 'POST', body: JSON.stringify(input) }),
  reanalyzeBookChapter: (bookId, chapterIndex, input = {}) => apiRequest(`/api/book-imports/${bookId}/chapters/${chapterIndex}/reanalyze`, { method: 'POST', body: JSON.stringify(input) }),
  deleteBookImport: (bookId) => apiRequest(`/api/book-imports/${bookId}`, { method: 'DELETE' }),
  listTasks: (projectId, { limit } = {}) => apiRequest(`/api/projects/${projectId}/tasks${limit ? `?limit=${limit}` : ''}`),
  getMediaReport: (projectId) => apiRequest(`/api/projects/${projectId}/media-report`),
  mediaPeaks: (url) => apiRequest(`/api/media/peaks?url=${encodeURIComponent(url)}`),
  generate: (input) => apiRequest('/api/generate', { method: 'POST', body: JSON.stringify(input) }),
  getTask: (taskId) => apiRequest(`/api/tasks/${taskId}`),
  cancelTask: (taskId) => apiRequest(`/api/tasks/${taskId}/cancel`, { method: 'POST' }),
  retryTask: (taskId) => apiRequest(`/api/tasks/${taskId}/retry`, { method: 'POST' }),
  exportScene: (projectId, sceneId) => apiRequest(`/api/projects/${projectId}/export-scene`, { method: 'POST', body: JSON.stringify({ sceneId }) }),
  previewScene: (projectId, sceneId) => apiRequest(`/api/projects/${projectId}/preview-scene`, { method: 'POST', body: JSON.stringify({ sceneId }) }),
  exportEpisode: (projectId, options = {}) => apiRequest(`/api/projects/${projectId}/export-episode`, { method: 'POST', ...(options && (options.episodeId || options.sceneIds?.length) ? { body: JSON.stringify(options) } : {}) }),
  exportM4b: (projectId, options = {}) => apiRequest(`/api/projects/${projectId}/export-m4b`, { method: 'POST', body: JSON.stringify(options || {}) }),
  exportVideo: (projectId, options = {}) => apiRequest(`/api/projects/${projectId}/export-video`, { method: 'POST', body: JSON.stringify(options || {}) }),
  subtitleUrl: (projectId, { format = 'srt', episodeId = '', sceneId = '', includeSpeaker = true, preview = false } = {}) => {
    const params = new URLSearchParams({ format });
    if (episodeId) params.set('episodeId', episodeId);
    if (sceneId) params.set('sceneId', sceneId);
    params.set('includeSpeaker', includeSpeaker ? '1' : '0');
    if (preview) params.set('preview', '1');
    return `/api/projects/${encodeURIComponent(projectId)}/subtitles?${params.toString()}`;
  },
  previewSubtitles: (projectId, options = {}) => apiRequest(api.subtitleUrl(projectId, { ...options, preview: true })),
  uploadCover: async (projectId, file) => {
    const response = await fetch(`/api/projects/${encodeURIComponent(projectId)}/cover`, {
      method: 'POST',
      headers: { 'Content-Type': file.type || 'image/png', 'X-File-Name': encodeURIComponent(file.name || 'cover.png') },
      body: await file.arrayBuffer(),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.error || '封面上传失败');
    return payload;
  },
  deleteCover: (projectId) => apiRequest(`/api/projects/${encodeURIComponent(projectId)}/cover`, { method: 'DELETE' }),
  listProjectExports: (projectId) => apiRequest(`/api/projects/${projectId}/exports`),
  listAllExports: () => apiRequest('/api/exports'),
  deleteProjectExport: (projectId, exportId) => apiRequest(`/api/projects/${projectId}/exports/${encodeURIComponent(exportId)}`, { method: 'DELETE' }),
  getStorageSummary: () => apiRequest('/api/storage/summary'),
  cleanupStorage: (options = {}) => apiRequest('/api/storage/cleanup', { method: 'POST', body: JSON.stringify(options) }),
  saveEpisodes: (projectId, episodes) => apiRequest(`/api/projects/${projectId}/episodes`, { method: 'PUT', body: JSON.stringify({ episodes }) }),
  autoGroupEpisodes: (projectId, options = {}) => apiRequest(`/api/projects/${projectId}/episodes/auto-group`, { method: 'POST', body: JSON.stringify(options) }),
  oneClick: (projectId) => apiRequest(`/api/projects/${projectId}/one-click`, { method: 'POST' }),
  oneClickEstimate: (projectId) => apiRequest(`/api/projects/${projectId}/one-click-estimate`, { method: 'POST' }),
  designVoice: (input) => apiRequest('/api/voices/design', { method: 'POST', body: JSON.stringify(input) }),
  listVoiceLibrary: () => apiRequest('/api/voice-library'),
  saveToVoiceLibrary: (input) => apiRequest('/api/voice-library', { method: 'POST', body: JSON.stringify(input) }),
  updateVoiceLibraryItem: (voiceId, patch) => apiRequest(`/api/voice-library/${encodeURIComponent(voiceId)}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  deleteVoiceLibraryItem: (voiceId) => apiRequest(`/api/voice-library/${encodeURIComponent(voiceId)}`, { method: 'DELETE' }),
  builtinAssets: () => apiRequest('/api/assets/builtin'),
  recommendSound: (projectId, lineId) => apiRequest(`/api/assets/recommend?projectId=${projectId}&lineId=${lineId}`),
  deleteAsset: (url) => apiRequest(`/api/assets?url=${encodeURIComponent(url)}`, { method: 'DELETE' }),
  uploadAsset: async (file) => {
    const response = await fetch('/api/assets/upload', { method: 'POST', headers: { 'Content-Type': file.type || 'audio/wav', 'X-File-Name': encodeURIComponent(file.name) }, body: await file.arrayBuffer() });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.error || '素材上传失败');
    return payload;
  },
};

// Poll with backoff (350ms → 2s cap) and an overall deadline so a stuck
// server-side task surfaces as an error instead of spinning forever.
// getTask/sleep are injectable so node:test can drive the state machine.
export async function waitForTask(taskId, onProgress, { timeoutMs = 30 * 60 * 1000, getTask = () => api.getTask(taskId), sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {}) {
  const deadline = Date.now() + timeoutMs;
  let delay = 350;
  for (;;) {
    const task = await getTask();
    onProgress?.(task);
    if (task.status === 'completed') return task;
    if (task.status === 'failed') throw new Error(task.error || '生成失败');
    if (task.status === 'cancelled') throw new Error('任务已取消');
    if (Date.now() > deadline) throw new Error('等待任务超时，请在任务列表中查看状态或重试');
    await sleep(delay);
    delay = Math.min(2000, Math.round(delay * 1.5));
  }
}
