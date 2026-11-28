export type UiPhase = 'idle' | 'starting' | 'ready' | 'error' | 'stopped';

/** Everything the chat surface needs to render. */
export interface UiState {
  phase: UiPhase;
  /** One-line status shown in the overlay and status bar tooltip. */
  message: string;
  /** Optional multi-line diagnostic (logs excerpt, error details). */
  detail?: string;
  folder?: string;
  serverPort?: number;
  uiPort?: number;
  /** Session chosen for this folder, shown in the overlay while starting. */
  session?: {
    id: string;
    mode: 'resume' | 'new';
    title?: string;
  };
  /** Proxy URL the iframe should load; only present when ready. */
  url?: string;
  canRetry: boolean;
}

export function idleState(message = 'Open a folder to use DeepSeek Harness.'): UiState {
  return { phase: 'idle', message, canRetry: false };
}
