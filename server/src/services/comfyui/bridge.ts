import WebSocket from 'ws';
import { broadcastToWorkspace } from '../ws-broadcast.js';
import { plog, redact } from '../../lib/provider-log.js';

import { ProviderError } from '../../lib/http-errors.js';
export interface ComfyUIStatus {
  connected: boolean;
  url: string;
  queueRemaining: number;
  queueRunning: number;
  currentPromptId: string | null;
}

export interface ComfyUIWorkflow {
  id: string;
  /** Owning workspace; workflows are listed and changed only within it. */
  workspaceId: string;
  name: string;
  description: string;
  workflow: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

interface ComfyUIMessage {
  type: string;
  data?: Record<string, unknown>;
}

interface QueueResponse {
  prompt_id: string;
  number: number;
  node_errors: Record<string, unknown>;
}

interface HistoryEntry {
  prompt: [number, string, Record<string, unknown>, Record<string, unknown>];
  outputs: Record<string, { images?: { filename: string; subfolder: string; type: string }[] }>;
  status: { status_str: string; completed: boolean };
}

/**
 * Default workflow template that loads an uploaded image and passes it
 * through a KSampler for img2img processing. The `__IMAGE_URL__` and
 * `__NODE_ID__` placeholders are replaced by sendToComfyUI().
 */
const DEFAULT_IMG2IMG_WORKFLOW: Record<string, unknown> = {
  '1': {
    class_type: 'LoadImage',
    inputs: {
      image: '__IMAGE_URL__',
      upload: 'image',
    },
  },
  '2': {
    class_type: 'VAEEncode',
    inputs: {
      pixels: ['1', 0],
      vae: ['4', 2],
    },
  },
  '3': {
    class_type: 'KSampler',
    inputs: {
      model: ['4', 0],
      positive: ['5', 0],
      negative: ['6', 0],
      latent_image: ['2', 0],
      seed: Math.floor(Math.random() * 1e15),
      steps: 20,
      cfg: 7,
      sampler_name: 'euler',
      scheduler: 'normal',
      denoise: 0.5,
    },
  },
  '4': {
    class_type: 'CheckpointLoaderSimple',
    inputs: {
      ckpt_name: 'v1-5-pruned-emaonly.safetensors',
    },
  },
  '5': {
    class_type: 'CLIPTextEncode',
    inputs: {
      text: 'high quality, detailed',
      clip: ['4', 1],
    },
  },
  '6': {
    class_type: 'CLIPTextEncode',
    inputs: {
      text: 'low quality, blurry',
      clip: ['4', 1],
    },
  },
  '7': {
    class_type: 'VAEDecode',
    inputs: {
      samples: ['3', 0],
      vae: ['4', 2],
    },
  },
  '8': {
    class_type: 'SaveImage',
    inputs: {
      images: ['7', 0],
      filename_prefix: 'flimmer',
    },
  },
};

export class ComfyUIBridge {
  private ws: WebSocket | null = null;
  private url: string;
  private httpBase: string;
  private clientId = `flimmer-${Date.now()}`;
  private queueRemaining = 0;
  private queueRunning = 0;
  private currentPromptId: string | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private workspaceSubscriptions = new Map<string, string>(); // promptId -> workspaceId
  private nodeSubscriptions = new Map<string, string>(); // promptId -> nodeId (canvas node)

  // In-memory workflow storage
  private savedWorkflows: ComfyUIWorkflow[] = [];

  constructor() {
    const envUrl = process.env.COMFYUI_WS_URL || 'ws://localhost:8188/ws';
    this.url = envUrl;
    this.httpBase = envUrl
      .replace(/^ws:/, 'http:')
      .replace(/^wss:/, 'https:')
      .replace(/\/ws\/?$/, '');
  }

  get connected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  /**
   * Attempt to connect on startup. Failures are silently ignored
   * since ComfyUI may not be running.
   */
  autoConnect(): void {
    plog.log(`ComfyUI auto-connect to ${this.url}...`);
    this.connect().catch(() => {
      plog.log('ComfyUI not available at startup -- will retry on demand');
    });
  }

  connect(url?: string): Promise<void> {
    if (url) {
      // Derive HTTP base from WS URL
      this.url = url;
      this.httpBase = url
        .replace(/^ws:/, 'http:')
        .replace(/^wss:/, 'https:')
        .replace(/\/ws\/?$/, '');
    }

    return new Promise((resolve, reject) => {
      if (this.ws) {
        this.ws.removeAllListeners();
        this.ws.close();
        this.ws = null;
      }

      const wsUrl = `${this.url}?clientId=${this.clientId}`;
      this.ws = new WebSocket(wsUrl);

      const timeout = setTimeout(() => {
        reject(new Error('Connection timeout'));
        this.ws?.close();
      }, 10000);

      this.ws.on('open', () => {
        clearTimeout(timeout);
        plog.log(`ComfyUI connected at ${this.url}`);
        resolve();
      });

      this.ws.on('message', (raw: WebSocket.Data) => {
        try {
          // ComfyUI can send binary preview frames; skip those
          if (typeof raw !== 'string' && !Buffer.isBuffer(raw)) return;
          const text = raw.toString();
          if (!text.startsWith('{')) return;

          const msg: ComfyUIMessage = JSON.parse(text);
          this.handleMessage(msg);
        } catch {
          // Ignore parse errors from binary frames
        }
      });

      this.ws.on('close', () => {
        plog.log('ComfyUI WebSocket closed');
        this.ws = null;
        this.scheduleReconnect();
      });

      this.ws.on('error', (err: Error) => {
        clearTimeout(timeout);
        plog.error('ComfyUI WebSocket error:', err.message);
        if (!this.connected) {
          reject(err);
        }
      });
    });
  }

  disconnect(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      this.ws.removeAllListeners();
      this.ws.close();
      this.ws = null;
    }
    this.currentPromptId = null;
    this.queueRemaining = 0;
    this.queueRunning = 0;
    plog.log('ComfyUI disconnected');
  }

  getStatus(): ComfyUIStatus {
    return {
      connected: this.connected,
      url: this.url,
      queueRemaining: this.queueRemaining,
      queueRunning: this.queueRunning,
      currentPromptId: this.currentPromptId,
    };
  }

  /**
   * Gives ComfyUI a picture as bytes (its own `POST /upload/image`) and returns the name
   * ComfyUI stored it under, which is what a `LoadImage` node takes. ComfyUI is never given an
   * address to fetch (lib/own-media.ts).
   */
  async uploadImage(image: { data: Buffer; filename: string; contentType: string }): Promise<string> {
    const form = new FormData();
    form.append('image', new Blob([new Uint8Array(image.data)], { type: image.contentType }), image.filename);
    form.append('overwrite', 'true');
    const res = await fetch(`${this.httpBase}/upload/image`, { method: 'POST', body: form });
    if (!res.ok) {
      const errBody = await res.text();
      throw new ProviderError('comfyui', `ComfyUI upload error (${res.status}): ${redact(errBody).slice(0, 300)}`);
    }
    const stored = (await res.json()) as { name?: string; subfolder?: string };
    if (!stored.name) throw new Error('ComfyUI did not say what it stored the picture as');
    return stored.subfolder ? `${stored.subfolder}/${stored.name}` : stored.name;
  }

  /**
   * Send a canvas image to ComfyUI for processing: the picture's bytes are uploaded to ComfyUI
   * first, and the workflow gets the name ComfyUI stored them under (`__IMAGE_URL__`, kept as
   * the placeholder's name, and the default template's `LoadImage`).
   * If no workflow JSON is provided, uses the default img2img template.
   * Returns the prompt_id for tracking.
   */
  async sendToComfyUI(
    image: { data: Buffer; filename: string; contentType: string },
    nodeId: string,
    workspaceId: string,
    workflowJson?: Record<string, unknown>,
  ): Promise<QueueResponse> {
    if (!this.connected) {
      throw new Error('ComfyUI is not connected');
    }
    const imageUrl = await this.uploadImage(image);

    // Build the workflow: either use provided one or fill the default template
    let workflow: Record<string, unknown>;
    if (workflowJson) {
      workflow = JSON.parse(JSON.stringify(workflowJson));
      // Replace any placeholder tokens in the workflow
      const walkAndReplace = (obj: Record<string, unknown>) => {
        for (const key of Object.keys(obj)) {
          const val = obj[key];
          if (typeof val === 'string') {
            obj[key] = val
              .replace('__IMAGE_URL__', imageUrl)
              .replace('__NODE_ID__', nodeId);
          } else if (val && typeof val === 'object' && !Array.isArray(val)) {
            walkAndReplace(val as Record<string, unknown>);
          }
        }
      };
      walkAndReplace(workflow);
    } else {
      workflow = JSON.parse(JSON.stringify(DEFAULT_IMG2IMG_WORKFLOW));
      // Set image URL in LoadImage node
      const loadNode = workflow['1'] as Record<string, unknown>;
      const inputs = loadNode.inputs as Record<string, unknown>;
      inputs.image = imageUrl;
    }

    const result = await this.queuePrompt(workflow, workspaceId);

    // Track which canvas node this prompt belongs to
    this.nodeSubscriptions.set(result.prompt_id, nodeId);

    return result;
  }

  async queuePrompt(workflow: Record<string, unknown>, workspaceId?: string): Promise<QueueResponse> {
    const body = {
      prompt: workflow,
      client_id: this.clientId,
    };

    const res = await fetch(`${this.httpBase}/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      const errBody = await res.text();
      throw new ProviderError('comfyui', `ComfyUI queue error (${res.status}): ${redact(errBody).slice(0, 800)}`);
    }

    const data = (await res.json()) as QueueResponse;

    if (workspaceId) {
      this.workspaceSubscriptions.set(data.prompt_id, workspaceId);
    }

    return data;
  }

  async getHistory(promptId: string): Promise<HistoryEntry | null> {
    const res = await fetch(`${this.httpBase}/history/${promptId}`);
    if (!res.ok) return null;

    const data = (await res.json()) as Record<string, HistoryEntry>;
    return data[promptId] || null;
  }

  async getImage(filename: string, subfolder: string, type: string): Promise<Buffer> {
    const params = new URLSearchParams({ filename, subfolder, type });
    const res = await fetch(`${this.httpBase}/view?${params}`);
    if (!res.ok) {
      throw new Error(`Failed to fetch image: ${res.status}`);
    }
    const arrayBuffer = await res.arrayBuffer();
    return Buffer.from(arrayBuffer);
  }

  async getQueue(): Promise<{ queue_running: unknown[]; queue_pending: unknown[] }> {
    const res = await fetch(`${this.httpBase}/queue`);
    if (!res.ok) throw new Error(`Queue fetch failed: ${res.status}`);
    return res.json() as Promise<{ queue_running: unknown[]; queue_pending: unknown[] }>;
  }

  // ---- Workflow storage ----

  getWorkflows(workspaceId?: string): ComfyUIWorkflow[] {
    return workspaceId ? this.savedWorkflows.filter((w) => w.workspaceId === workspaceId) : this.savedWorkflows;
  }

  /** Workspace that queued a prompt through this server (undefined if unknown). */
  getPromptWorkspace(promptId: string): string | undefined {
    return this.workspaceSubscriptions.get(promptId);
  }

  getWorkflow(id: string): ComfyUIWorkflow | undefined {
    return this.savedWorkflows.find((w) => w.id === id);
  }

  saveWorkflow(workflow: ComfyUIWorkflow): ComfyUIWorkflow {
    const idx = this.savedWorkflows.findIndex((w) => w.id === workflow.id);
    if (idx >= 0) {
      this.savedWorkflows[idx] = { ...workflow, updatedAt: new Date().toISOString() };
      return this.savedWorkflows[idx];
    }
    const now = new Date().toISOString();
    const entry = { ...workflow, createdAt: now, updatedAt: now };
    this.savedWorkflows.push(entry);
    return entry;
  }

  deleteWorkflow(id: string): boolean {
    const len = this.savedWorkflows.length;
    this.savedWorkflows = this.savedWorkflows.filter((w) => w.id !== id);
    return this.savedWorkflows.length < len;
  }

  // ---- Internal ----

  private handleMessage(msg: ComfyUIMessage): void {
    switch (msg.type) {
      case 'status': {
        const status = msg.data?.status as { exec_info?: { queue_remaining?: number } } | undefined;
        this.queueRemaining = status?.exec_info?.queue_remaining ?? 0;
        break;
      }

      case 'execution_start': {
        const promptId = msg.data?.prompt_id as string | undefined;
        if (promptId) {
          this.currentPromptId = promptId;
          this.queueRunning = 1;
          const nodeId = this.nodeSubscriptions.get(promptId);
          this.broadcastForPrompt(promptId, {
            type: 'comfyui:execution_start',
            payload: { promptId, nodeId },
          });
        }
        break;
      }

      case 'executing': {
        const promptId = msg.data?.prompt_id as string | undefined;
        const node = msg.data?.node as string | null;
        const canvasNodeId = promptId ? this.nodeSubscriptions.get(promptId) : undefined;
        if (promptId && node) {
          this.broadcastForPrompt(promptId, {
            type: 'comfyui:progress',
            payload: { promptId, node, nodeId: canvasNodeId },
          });
        }
        if (promptId && node === null) {
          // Execution finished for this prompt
          this.currentPromptId = null;
          this.queueRunning = 0;
          this.broadcastForPrompt(promptId, {
            type: 'comfyui:execution_complete',
            payload: { promptId, nodeId: canvasNodeId },
          });
          // Clean up subscriptions
          this.nodeSubscriptions.delete(promptId);
        }
        break;
      }

      case 'progress': {
        const promptId = this.currentPromptId;
        const value = msg.data?.value as number | undefined;
        const max = msg.data?.max as number | undefined;
        if (promptId && value !== undefined && max !== undefined) {
          const canvasNodeId = this.nodeSubscriptions.get(promptId);
          this.broadcastForPrompt(promptId, {
            type: 'comfyui:step_progress',
            payload: { promptId, value, max, nodeId: canvasNodeId },
          });
        }
        break;
      }

      case 'execution_error': {
        const promptId = msg.data?.prompt_id as string | undefined;
        const exception = msg.data?.exception_message as string | undefined;
        if (promptId) {
          this.currentPromptId = null;
          this.queueRunning = 0;
          const canvasNodeId = this.nodeSubscriptions.get(promptId);
          this.broadcastForPrompt(promptId, {
            type: 'comfyui:execution_error',
            payload: { promptId, error: exception || 'Unknown error', nodeId: canvasNodeId },
          });
          this.nodeSubscriptions.delete(promptId);
        }
        break;
      }

      default:
        break;
    }
  }

  private broadcastForPrompt(promptId: string, event: unknown): void {
    const workspaceId = this.workspaceSubscriptions.get(promptId);
    if (workspaceId) {
      broadcastToWorkspace(workspaceId, event);
    }
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.connected) {
        plog.log('Attempting ComfyUI reconnect...');
        this.connect().catch(() => {
          // Will retry via close handler
        });
      }
    }, 5000);
  }
}

export const comfyuiBridge = new ComfyUIBridge();

// Auto-connect on module load if COMFYUI_WS_URL is configured
if (process.env.COMFYUI_WS_URL) {
  comfyuiBridge.autoConnect();
}
