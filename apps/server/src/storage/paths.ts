import { homedir } from 'node:os';
import { join } from 'node:path';

/** Folder name inside the platform application data directory. It matches the Tauri identifier. */
export const APP_DATA_FOLDER = 'ai.penguin.desktop';

export const DATABASE_FILE_NAME = 'penguin.db';

export interface AppDataPathOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly platform?: NodeJS.Platform;
  readonly home?: string;
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Returns the application data directory. `PENGUIN_DATA_DIR` wins when it is set, which is how a
 * test or a portable install points the engine at another folder. The database never lives in the
 * repository: the default folder is always outside it.
 */
export function resolveAppDataDir(options: AppDataPathOptions = {}): string {
  const env = options.env ?? process.env;
  const override = nonEmpty(env['PENGUIN_DATA_DIR']);
  if (override) {
    return override;
  }
  const platform = options.platform ?? process.platform;
  const home = options.home ?? homedir();

  if (platform === 'win32') {
    const appData = nonEmpty(env['APPDATA']) ?? join(home, 'AppData', 'Roaming');
    return join(appData, APP_DATA_FOLDER);
  }
  if (platform === 'darwin') {
    return join(home, 'Library', 'Application Support', APP_DATA_FOLDER);
  }
  const dataHome = nonEmpty(env['XDG_DATA_HOME']) ?? join(home, '.local', 'share');
  return join(dataHome, APP_DATA_FOLDER);
}

export function resolveDatabasePath(options: AppDataPathOptions = {}): string {
  return join(resolveAppDataDir(options), DATABASE_FILE_NAME);
}
