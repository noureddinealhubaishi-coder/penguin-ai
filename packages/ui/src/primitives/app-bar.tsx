import type { ReactNode } from 'react';

export interface AppBarProps {
  readonly productName: string;
  readonly tagline: string;
  readonly phaseLabel: string;
  readonly actions?: ReactNode;
}

export function AppBar({ productName, tagline, phaseLabel, actions }: AppBarProps) {
  return (
    <header className="flex h-16 shrink-0 items-center gap-3 border-b border-[var(--pg-border)] bg-[var(--pg-surface)] px-[var(--pg-space-lg)]">
      <div
        aria-hidden="true"
        className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-[var(--pg-accent)] text-lg font-bold text-[var(--pg-accent-text)]"
      >
        P
      </div>
      <div className="min-w-0">
        <p className="truncate text-sm font-semibold tracking-wide text-[var(--pg-text)]">
          {productName}
        </p>
        <p className="truncate text-xs text-[var(--pg-text-muted)]">{tagline}</p>
      </div>
      <span className="ms-2 hidden rounded-full border border-[var(--pg-border)] px-2 py-0.5 text-[11px] font-medium text-[var(--pg-text-muted)] sm:inline">
        {phaseLabel}
      </span>
      {actions ? <div className="ms-auto flex flex-wrap items-center gap-2">{actions}</div> : null}
    </header>
  );
}
