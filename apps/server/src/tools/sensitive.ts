/**
 * Sensitive workspace path classification for S5.3a.
 *
 * Two groups exist:
 * - Always blocked: `.git` as any path segment (including `.git/config`), `*.pem`, `*.key`,
 *   `id_rsa*` and `.npmrc`. No approval can open them.
 * - Approval required: `.env`, `.env.*`, `credentials*`, `secrets*` and `wp-config.php`. Only
 *   `fs_read` may ask the owner for explicit approval for one read; list and search still hide or
 *   skip them, and without an approval coordinator `fs_read` blocks them directly.
 *
 * The match is case-insensitive and applies to every path segment, so a nested `.env` or a file
 * inside a `secrets` folder is treated the same as one at the workspace root.
 */
const ALWAYS_BLOCKED_EXACT_NAMES: ReadonlySet<string> = new Set(['.npmrc']);
const APPROVAL_EXACT_NAMES: ReadonlySet<string> = new Set(['wp-config.php']);

function isAlwaysBlockedSegment(segment: string): boolean {
  if (segment === '.git') {
    return true;
  }
  if (segment.endsWith('.pem') || segment.endsWith('.key')) {
    return true;
  }
  if (segment.startsWith('id_rsa')) {
    return true;
  }
  return ALWAYS_BLOCKED_EXACT_NAMES.has(segment);
}

function isApprovalSensitiveSegment(segment: string): boolean {
  if (segment === '.env' || segment.startsWith('.env.')) {
    return true;
  }
  if (segment.startsWith('credentials') || segment.startsWith('secrets')) {
    return true;
  }
  return APPROVAL_EXACT_NAMES.has(segment);
}

function normalizeSegments(relativePath: string): readonly string[] {
  if (typeof relativePath !== 'string' || relativePath.length === 0) {
    return [];
  }
  return relativePath
    .replace(/\\/g, '/')
    .toLowerCase()
    .split('/')
    .filter((segment) => segment.length > 0 && segment !== '.');
}

/** True when no approval can open this path: any `.git` segment, keys, `.npmrc`. */
export function isAlwaysBlockedWorkspacePath(relativePath: string): boolean {
  const segments = normalizeSegments(relativePath);
  return segments.some((segment) => isAlwaysBlockedSegment(segment));
}

/** True when `fs_read` may ask for one explicit approval for this path. */
export function isApprovalSensitiveWorkspacePath(relativePath: string): boolean {
  const segments = normalizeSegments(relativePath);
  return !isAlwaysBlockedWorkspacePath(relativePath) && segments.some(isApprovalSensitiveSegment);
}

/** True when the relative path points at a path that may hold secrets or credentials. */
export function isSensitiveWorkspacePath(relativePath: string): boolean {
  const segments = normalizeSegments(relativePath);
  if (segments.length === 0) {
    return false;
  }
  return segments.some(
    (segment) => isAlwaysBlockedSegment(segment) || isApprovalSensitiveSegment(segment),
  );
}
