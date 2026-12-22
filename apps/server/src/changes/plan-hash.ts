import { computePlanHash, type ChangePlan } from '@penguin/core';
import { sha256Hex } from './hash.js';

/**
 * Fingerprint of a change plan. The canonical text and field order live in `@penguin/core`;
 * this server function supplies the SHA-256 implementation.
 */
export function planHash(plan: ChangePlan): string {
  return computePlanHash(plan, sha256Hex);
}
