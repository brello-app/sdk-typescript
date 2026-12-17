# Changelog

All notable changes to `@brello/sdk` will be recorded here.

## 0.0.8

- Add Vercel AI SDK 6 middleware for OpenAI, Anthropic, and Gemini AI Studio text generation and streaming.
- Apply project and end-user blocks before supported model calls and track provider usage without prompt or response content.

## 0.0.7

- Enforce project end-user blocks before new wrapped provider calls and report blocked calls to Brello.
- Expose the `end_user` scope on `BudgetExceededError`. Cached blocks expire if configuration refresh fails.

## 0.0.6

- Track Antseed requests with per-call USD estimates from response headers or streamed usage.
- Document trusted Antseed gateway origins, redirect rejection, and local buyer proxy setup.

## 0.0.5

- Enforce active project daily budget blocks before new wrapped provider calls.
- Document budget errors, provider options, attempt context, and flushing in the public API.

## 0.0.4

- Track OpenRouter Chat Completions through the official OpenRouter SDK or an OpenAI client connected to OpenRouter.
- Record requested and resolved models, endpoint kinds, and app-managed fallback attempts.

## Unreleased

- Add the initial TypeScript SDK scaffold.
- Add non-throwing API-key configuration status and local CRC-32 format validation.
- Add ESM/CommonJS build, lint, typecheck, test, and CI setup.
