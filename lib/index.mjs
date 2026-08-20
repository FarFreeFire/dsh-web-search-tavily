// @ts-check
/**
 * @module dsh-web-search-tavily
 *
 * A pluggable Tavily-backed web search provider for DeepSeek Harness (DSH).
 *
 * This plugin registers a {@link import('@deepseek-ai/dsh-web').WebSearchProvider}
 * through the `ctx.web` seam, so the model-facing `web_search` tool can route its
 * queries to Tavily's REST API (`https://api.tavily.com/search`) instead of the
 * bundled DeepSeek official search provider.
 *
 * It is intentionally a faithful mirror of the shipped `@deepseek-ai/dsh-web-search-deepseek`
 * plugin: same Cordis surface (`name` / `inject` / `apply` / `Config`), same settings
 * section, and the same credential-resolution pattern, so it slots into a profile
 * composition the same way and is runtime-editable from the Models page.
 *
 * @example WebSearchProvider shape (from @deepseek-ai/dsh-web):
 *   {
 *     id: 'tavily',
 *     available(): boolean,
 *     search(req, signal?): Promise<WebSearchResult>,
 *   }
 */
import z from '@deepseek-ai/schemastery';
import { credentialRef } from '@deepseek-ai/dsh-credentials';
import { installSettingsSection, settingsNamespace } from '@deepseek-ai/dsh-settings';
import { launchEnvironmentOf } from '@deepseek-ai/dsh-launch-environment';
import { WebError } from '@deepseek-ai/dsh-web';

/** Stable id this provider registers under in the `ctx.web` search registry. */
const TAVILY_PROVIDER_ID = 'tavily';
/** Default Tavily REST endpoint. */
const TAVILY_DEFAULT_BASE_URL = 'https://api.tavily.com';
/** Default credential reference / environment variable holding the API key. */
const DEFAULT_API_KEY_ENV = 'TAVILY_API_KEY';
/** Default number of results to ask Tavily for (the seam caps sources anyway). */
const DEFAULT_MAX_RESULTS = 5;
/** Default search depth. Tavily accepts 'basic' | 'advanced'. */
const DEFAULT_SEARCH_DEPTH = 'basic';
/** Time (ms) a single Tavily HTTP call is allowed before aborting. */
const DEFAULT_REQUEST_TIMEOUT_MS = 30000;
/** Upper bound the provider will never exceed when asking Tavily for results. */
const MAX_RESULTS_CEILING = 20;

/** Settings namespace carrying the provider's endpoint, key ref, and options. */
const WEB_SEARCH_TAVILY_SETTINGS_NAMESPACE = settingsNamespace('web-search-tavily');
/** Environment variable naming the provider endpoint. */
const SEARCH_BASE_URL_ENV = 'TAVILY_SEARCH_BASE_URL';

/** Cordis plugin name used by loader diagnostics and the profile composition. */
export const name = 'web-search-tavily';
/** The service seam this plugin registers into: `ctx.web`. */
export const inject = ['web'];

/** Plugin config schema; mirror of `web-search-deepseek` plus Tavily options. */
export const Config = z.object({
  apiKey: z.string().role('secret'),
  apiKeyEnv: z.string().role('credential-ref').default(DEFAULT_API_KEY_ENV),
  baseURL: z.string().default(TAVILY_DEFAULT_BASE_URL),
  searchDepth: z.union([z.const('basic'), z.const('advanced')]).default(DEFAULT_SEARCH_DEPTH),
  includeAnswer: z.boolean().default(true),
  maxResults: z.number().step(1).min(1).max(MAX_RESULTS_CEILING).default(DEFAULT_MAX_RESULTS),
});

/**
 * True for Tavily request limits that the provider will pass through. Mirrors the
 * range used by the DeepSeek provider's positive-integer guard.
 */
function isPositiveInteger(value) {
  return Number.isInteger(value) && value > 0;
}

/** True when the surrounding fetch was aborted by the caller. */
function isAbortError(error) {
  return error instanceof DOMException && error.name === 'AbortError';
}

/** Build the provider's stable cancellation error. */
function searchAborted(signal, fallback) {
  return new WebError('Tavily search aborted', 'WEB_ABORTED', { cause: signal?.aborted === true ? signal.reason : fallback });
}

/** Throw the provider's stable cancellation error when the caller already aborted. */
function throwIfSearchAborted(signal) {
  if (signal?.aborted === true) throw searchAborted(signal);
}

/**
 * Race an async credential resolution against caller cancellation so a later
 * rejection cannot become an unhandled rejection after abort.
 */
function abortable(operation, signal) {
  if (signal === void 0) return operation;
  if (signal.aborted) return Promise.reject(searchAborted(signal));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(searchAborted(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    operation.then(
      (value) => { signal.removeEventListener('abort', onAbort); resolve(value); },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(new Error(String(error).replace(/^Error: /u, ''), { cause: error }));
      },
    );
  });
}

/**
 * Project one resolved section into the options the provider serves its next
 * search with. Environment fallbacks stay here; every value it reads is already
 * fully defaulted.
 *
 * @param ctx - plugin context supplying the credential and environment planes.
 * @param config - the currently authoritative section.
 * @returns options for one search, captured by the provider per operation.
 */
function resolveOptions(ctx, config) {
  const apiKeyEnv = credentialRef(config.apiKeyEnv ?? DEFAULT_API_KEY_ENV);
  const literalApiKey = config.apiKey !== void 0 && config.apiKey.length > 0 ? config.apiKey : void 0;
  return {
    ...(literalApiKey === void 0 ? {} : { apiKey: literalApiKey }),
    resolveApiKey: async () => {
      const credentials = ctx.get('credentials');
      if (credentials !== void 0) return (await credentials.resolve(apiKeyEnv))?.value;
      const ambient = launchEnvironmentOf(ctx).get(apiKeyEnv);
      return ambient !== void 0 && ambient.value.length > 0 ? ambient.value : void 0;
    },
    apiKeyEnv,
    baseURL: config.baseURL ?? launchEnvironmentOf(ctx).get(SEARCH_BASE_URL_ENV)?.value ?? TAVILY_DEFAULT_BASE_URL,
    searchDepth: config.searchDepth ?? DEFAULT_SEARCH_DEPTH,
    includeAnswer: config.includeAnswer ?? true,
    maxResults: config.maxResults ?? DEFAULT_MAX_RESULTS,
  };
}

/**
 * Normalize one Tavily `/search` response into the seam's portable result shape.
 *
 * @param body - the parsed Tavily response body.
 * @returns the normalized result; `truncated` is always false because the seam
 *   itself enforces `maxResults` on the way back.
 * @throws {WebError} when Tavily returned no usable results.
 */
function mapTavilyResponse(body) {
  const answer = typeof body?.answer === 'string' && body.answer.length > 0 ? body.answer : void 0;
  const results = Array.isArray(body?.results) ? body.results : [];
  const sources = [];
  for (const item of results) {
    const url = typeof item?.url === 'string' ? item.url : void 0;
    if (url === void 0 || url.length === 0) continue;
    sources.push({
      url,
      ...(typeof item.title === 'string' && item.title.length > 0 ? { title: item.title } : {}),
      ...(typeof item.content === 'string' && item.content.length > 0 ? { snippet: item.content } : {}),
      ...(typeof item.published_date === 'string' && item.published_date.length > 0 ? { publishedAt: item.published_date } : {}),
    });
  }
  if (sources.length === 0) {
    throw new WebError('Tavily returned no results', 'WEB_PROVIDER_ERROR');
  }
  return { ...(answer === void 0 ? {} : { content: answer }), sources, truncated: false };
}

const ERROR_MESSAGE_HINT =
  'store it through the credentials service or the web Models page, export it in the launching environment, or set a literal "apiKey" in the web-search-tavily config';

/**
 * The Tavily-backed search provider. Each operation snapshots its options once at
 * entry so one search never mixes two sections.
 */
class TavilySearchProvider {
  constructor(resolveOptions) {
    this.resolveOptions = resolveOptions;
    this.id = TAVILY_PROVIDER_ID;
  }

  /** Cheap local usability check; must not make network calls. */
  available() {
    const options = this.resolveOptions();
    return (
      (options.apiKey?.length ?? 0) > 0 || options.resolveApiKey !== void 0
    ) && URL.canParse(options.baseURL) && isPositiveInteger(options.maxResults);
  }

  async search(request, signal) {
    const options = this.resolveOptions();
    const apiKey = await this.apiKey(options, signal);
    throwIfSearchAborted(signal);

    const endpoint = `${options.baseURL.replace(/\/+$/u, '')}/search`;
    const body = {
      api_key: apiKey,
      query: request.query,
      search_depth: options.searchDepth,
      include_answer: options.includeAnswer,
      include_raw_content: false,
      max_results: Math.min(options.maxResults, request.maxResults ?? options.maxResults),
    };

    let response;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new DOMException('Tavily request timed out', 'TimeoutError')), DEFAULT_REQUEST_TIMEOUT_MS);
    try {
      response = await fetch(endpoint, {
        method: 'POST',
        redirect: 'error',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(body),
        signal: signal !== void 0 ? signal : controller.signal,
      });
    } catch (error) {
      if (signal?.aborted === true || isAbortError(error)) throw searchAborted(signal, error);
      throw new WebError(`Tavily search request failed: ${String(error)}`, 'WEB_PROVIDER_ERROR', { cause: error });
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      let message = `Tavily API error (HTTP ${response.status})`;
      try {
        const parsed = await response.json();
        const detail = typeof parsed?.error === 'string' ? parsed.error : parsed?.message ?? parsed?.detail;
        if (detail !== void 0 && String(detail).length > 0) message = String(detail);
      } catch {
        /* non-JSON error body: keep the HTTP-status message */
      }
      throw new WebError(message, 'WEB_PROVIDER_ERROR');
    }

    try {
      return mapTavilyResponse(await response.json());
    } catch (error) {
      if (signal?.aborted === true || isAbortError(error)) throw searchAborted(signal, error);
      if (error instanceof WebError) throw error;
      throw new WebError(`Tavily returned an unprocessable response body: ${String(error)}`, 'WEB_PROVIDER_ERROR', { cause: error });
    }
  }

  /**
   * Resolve one operation's credential without retaining it on the provider.
   * @param options - the caller's snapshot, so the key and the endpoint come from one section.
   * @param signal - abort signal for the surrounding search.
   * @returns the resolved key.
   */
  async apiKey(options, signal) {
    throwIfSearchAborted(signal);
    if (options.apiKey !== void 0 && options.apiKey.length > 0) return options.apiKey;
    let resolved;
    try {
      resolved = await abortable(options.resolveApiKey?.() ?? Promise.resolve(void 0), signal);
    } catch (error) {
      if (signal?.aborted === true || isAbortError(error)) throw searchAborted(signal, error);
      throw new WebError(`Tavily search credential resolution failed: ${String(error)}`, 'WEB_PROVIDER_ERROR', { cause: error });
    }
    if (resolved !== void 0 && resolved.length > 0) return resolved;
    throw new WebError(
      `Tavily search has no API key for "${options.apiKeyEnv}"; ${ERROR_MESSAGE_HINT}`,
      'WEB_PROVIDER_CREDENTIAL_MISSING',
    );
  }
}

/** Register the Tavily search provider with `ctx.web`. */
export function apply(ctx, config) {
  let current = () => config;
  installSettingsSection(ctx, WEB_SEARCH_TAVILY_SETTINGS_NAMESPACE, Config, config, {
    setSource: (source) => { current = source; },
    onChange: () => {},
  });
  ctx.web.registerSearchProvider(new TavilySearchProvider(() => resolveOptions(ctx, current())));
}

export {
  TAVILY_PROVIDER_ID,
  TAVILY_DEFAULT_BASE_URL,
  DEFAULT_API_KEY_ENV,
  WEB_SEARCH_TAVILY_SETTINGS_NAMESPACE,
};