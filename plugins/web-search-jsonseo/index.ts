import type { Context } from "@deepseek-ai/cordis";

import { WebError } from "@deepseek-ai/dsh-web";

import type {
    WebSearchProvider,
    WebSearchRequest,
    WebSearchResult,
    WebSearchSource
} from "@deepseek-ai/dsh-web";

import {
    launchEnvironmentOf
} from "@deepseek-ai/dsh-launch-environment";

export const name = "web-search-jsonseo";

export const inject = ["web"];

type SearchEngine = "google" | "yandex" | "bing";

export interface Config {
    apiKeyEnv?: string;
    engine?: SearchEngine;
    pages?: number;
    timeoutMs?: number;
}

interface JsonSeoResponse {
    results: unknown[];
}

function normalizeSource(value: unknown): WebSearchSource | null {
    if (typeof value !== "object" || value === null) {
        return null;
    }

    const item = value as Record<string, unknown>;

    if (typeof item.url !== "string") {
        return null;
    }

    let url: URL;

    try {
        url = new URL(item.url);
    } catch {
        return null;
    }

    if (
        url.protocol !== "https:" &&
        url.protocol !== "http:"
    ) {
        return null;
    }

    if (url.username || url.password) {
        return null;
    }

    return {
        url: url.href,

        ...(typeof item.title === "string"
            ? { title: item.title.trim() }
            : {}),

        ...(typeof item.passage === "string"
            ? { snippet: item.passage.trim().slice(0, 800) }
            : {})
    };
}

export function apply(
    ctx: Context,
    config: Config = {}
): void {
    const apiKeyEnv = config.apiKeyEnv ?? "JSONSEO_API_KEY";
    const engine = config.engine ?? "google";
    const pages = config.pages ?? 1;
    const timeoutMs = config.timeoutMs ?? 15000;

    // Validate configuration
    if (!["google", "yandex", "bing"].includes(engine)) {
        throw new Error("Unsupported JSON SEO search engine");
    }

    if (!Number.isInteger(pages) || pages < 1 || pages > 20) {
        throw new Error("JSON SEO pages must be between 1 and 20");
    }

    if (
        !Number.isInteger(timeoutMs) ||
        timeoutMs < 1 ||
        timeoutMs > 120000
    ) {
        throw new Error("Invalid JSON SEO timeout");
    }

    const getApiKey = (): string | undefined => {
        return launchEnvironmentOf(ctx)
            .get(apiKeyEnv)
            ?.value.trim();
    };

    const provider: WebSearchProvider = {
        id: "jsonseo",

        title: `JSON SEO (${engine})`,

        available(): boolean {
            return true;
        },

        async ready(): Promise<boolean> {
            return Boolean(getApiKey());
        },

        async search(
            request: WebSearchRequest,
            signal?: AbortSignal
        ): Promise<WebSearchResult> {
            const apiKey = getApiKey();

            if (!apiKey) {
                throw new WebError(
                    `Missing environment variable: ${apiKeyEnv}`,
                    "WEB_PROVIDER_CREDENTIAL_MISSING"
                );
            }

            const query = request.query.trim();

            if (!query) {
                throw new WebError(
                    "Search query is empty",
                    "WEB_PROVIDER_ERROR"
                );
            }

            // Build request URL
            const url = new URL(
                `https://jsonseo.ru/api/${engine}`
            );

            url.searchParams.set("text", query);
            url.searchParams.set("pages", String(pages));
            url.searchParams.set("key", apiKey);

            // Combine provider timeout and Harness cancellation
            const timeoutSignal = AbortSignal.timeout(timeoutMs);

            const requestSignal = signal
                ? AbortSignal.any([signal, timeoutSignal])
                : timeoutSignal;

            const startedAt = performance.now();

            const elapsed = (): number =>
                Math.round(performance.now() - startedAt);

            console.error(
                `[JSONSEO] Starting search: ` +
                `engine=${engine}, pages=${pages}, ` +
                `timeout=${timeoutMs} ms`
            );

            let data: unknown;

            try {
                // Execute HTTP request
                const response = await fetch(url, {
                    method: "GET",

                    headers: {
                        Accept: "application/json"
                    },

                    redirect: "error",
                    signal: requestSignal
                });

                console.error(
                    `[JSONSEO] HTTP ${response.status}, ` +
                    `headers received in ${elapsed()} ms`
                );

                if (!response.ok) {
                    await response.body?.cancel();

                    throw new WebError(
                        `JSON SEO returned HTTP ${response.status}`,
                        "WEB_PROVIDER_ERROR"
                    );
                }

                // Read and parse response
                data = await response.json();

                console.error(
                    `[JSONSEO] Response parsed in ${elapsed()} ms`
                );

            } catch (error) {
                if (signal?.aborted) {
                    console.error(
                        `[JSONSEO] Search aborted after ${elapsed()} ms`
                    );

                    throw new WebError(
                        "JSON SEO search aborted",
                        "WEB_ABORTED"
                    );
                }

                if (timeoutSignal.aborted) {
                    console.error(
                        `[JSONSEO] Request timed out after ${elapsed()} ms`
                    );

                    throw new WebError(
                        "JSON SEO request timed out",
                        "JSONSEO_TIMEOUT"
                    );
                }

                if (error instanceof WebError) {
                    throw error;
                }

                console.error(
                    `[JSONSEO] Request failed after ${elapsed()} ms`
                );

                throw new WebError(
                    "JSON SEO request or response parsing failed",
                    "WEB_PROVIDER_ERROR"
                );
            }

            // Validate API response
            if (
                typeof data !== "object" ||
                data === null ||
                !("results" in data) ||
                !Array.isArray(data.results)
            ) {
                throw new WebError(
                    "Invalid JSON SEO response: missing results array",
                    "WEB_PROVIDER_ERROR"
                );
            }

            const payload = data as JsonSeoResponse;

            // Normalize search results
            const sources = payload.results
                .map(normalizeSource)
                .filter(
                    (source): source is WebSearchSource =>
                        source !== null
                );

            const maxResults =
                request.maxResults ?? sources.length;

            const result: WebSearchResult = {
                sources: sources.slice(0, maxResults),
                truncated: sources.length > maxResults
            };

            console.error(
                `[JSONSEO] Raw results: ${payload.results.length}`
            );

            console.error(
                `[JSONSEO] Valid sources: ${sources.length}`
            );

            console.error(
                `[JSONSEO] Returned sources: ${result.sources.length}`
            );

            console.error(
                `[JSONSEO] Truncated: ${result.truncated}`
            );

            console.error(
                `[JSONSEO] Search completed in ${elapsed()} ms`
            );

            return result;
        }
    };

    ctx.web.registerSearchProvider(provider);
}