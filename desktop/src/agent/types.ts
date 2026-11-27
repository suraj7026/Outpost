export type ModelRef = { providerId: string; modelId: string };
export type OllamaAuthentication = { state: 'missing' | 'unverified' | 'validated' | 'invalid_key' | 'account_suspended' | 'rate_limited' | 'unavailable';
  quota?: 'available' | 'exhausted'; checkedAt?: number; retryAt?: number };
export type Provider = { id: string; name: string; configured: boolean; storedMethod: 'api_key' | 'oauth' | null;
  authentication?: OllamaAuthentication;
  methods: { type: 'api_key' | 'oauth'; label: string; subscription: boolean; interactive: boolean }[] };
export type Catalogue = { protocolVersion: number; piVersion: string; releaseId?: string; profilePath: string; generation: string;
  providers: Provider[]; models: (ModelRef & { name: string; reasoning: boolean })[]; defaultModel: ModelRef | null;
  refreshedAt: number | null; refreshErrors: string[]; capabilities: { providerPackages: boolean; callbackRelay: boolean; providerTransfer?: boolean } };
export type Login = { id: string; providerId: string; method: string; expiresAt: number;
  state: 'running' | 'waiting' | 'succeeded' | 'failed' | 'cancelled' | 'expired'; error: string | null;
  prompt: { id: string; input: { type: 'text' | 'secret' | 'manual_code' | 'select'; message: string; placeholder?: string; options?: { id: string; label: string }[] } } | null;
  events: ({ type: 'info' | 'progress'; message: string; links?: { url: string; label?: string }[] } |
    { type: 'auth_url'; url: string; instructions?: string } |
    { type: 'device_code'; userCode: string; verificationUri: string })[] };
export const providerLabel = (id: string) => id === 'ollama-cloud' ? 'Ollama' : id === 'outpost-ollama' ? 'Ollama (previous connection)' : id;

/** Readable model name from an id. `deepseek-v4.1-flash` → `deepseek v4.1 flash`, `gpt-5.6-sol` → `gpt 5.6 Sol`. */
export function modelDisplayName(modelId: string): string {
  const trimmed = modelId.trim();
  if (!trimmed || /\s/.test(trimmed)) return trimmed;
  const withoutTag = trimmed.replace(/:(?:cloud|latest)$/i, '').replace(/-cloud$/i, '');
  const parts = withoutTag.split(/[-_]+/).filter(Boolean);
  if (parts.length === 1) return parts[0];
  return parts.map(part => part.toLowerCase() === 'sol' ? 'Sol' : part).join(' ');
}
export const sameModel = (a: ModelRef | null | undefined, b: ModelRef | null | undefined) =>
  !!a && !!b && a.providerId === b.providerId && a.modelId === b.modelId;
export function chosenModel(catalogue: Catalogue | null, selected: ModelRef | null, initial?: ModelRef | null): ModelRef | null {
  // An explicit or historical choice disappearing must block, not silently select another account.
  const wanted = selected ?? initial ?? catalogue?.defaultModel;
  return catalogue?.models.find(model => sameModel(model, wanted)) ?? null;
}
