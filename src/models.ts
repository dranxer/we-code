import OpenAI from "openai";
import { hideFromPrograms } from "./process.ts";
import { AnthropicProvider, type Delta, type ModelRequest, type Provider, type Reply } from "./provider.ts";
import { OpenAIProvider } from "./openai.ts";

export interface ProviderConfig { baseURL?: string | undefined; apiKeyEnv?: string | undefined }

const BUILT_IN: Record<string, ProviderConfig> = {
  openai: { apiKeyEnv: "OPENAI_API_KEY" },
  gemini: { baseURL: "https://generativelanguage.googleapis.com/v1beta/openai/", apiKeyEnv: "GEMINI_API_KEY" },
  openrouter: { baseURL: "https://openrouter.ai/api/v1", apiKeyEnv: "OPENROUTER_API_KEY" },
  ollama: { baseURL: "http://localhost:11434/v1" },
};

/** "ollama/llama3.2" belongs to ollama. A name without a slash is a Claude model. */
export function splitModel(model: string): { provider: string; id: string } {
  const slash = model.indexOf("/");
  return slash < 0 ? { provider: "anthropic", id: model } : { provider: model.slice(0, slash), id: model.slice(slash + 1) };
}

/** Sends each request to the provider named in the model. */
export class Models implements Provider {
  private configs: Record<string, ProviderConfig>;
  private ready = new Map<string, Provider>();

  constructor(custom: Record<string, ProviderConfig> = {}) {
    this.configs = { ...BUILT_IN, ...custom };
    for (const c of Object.values(this.configs)) if (c.apiKeyEnv) hideFromPrograms(c.apiKeyEnv);
  }

  private get(name: string): Provider {
    let provider = this.ready.get(name);
    if (provider) return provider;
    if (name === "anthropic") provider = new AnthropicProvider();
    else {
      const config = this.configs[name];
      if (!config) throw new Error(`Unknown provider "${name}". Available: anthropic, ${Object.keys(this.configs).join(", ")}`);
      const apiKey = config.apiKeyEnv ? process.env[config.apiKeyEnv] : "none";
      if (!apiKey) throw new Error(`Set ${config.apiKeyEnv} to use ${name} models.`);
      // Everything is passed explicitly, so OPENAI_* variables cannot redirect another provider's key.
      provider = new OpenAIProvider(new OpenAI({ apiKey, baseURL: config.baseURL ?? "https://api.openai.com/v1", organization: null, project: null }));
    }
    this.ready.set(name, provider);
    return provider;
  }

  async stream(req: ModelRequest, onDelta: (d: Delta) => void): Promise<Reply> {
    const { provider, id } = splitModel(req.model);
    return this.get(provider).stream({ ...req, model: id }, onDelta);
  }

  /** Models from every provider that answers; the others are left out. */
  async listModels(): Promise<string[]> {
    const lists = await Promise.all(["anthropic", ...Object.keys(this.configs)].map(async (name) => {
      try {
        const ids = await Promise.race([this.get(name).listModels(), new Promise<never>((_, no) => setTimeout(no, 8000, new Error("too slow")).unref())]);
        return name === "anthropic" ? ids : ids.map((id) => `${name}/${id}`);
      } catch {
        return [];
      }
    }));
    const all = lists.flat();
    if (!all.length) throw new Error("No provider answered. Sign in or set an API key first, or name one with /model ID.");
    return all;
  }
}
