import type { ReactNode } from "react";

/** A page of an app: one title, one sentence that says what it is for, then sections. */
export const PageTitle = ({ title, children }: { title: string; children?: ReactNode }) => (
  <div>
    <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
    {children && <p className="mt-1.5 max-w-[60ch] leading-relaxed text-muted-foreground">{children}</p>}
  </div>
);

export const Section = ({ title, children }: { title: string; children: ReactNode }) => (
  <section>
    <h2 className="mb-2 text-base font-semibold">{title}</h2>
    {children}
  </section>
);
