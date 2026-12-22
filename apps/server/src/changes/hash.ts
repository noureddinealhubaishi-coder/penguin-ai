import { createHash } from 'node:crypto';

/** SHA-256 hex digest of a UTF-8 text. It is the single hash helper of the server layer. */
export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}
