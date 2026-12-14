import * as Separator from '@radix-ui/react-separator';
import type { ReactNode } from 'react';

export interface PanelProps {
  readonly title: string;
  readonly description?: string;
  readonly children: ReactNode;
  readonly footer?: ReactNode;
}

export function Panel({ title, description, children, footer }: PanelProps) {
  return (
    <section
      aria-label={title}
      className="flex min-w-0 flex-col rounded-lg border border-[var(--pg-border)] bg-[var(--pg-surface)]"
    >
      <header className="px-[var(--pg-space-lg)] pt-[var(--pg-space-lg)] pb-[var(--pg-space-md)]">
        <h2 className="text-sm font-semibold tracking-wide text-[var(--pg-text)]">{title}</h2>
        {description ? (
          <p className="mt-1 text-xs text-[var(--pg-text-muted)]">{description}</p>
        ) : null}
      </header>
      <Separator.Root className="h-px bg-[var(--pg-border)]" />
      <div className="flex-1 px-[var(--pg-space-lg)] py-[var(--pg-space-lg)] text-sm">
        {children}
      </div>
      {footer ? (
        <>
          <Separator.Root className="h-px bg-[var(--pg-border)]" />
          <footer className="px-[var(--pg-space-lg)] py-[var(--pg-space-md)] text-xs text-[var(--pg-text-muted)]">
            {footer}
          </footer>
        </>
      ) : null}
    </section>
  );
}
