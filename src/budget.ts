import { object } from './telemetry/metadata.js';

const UTC_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const DAY_MS = 86_400_000;

/**
 * A current Brello budget block prevented a new provider call.
 * `expiresAt` is when the cached block expires, as an ISO UTC timestamp. A refresh
 * can update the decision, so the timestamp does not guarantee the next call will run.
 */
export class BudgetExceededError extends Error {
  readonly code = 'BRELLO_BUDGET_EXCEEDED';

  constructor(readonly expiresAt: string, readonly scope: 'project' | 'end_user' = 'project') {
    super(scope === 'end_user' ? 'Brello has temporarily restricted this end user.' : 'The Brello project daily budget has been exceeded.');
    this.name = 'BudgetExceededError';
  }
}

export interface BudgetBlock {
  expiresAt: string;
  deadline: number;
}

function utcTime(value: unknown): number {
  if (typeof value !== 'string' || !UTC_TIMESTAMP.test(value) || value.startsWith('0000')) return NaN;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed) || new Date(parsed).toISOString().slice(0, 19) !== value.slice(0, 19)) return NaN;
  return parsed;
}

/** Undefined means unusable config. Null replaces a previous block with an allowed state. */
export function readBudget(data: Record<string, unknown>, started: number): BudgetBlock | null | undefined {
  if (!Object.hasOwn(data, 'budget')) return null;
  const budget = object(data.budget);
  if (budget.state === 'allowed' || budget.state === 'unknown') return null;
  if (budget.state !== 'blocked' || budget.reason !== 'daily_budget_exceeded') return undefined;
  const serverTime = utcTime(data.serverTime);
  const expiry = utcTime(budget.expiresAt);
  if (!Number.isFinite(serverTime) || !Number.isFinite(expiry)) return undefined;
  const midnight = (Math.floor(serverTime / DAY_MS) + 1) * DAY_MS;
  const expiresAt = Math.min(expiry, midnight);
  return { expiresAt: new Date(expiresAt).toISOString(), deadline: started + expiresAt - serverTime };
}
