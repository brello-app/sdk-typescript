# @brello/sdk

Brello SDK for TypeScript / Node.js.

> [!WARNING]
> **Brello is in beta.** The SDK and its API may change at any time without notice, and backward compatibility is not guaranteed between versions. Features may be added, changed, or removed. Pin an exact version in production and check the changelog before upgrading.

Wrap your OpenAI, Anthropic, or Google Gen AI client once to track AI API usage by model, feature, and end user. Your provider calls don't change.

- **One-line setup.** Wrap your existing client. Methods and return types stay the same.
- **Metadata only.** The SDK extracts usage metadata from supported calls without collecting prompts, output text, tool arguments or results, or embedding vectors.
- **Direct provider requests.** Your server calls the provider directly. If Brello is down, your provider calls keep working.
- **Open source.** Read exactly what gets collected.

📖 Docs: https://brello.app/sdk/typescript/quickstart

---

## Requirements

- Node.js 18 or newer (server-side)
- A Brello project ingestion key
- The provider SDK in your project, such as `openai`, `@anthropic-ai/sdk`, or `@google/genai`. Follow that SDK's Node.js requirements as well.

## Vercel AI SDK

For AI SDK 6 on the server, pass Brello middleware to `wrapLanguageModel`:

```ts
import { openai } from '@ai-sdk/openai';
import { generateText, wrapLanguageModel } from 'ai';
import { Brello } from '@brello/sdk';

const brello = new Brello();
const model = wrapLanguageModel({
  model: openai('gpt-5'),
  middleware: brello.aiSdkMiddleware(),
});

const result = await brello.withContext(
  { endUser: { id: userId }, feature: 'summarize' },
  () => generateText({ model, prompt }),
);
```

Use the same model with `streamText`. Direct OpenAI Chat Completions and
Responses, Anthropic Messages, and Gemini AI Studio text models are supported.
Each model call is tracked separately, including tool-loop steps and retries
that invoke the middleware again. Retries inside provider adapters may be
invisible. Gateway and other provider IDs pass through the middleware.

Brello records usage metadata and checks cached project and user blocks before
supported calls. Prompt and response content stays in your application.
Apply Brello instrumentation once per call. Flush after consuming the stream
when your process might exit before background delivery finishes.

## Install

```bash
npm install @brello/sdk --save-exact
```

During the beta, we recommend pinning an exact version (`--save-exact`) so updates don't break your build unexpectedly.

Keep your existing provider SDK dependency. Brello wraps your client.

## Quickstart

### 1. Set your project key

```bash
export BRELLO_API_KEY="YOUR_BRELLO_PROJECT_KEY"
```

Configure the credentials for your provider separately.

### 2. Wrap your client

Create **one** `Brello` instance per application runtime so all calls share a buffer.

**OpenAI**

```ts
import { Brello } from "@brello/sdk";
import OpenAI from "openai";

const brello = new Brello();
export const openai = brello.wrap(new OpenAI());

const response = await openai.responses.create({
  model: process.env.OPENAI_MODEL!,
  input: "Summarize what this application does.",
});

console.log(response.output_text);
```

**Anthropic**

```ts
import { Brello } from "@brello/sdk";
import Anthropic from "@anthropic-ai/sdk";

const brello = new Brello();
export const anthropic = brello.wrap(new Anthropic());

const message = await anthropic.messages.create({
  model: process.env.ANTHROPIC_MODEL!,
  max_tokens: 256,
  messages: [{ role: "user", content: "Summarize the release notes." }],
});
```

**Google AI Studio (Gemini Developer API) and Vertex AI**

```ts
import { Brello } from "@brello/sdk";
import { GoogleGenAI } from "@google/genai";

const brello = new Brello();
const studio = brello.wrap(new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY }), {
  provider: "google_ai_studio",
});
const vertex = brello.wrap(new GoogleGenAI({
  vertexai: true,
  project: process.env.GOOGLE_CLOUD_PROJECT,
  location: process.env.GOOGLE_CLOUD_LOCATION,
}), { provider: "google_vertex_ai" });
```

Pass the provider when wrapping the client. Use your existing Google credentials, such as Application Default Credentials for Vertex AI. Brello collects SDK usage for these providers. Automatic billing imports are not yet available.

### 3. Verify

Complete a provider call, or finish consuming its stream. Then open your project's **Settings** in Brello and look for **Connected** under SDK activity.

In a short-lived test script, call `await brello.flush()` before it exits.

## Attribute usage to users and features

See cost per end user and per feature, and catch abusive users by their spend pattern.

```ts
const response = await brello.withContext(
  {
    endUser: { id: "user_123" },
    feature: "summarize",
    attributes: { plan: "pro" },
  },
  () =>
    openai.responses.create({
      model: process.env.OPENAI_MODEL!,
      input: "Summarize the release notes.",
    }),
);
```

- `withContext()` covers a single call or a block of async calls.
- Pass defaults with `brello.wrap(client, defaults)`.
- Set `endUser: false` or `attributes: false` to omit those fields.
- User and attribute fields are sent only when your project settings enable them. Use `options.hashEndUserId` to send a project-scoped HMAC instead of the raw ID.
- Changes to collection settings can take up to 60 seconds to reach a running SDK.

### Track fallback attempts

Generate one opaque ID per application operation, including operations that succeed on the first try. Pass that ID (up to 128 characters) and a one-based index from 1 through 100 in each attempt's context.

~~~ts
import { randomUUID } from 'node:crypto';

const logicalRequestId = randomUUID();
const result = await brello.withContext(
  { logicalRequestId, attemptIndex: 1, attemptKind: 'primary' },
  () => primary.responses.create(params),
);
~~~

When your router starts another attempt, reuse the ID, increment the index, and set `attemptKind` to `retry` or `fallback`. A provider SDK's internal retries are included in the wrapped call's duration.

## OpenRouter Chat Completions

Pass `provider: 'openrouter'` to instrument either the official OpenRouter SDK or an OpenAI client configured with `baseURL: 'https://openrouter.ai/api/v1'`. Both clients support regular and streaming chat calls.

~~~ts
import { OpenRouter } from '@openrouter/sdk';

const client = brello.wrap(
  new OpenRouter({ apiKey: process.env.OPENROUTER_API_KEY }),
  { provider: 'openrouter' },
);
const response = await client.chat.send({
  chatRequest: { model: 'openrouter/auto', messages, stream: false },
});
~~~

Consume streaming responses with `for await...of`. OpenRouter chat events include any reported model, token counts, generation ID, upstream provider name and credit cost that the client exposes. App-managed retries and fallbacks use the same Brello attempt context as other providers. Tested with `@openrouter/sdk@1.5.185` and `openai@7.71.0`.

## Antseed

[Antseed](https://antseed.com) serves OpenAI- and Anthropic-compatible APIs from a gateway or a local buyer proxy, and each request can be served by a different seller at that seller's price. Pass `provider: 'antseed'` so Brello can track each request using the serving seller’s prices.

~~~ts
import OpenAI from 'openai';

const mode = process.env.ANTSEED_MODE ?? 'gateway';
if (mode !== 'gateway' && mode !== 'local') {
  throw new Error('Set ANTSEED_MODE to gateway or local.');
}

const configuredUrl = process.env.ANTSEED_BASE_URL?.trim();
if (!configuredUrl && mode === 'gateway') {
  throw new Error('Set ANTSEED_BASE_URL to your Antseed gateway URL.');
}
const url = new URL(configuredUrl || 'http://localhost:8377/v1');
const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
const validEndpoint = mode === 'gateway'
  ? url.protocol === 'https:'
  : loopback && ['http:', 'https:'].includes(url.protocol);
if (!validEndpoint || url.username || url.password || url.search || url.hash ||
    !/^\/v1\/?$/.test(url.pathname)) {
  throw new Error('Use an HTTPS gateway URL or a loopback proxy URL ending in /v1.');
}

if (mode === 'gateway') {
  const trustedOrigin = process.env.ANTSEED_TRUSTED_GATEWAY_ORIGIN?.trim();
  if (!trustedOrigin || url.origin !== trustedOrigin) {
    throw new Error('ANTSEED_BASE_URL must match the trusted Antseed gateway origin.');
  }
}

const apiKey = mode === 'local' ? 'antseed' : process.env.ANTSEED_API_KEY?.trim();
if (!apiKey) throw new Error('Set ANTSEED_API_KEY for your gateway.');

const client = brello.wrap(
  new OpenAI({
    apiKey,
    baseURL: url.href,
    fetch: (input, init) => fetch(input, { ...init, redirect: 'error' }),
  }),
  { provider: 'antseed' },
);
const response = await client.chat.completions.create({
  model: 'kimi-k2.6',
  messages,
});
~~~

Gateway mode requires its HTTPS `/v1` URL and API key. Set `ANTSEED_TRUSTED_GATEWAY_ORIGIN` separately in your deployment configuration to the approved origin, such as `https://gateway.example.com`, with no path or trailing slash. Requests reject redirects. Set `ANTSEED_MODE=local` for a buyer proxy on the same host or in the same container as your app. It defaults to `http://localhost:8377/v1` and uses a placeholder key. For the Anthropic client, use the validated origin as its base URL and apply the same fetch option to reject redirects. For a gateway, pass the key as `authToken`.

- Non-streaming responses carry `x-antseed-estimated-cost-usd`, which is sent as a USD `costEstimate` with source `antseed_response`.
- Streaming responses carry the serving seller's prices but not the cost, because token counts are not known when headers are sent. Brello sends a USD `costEstimate` with source `antseed_stream`, based on fresh input, cache reads at the seller's cached rate (or the input rate if it sets none), and output. For Chat Completions, add `stream_options: { include_usage: true }`.
- A request covered by a seller's free allowance is recorded with a cost of 0.
- `routedProvider` is the ID of the seller that served the request, and `providerRequestId` is the Antseed request ID.
- Supported methods: `chat.completions.create()` and `responses.create()` on an OpenAI client, and `messages.create()` on an Anthropic client, including `stream: true`. The `.stream()` helpers don't expose response headers, so their events have usage but no cost.

## What gets sent

| Data | Fields |
| --- | --- |
| Batch | `schemaVersion`, `sdk.name`, `sdk.version`, `sdk.runtime`, and `events` |
| Request | `id`, `type`, `occurredAt`, `durationMs`, `provider`, `endpointKind`, `model`, `status`, and optional `providerRequestId` |
| Model identity | `requestedModel` and, when reported by the provider, `resolvedModel`. The existing `model` field uses the response model ID when available and the requested model ID otherwise. |
| Attempts | Optional `logicalRequestId` and the paired `attemptIndex` and `attemptKind` |
| Usage | `usage` is `null` when counts are unavailable. Otherwise it includes `inputTokens` and `outputTokens`, plus `cacheReadInputTokens` and `cacheCreationInputTokens.fiveMinutes` or `.oneHour` when available. |
| Billing and errors | Optional `billing.serviceTier`, `reportedCostCredits` (OpenRouter credits), `costEstimate` (Antseed USD and source), `error.code`, and `error.httpStatus` |
| Application context | Optional `feature`, `attributes` (including `serviceName` if configured), and `endUser`. `endUser` contains `id` and/or `name`, or `idHash`, `algorithm`, and `keyVersion` in hash mode. |

The SDK uses the Brello project ingestion key in the `Authorization` header. It does not collect provider API keys, request or response bodies, or full error objects. `attributes` and `endUser` are gated by the cached project settings. Hash mode omits `endUser` until the SDK has a usable HMAC configuration and an ID to hash.

> [!WARNING]
> Keep API keys, secrets, prompts, model outputs, tool inputs or results, and other sensitive data out of `feature`, `attributes`, `serviceName`, `logicalRequestId`, and `endUser`. Use opaque internal IDs for users. The SDK can send values you explicitly pass as metadata. Debug logs mask `endUser`, `attributes`, and `logicalRequestId` by default. Keep `debugIncludeContext` off outside local testing.

## Supported methods

| Provider                | Methods                                                                         |
| ----------------------- | ------------------------------------------------------------------------------- |
| OpenAI Responses        | `responses.create()` (incl. `stream: true`), `responses.stream()`               |
| OpenAI Chat Completions | `chat.completions.create()` (incl. `stream: true`), `chat.completions.stream()` |
| OpenAI Embeddings       | `embeddings.create()`                                                           |
| Anthropic Messages      | `messages.create()` (incl. `stream: true`), `messages.stream()`                 |
| Google AI Studio and Vertex AI | `models.generateContent()`, `models.generateContentStream()`, `models.embedContent()` |

### Streaming notes

- **OpenAI Chat Completions:** add `stream_options: { include_usage: true }` to receive final usage.
- Consume the original SDK iterator or its stream helpers. On raw streams, `tee()` and `toReadableStream()` may bypass Brello.
- If a stream ends before final counts arrive, the event is recorded with `usage: null`.
- Anthropic cache reads and cache creation are included in total input tokens.
- Google usage is recorded per wrapped method call. The Google client may make additional requests internally, for example for automatic continuation. For streams, consume the original async iterator to completion to capture the final usage. Embedding usage is unknown when Google returns no usable token counts.

## Configuration

Pass options to `new Brello({ apiKey, options })`. Explicit options override environment variables.

| Option                        | Environment variable  | Description                                                                      |
| ----------------------------- | --------------------- | -------------------------------------------------------------------------------- |
| `apiKey`                      | `BRELLO_API_KEY`      | Project ingestion key                                                            |
| `options.apiBaseUrl`          | `BRELLO_API_BASE_URL` | Self-hosted API URL. Default: `https://api.brello.app/v1`                        |
| `options.environment`         | `BRELLO_ENV`          | Key check. `prod`/`live` expects a live key, `staging`/`test` expects a test key |
| `options.serviceName`         | `BRELLO_SERVICE_NAME` | Adds a `serviceName` attribute                                                   |
| `options.enabled`             | `BRELLO_ENABLED`      | Set `false` / `0` to disable delivery                                            |
| `options.debug`               | `BRELLO_DEBUG`        | Set `true` / `1` to log event metadata and delivery outcomes                     |
| `options.hashEndUserId`       |                       | Send a project-scoped HMAC instead of the raw user ID                            |
| `options.debugIncludeContext` |                       | Include real user/attribute fields in debug logs. Local test data only           |

If the environment check fails, delivery is disabled but your provider client keeps serving requests.

### Self-hosted Brello

```bash
export BRELLO_API_BASE_URL="https://brello-api.example.com/v1"
```

Include the `/v1` prefix and use HTTPS. For local development, `http://localhost:8000/v1` works.

## Daily budget enforcement

When Brello reports an active daily budget block, a new wrapped provider call raises `BudgetExceededError`. Import it with `import { BudgetExceededError } from '@brello/sdk'`. The error has code `BRELLO_BUDGET_EXCEEDED` and a UTC `expiresAt` timestamp. Requests and streams that have already started can finish.

The SDK checks its cached block locally and refreshes configuration in the background. Calls can proceed while the first refresh is pending or after a block expires. Brello makes the decision from aggregated estimated costs. Actual costs can exceed the daily limit because of in-flight requests, aggregation and refresh delays, or connection outages.

## Delivery and flushing

Events are batched and sent in the background. Your provider calls never wait on a network request to Brello.

- A batch is sent after 20 events or about 2 seconds.
- The buffer holds up to 500 events or 2 MiB. Events expire after 60 seconds.
- Failed deliveries are retried with the same event ID, and back off on repeated errors. Provider calls continue during pauses.

Flush on shutdown or before a short-lived script exits:

```ts
await brello.flush(); // waits up to 5s
await brello.flush(10_000); // custom timeout
```

### Cloudflare Workers

Enable Node.js compatibility and pass the secret binding as `apiKey`:

```ts
const brello = new Brello({ apiKey: env.BRELLO_API_KEY });

// After your provider call or stream completes:
ctx.waitUntil(brello.flush());
```

On other serverless platforms, use the runtime's background-task hook, or await the flush before the invocation ends.

## Troubleshooting

**Status stays "Pending"**

1. Check that `BRELLO_API_KEY` is the correct project key.
2. Run with `BRELLO_DEBUG=1` to inspect delivery. User IDs and attributes are masked in debug output by default.
3. In scripts or serverless functions, make sure `brello.flush()` runs before the process exits.

## Links

- Website: https://brello.app
- Docs: https://brello.app/sdk/typescript/quickstart
- [Discord support](https://discord.gg/GRHPXw6GX5)
- [GitHub Issues](https://github.com/brello-app/sdk-typescript/issues)

## License

Released under the [MIT License](LICENSE).
