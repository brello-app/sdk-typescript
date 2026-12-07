# Changelog

All notable changes to `@brello/sdk` will be recorded here.

## Unreleased

- Track Antseed requests with `provider: 'antseed'`, using the per-request cost from the response headers, or the serving seller's prices for streamed responses.

## 0.0.4

- Track OpenRouter Chat Completions through the official OpenRouter SDK or an OpenAI client connected to OpenRouter.
- Record requested and resolved models, endpoint kinds, and app-managed fallback attempts.

## Unreleased

- Add the initial TypeScript SDK scaffold.
- Add non-throwing API-key configuration status and local CRC-32 format validation.
- Add ESM/CommonJS build, lint, typecheck, test, and CI setup.
