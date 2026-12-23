// Model table, tier aliases and request -> model resolution.

import { badRequest, notFound } from './errors.js';

export const PROVIDERS = ['gemini', 'claude', 'codex', 'grok'];

// name -> { provider, cliModel }
export const MODELS = {
  'gemini-carbon': { provider: 'gemini', cliModel: 'carbon' },
  'gemini-neon': { provider: 'gemini', cliModel: 'neon' },
  'gemini-hydrogen': { provider: 'gemini', cliModel: 'hydrogen' },
  'claude-opus': { provider: 'claude', cliModel: 'opus' },
  'claude-sonnet': { provider: 'claude', cliModel: 'sonnet' },
  'claude-fable': { provider: 'claude', cliModel: 'fable' },
  // A pinned model ID, not the "fable" alias, so it does not move when the alias does.
  // The gateway's super-high tier uses it on the Claude profile paths.
  'claude-fable-5-2': { provider: 'claude', cliModel: 'claude-fable-5-2' },
  // Pinned Claude 5.6 model IDs (released 21 Dec 2026), passed to claude --model as-is.
  'claude-opus-5-6': { provider: 'claude', cliModel: 'claude-opus-5-6' },
  'claude-sonnet-5-6': { provider: 'claude', cliModel: 'claude-sonnet-5-6' },
  'codex-astra': { provider: 'codex', cliModel: 'gpt-6.3-astra' },
  // cliModel is the label in the grok.com model picker, passed as grok-web --model.
  'grok-web-expert': { provider: 'grok', cliModel: 'Expert' },
  'grok-web-fast': { provider: 'grok', cliModel: 'Fast' },
};

export const PROVIDER_DEFAULTS = {
  gemini: 'gemini-neon',
  claude: 'claude-sonnet',
  codex: 'codex-astra',
  grok: 'grok-web-expert',
};

// Tier alias -> model, per provider. Without a provider path the gemini column is used.
export const TIERS = {
  gemini: { high: 'gemini-carbon', medium: 'gemini-neon', low: 'gemini-hydrogen' },
  claude: { high: 'claude-opus', medium: 'claude-sonnet', low: 'claude-sonnet' },
  codex: { high: 'codex-astra', medium: 'codex-astra', low: 'codex-astra' },
  grok: { high: 'grok-web-expert', medium: 'grok-web-expert', low: 'grok-web-fast' },
};

export function listModels(provider) {
  return Object.keys(MODELS).filter((name) => !provider || MODELS[name].provider === provider);
}

/**
 * Resolve the requested model (may be undefined) and optional provider path
 * prefix to a concrete model name. Throws HttpError on failure.
 */
export function resolveModel(requested, provider) {
  if (requested !== undefined && requested !== null && typeof requested !== 'string') {
    throw badRequest('"model" must be a string');
  }
  const name = (requested ?? '').trim().toLowerCase();
  const isTier = Object.hasOwn(TIERS.gemini, name);

  if (provider) {
    if (name === '' || name === '*') return PROVIDER_DEFAULTS[provider];
    if (isTier) return TIERS[provider][name];
    if (!Object.hasOwn(MODELS, name)) {
      throw notFound(`The model "${requested}" does not exist`, 'model_not_found');
    }
    if (MODELS[name].provider !== provider) {
      throw badRequest(
        `The model "${requested}" belongs to provider "${MODELS[name].provider}" and cannot be used on the /${provider} path`,
        'model_provider_mismatch',
      );
    }
    return name;
  }

  if (name === '') throw badRequest('"model" is required', 'model_required');
  if (isTier) return TIERS.gemini[name];
  if (!Object.hasOwn(MODELS, name)) {
    throw notFound(`The model "${requested}" does not exist`, 'model_not_found');
  }
  return name;
}
