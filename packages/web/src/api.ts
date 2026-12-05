import * as Sentry from '@sentry/react';

export class ApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code?: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

// Module-level ref to the current auth token and auth actions, set by AuthContext.
// This avoids passing token/logout through every call site.
interface AuthRef {
  getToken: () => string | null;
  logout: () => void;
  login: (token: string) => void;
  refetchMe: () => Promise<void>;
}

const apiBaseUrl: string = import.meta.env.VITE_API_BASE_URL as string;
if (!apiBaseUrl) {
  throw new Error('VITE_API_BASE_URL is not set');
}

let authRef: AuthRef | null = null;

export function setAuthRef(ref: AuthRef): void {
  authRef = ref;
}

function getBaseUrl(): string {
  return apiBaseUrl;
}

// Only 401 means the refresh cookie is invalid or expired; 429, 5xx and network errors are transient.
type RefreshResult
  = | { kind: 'ok'; accessToken: string }
    | { kind: 'rejected' }
    | { kind: 'transient'; status: number; code?: string; message: string };

async function readErrorBody(res: Response): Promise<{ message: string; code?: string }> {
  try {
    const body = (await res.json()) as { error?: { message?: string; code?: string } };
    return { message: body.error?.message ?? res.statusText, code: body.error?.code };
  }
  catch {
    return { message: res.statusText };
  }
}

async function refreshSession(): Promise<RefreshResult> {
  let res: Response;
  try {
    res = await fetch(`${getBaseUrl()}/v1/auth/refresh`, {
      method: 'POST',
      credentials: 'include',
    });
  }
  catch (err) {
    return { kind: 'transient', status: 0, message: err instanceof Error ? err.message : 'Network error' };
  }

  if (res.status === 401) {
    return { kind: 'rejected' };
  }
  if (!res.ok) {
    const { message, code } = await readErrorBody(res);
    return { kind: 'transient', status: res.status, code, message };
  }

  let body: { accessToken?: unknown } | null = null;
  try {
    body = (await res.json()) as { accessToken?: unknown };
  }
  catch {
    Sentry.captureException(
      new Error(`auth refresh returned ${res.status} with non-JSON body`),
    );
    return { kind: 'rejected' };
  }
  if (typeof body?.accessToken === 'string' && body.accessToken !== '') {
    return { kind: 'ok', accessToken: body.accessToken };
  }
  Sentry.captureMessage(
    'auth refresh returned 2xx without accessToken',
    'warning',
  );
  return { kind: 'rejected' };
}

// Singleton refresh promise so concurrent 401 responses share one refresh call
// rather than each racing to consume the rotating refresh cookie.
// see scenario O.1
let _refreshPromise: Promise<RefreshResult> | null = null;

/** Reset the singleton refresh promise — test use only. */
export function _resetRefreshPromise(): void {
  _refreshPromise = null;
}

async function refreshTokenOnce(): Promise<RefreshResult> {
  if (_refreshPromise) {
    return _refreshPromise;
  }
  _refreshPromise = refreshSession().finally(() => {
    _refreshPromise = null;
  });
  return _refreshPromise;
}

async function request<T>(
  method: string,
  path: string,
  body?: unknown,
  isRetry = false,
  signal?: AbortSignal,
): Promise<T> {
  const token = authRef?.getToken() ?? null;

  const headers: Record<string, string> = {};
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  const res = await fetch(`${getBaseUrl()}/v1${path}`, {
    method,
    headers,
    credentials: 'include',
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal,
  });

  if (res.status === 401 && !isRetry && !path.startsWith('/auth/')) {
    const refresh = await refreshTokenOnce();
    if (refresh.kind === 'ok' && authRef) {
      authRef.login(refresh.accessToken);
      return request<T>(method, path, body, true, signal);
    }
    if (refresh.kind === 'transient') {
      throw new ApiError(refresh.message, refresh.status, refresh.code);
    }
    authRef?.logout();
    window.location.href = '/login';
    throw new Error('Session expired');
  }

  if (!res.ok) {
    let message = res.statusText;
    let code: string | undefined;
    try {
      const errorBody = (await res.json()) as { error?: { message?: string; code?: string }; message?: string };
      message = errorBody.error?.message ?? errorBody.message ?? message;
      code = errorBody.error?.code;
    }
    catch {
      // Use statusText if body isn't JSON
    }
    // 403 INVITE_REQUIRED backstop: re-sync auth state (focus is handled by explicit CTA nudge only)
    if (res.status === 403 && code === 'INVITE_REQUIRED' && authRef) {
      void authRef.refetchMe();
    }
    throw new ApiError(message, res.status, code);
  }

  const contentType = res.headers.get('content-type') ?? '';
  if (res.status === 204 || res.headers.get('content-length') === '0' || !contentType.includes('json')) {
    return undefined as T;
  }

  return res.json() as Promise<T>;
}

export const api = {
  get<T>(path: string, opts?: { signal?: AbortSignal }): Promise<T> {
    return request<T>('GET', path, undefined, false, opts?.signal);
  },
  post<T>(path: string, body?: unknown): Promise<T> {
    return request<T>('POST', path, body);
  },
  patch<T>(path: string, body?: unknown): Promise<T> {
    return request<T>('PATCH', path, body);
  },
  delete<T>(path: string): Promise<T> {
    return request<T>('DELETE', path);
  },
};
