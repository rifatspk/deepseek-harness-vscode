import { randomUUID } from 'node:crypto';

/** One row of the Host's visible Session list. */
export interface SessionRow {
  sessionId: string;
  updatedAt: number;
  running?: boolean;
  agentAvailable?: boolean;
  blank?: boolean;
  origin?: string;
  parentSessionId?: string;
  cwd?: string;
  projections?: {
    values?: {
      title?: string | null;
      workingDirectory?: string | null;
      agentPreset?: string | null;
    };
  };
}

export interface WorkspaceInfo {
  workspaceId: string;
  path: string;
  title: string;
  sessionIds: string[];
}

interface RpcResponse<T> {
  type?: string;
  rpcId?: string;
  result?: { ok?: boolean; value?: T; error?: { code?: string; message?: string } };
}

export class DshApiError extends Error {
  constructor(
    message: string,
    readonly code = 'DSH_RPC_ERROR'
  ) {
    super(message);
    this.name = 'DshApiError';
  }
}

/**
 * Authenticated client for the `dsh web` Typert Remote API.
 *
 * Every call is one JSON POST to `/api/<namespace>/<method>` with the signed
 * session cookie. Requests carry no Origin header, which the Host's browser
 * fence explicitly accepts for non-browser callers.
 */
export class DshApi {
  constructor(
    private baseUrl: string,
    private cookie: string,
    private readonly log: (line: string) => void = () => {}
  ) {}

  /** Point the client at a restarted server without recreating the caller. */
  update(baseUrl: string, cookie: string): void {
    this.baseUrl = baseUrl;
    this.cookie = cookie;
  }

  async call<T>(method: string, args: Record<string, unknown>): Promise<T> {
    const rpcId = randomUUID();
    const url = `${this.baseUrl}/api/${method}`;
    let response: Response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: this.cookie
        },
        body: JSON.stringify({ type: 'client-request', rpcId, method, payload: { args } }),
        signal: AbortSignal.timeout(20_000)
      });
    } catch (error) {
      throw new DshApiError(
        `Could not reach the dsh web API (${method}): ${error instanceof Error ? error.message : String(error)}`,
        'DSH_API_UNREACHABLE'
      );
    }

    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel();
      throw new DshApiError(
        `The dsh web API rejected the extension session (HTTP ${response.status}).`,
        'DSH_API_UNAUTHORIZED'
      );
    }
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new DshApiError(
        `The dsh web API returned HTTP ${response.status} for ${method}${text ? `: ${text.slice(0, 300)}` : ''}`,
        'DSH_API_HTTP'
      );
    }

    let envelope: RpcResponse<T>;
    try {
      envelope = (await response.json()) as RpcResponse<T>;
    } catch {
      throw new DshApiError(`The dsh web API returned a non-JSON reply for ${method}.`, 'DSH_API_BAD_REPLY');
    }
    if (!envelope || typeof envelope !== 'object' || envelope.type !== 'server-response' || envelope.rpcId !== rpcId) {
      throw new DshApiError(`The dsh web API returned a mismatched reply for ${method}.`, 'DSH_API_BAD_REPLY');
    }
    const result = envelope.result;
    if (!result || result.ok !== true) {
      const message = result?.error?.message ?? 'unknown error';
      const code = result?.error?.code ?? 'DSH_API_ERROR';
      throw new DshApiError(`dsh web ${method} failed (${code}): ${message}`, code);
    }
    return result.value as T;
  }

  async listSessions(): Promise<SessionRow[]> {
    const value = await this.call<{ items?: SessionRow[] }>('session/list', { _request: {} });
    return Array.isArray(value?.items) ? value.items : [];
  }

  async createWorkspace(directory: string): Promise<WorkspaceInfo> {
    const value = await this.call<{ workspace?: WorkspaceInfo; created?: boolean }>('workspace/create', {
      request: { path: directory }
    });
    if (!value?.workspace?.workspaceId) {
      throw new DshApiError('dsh web did not return a workspace identity.', 'DSH_WORKSPACE_MISSING');
    }
    return value.workspace;
  }

  async createSession(request: {
    workspaceId?: string;
    cwd?: string;
    sessionId?: string;
    agentPreset?: string;
  }): Promise<{ sessionId: string; agentPreset?: string }> {
    const value = await this.call<{ sessionId?: string; agentPreset?: string }>('session/create', {
      request
    });
    if (!value?.sessionId) {
      throw new DshApiError('dsh web did not return a session identity.', 'DSH_SESSION_MISSING');
    }
    return { sessionId: value.sessionId, agentPreset: value.agentPreset };
  }
}
