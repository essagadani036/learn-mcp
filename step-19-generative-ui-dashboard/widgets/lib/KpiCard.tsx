import type { ReactNode } from "react";

// A KPI card is the smallest part of the dashboard library: one number, its
// label and an optional hint that says what the number covers. Every widget
// uses the same props, so the model can ask for a KPI anywhere a block fits.

export type KpiTone = "neutral" | "positive" | "warning" | "negative";

export type KpiProps = {
  label: string;
  value: ReactNode;
  hint?: ReactNode;
  tone?: KpiTone;
};

export function KpiCard({ label, value, hint, tone = "neutral" }: KpiProps) {
  return (
    <div className={`kpi kpi-${tone}`}>
      <span className="kpi-label">{label}</span>
      <strong className="kpi-value">{value}</strong>
      {hint ? <span className="kpi-hint">{hint}</span> : null}
    </div>
  );
}

export function KpiGrid({ children }: { children: ReactNode }) {
  return <div className="kpi-grid">{children}</div>;
}
