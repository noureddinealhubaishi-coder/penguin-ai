/**
 * Sensitive workspace paths that the read tools must never open. The match is case-insensitive
 * and applies to every path segment, so a nested `.env` or a file inside a `secrets` folder is
 * blocked as well. The list follows the S5 plan: `.env`, `.env.*`, `*.pem`, `*.key`,
 * `id_rsa*`, `credentials*`, `secrets*`, `.npmrc`, `.git/config` and `wp-config.php`.
 */
const SENSITIVE_EXACT_NAMES: ReadonlySet<string> = new Set(['.npmrc', 'wp-config.php']);

function isSensitiveSegment(segment: string): boolean {
  if (segment === '.env' || segment.startsWith('.env.')) {
    return true;
  }
  if (segment.endsWith('.pem') || segment.endsWith('.key')) {
    return true;
  }
  if (segment.startsWith('id_rsa')) {
    return true;
  }
  if (segment.startsWith('credentials') || segment.startsWith('secrets')) {
    return true;
  }
  return SENSITIVE_EXACT_NAMES.has(segment);
}

/** True when the relative path points at a path that may hold secrets or credentials. */
export function isSensitiveWorkspacePath(relativePath: string): boolean {
  if (typeof relativePath !== 'string' || relativePath.length === 0) {
    return false;
  }
  const segments = relativePath
    .replace(/\\/g, '/')
    .toLowerCase()
    .split('/')
    .filter((segment) => segment.length > 0 && segment !== '.');
  if (segments.length === 0) {
    return false;
  }
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index] as string;
    if (isSensitiveSegment(segment)) {
      return true;
    }
    if (segment === '.git' && segments[index + 1] === 'config') {
      return true;
    }
  }
  return false;
}
