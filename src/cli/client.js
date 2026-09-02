export const DEFAULT_URL = process.env.SONICANVAS_URL || 'http://127.0.0.1:7788';

export class ApiError extends Error {
  constructor(message, { status } = {}) {
    super(message);
    this.status = status;
  }
}

export async function api(path, { method = 'GET', body, baseUrl = DEFAULT_URL } = {}) {
  let res;
  try {
    res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (err) {
    throw new ApiError(
      `cannot reach sonicanvas daemon at ${baseUrl} — start it with: sonicanvas serve (${err.cause?.code || err.message})`
    );
  }
  let json = null;
  try {
    json = await res.json();
  } catch {
    /* non-json response */
  }
  if (!res.ok || json?.ok === false) {
    throw new ApiError(json?.error || `${method} ${path} failed with HTTP ${res.status}`, { status: res.status });
  }
  // 统一信封 {ok:true, data} → 解包（旧裸响应兜底）
  return json && json.ok === true && 'data' in json ? json.data : json;
}

/** Resolve a physical device by id or (partial) name within a list. */
export function findPhysical(list, key) {
  if (!key) return null;
  const byId = list.filter((d) => d.id === key);
  if (byId.length) return byId[0];
  const lower = key.toLowerCase();
  const exact = list.filter((d) => d.name.toLowerCase() === lower);
  if (exact.length) return exact[0];
  const partial = list.filter((d) => d.name.toLowerCase().includes(lower));
  if (partial.length === 1) return partial[0];
  return null;
}
