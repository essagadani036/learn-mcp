import type { ReactNode } from "react";

// A horizontal bar chart, shared by the sales chart and the dashboard. Each
// bar's label, value and extra line are real text, so a screen reader reads the
// same numbers the bars show. The caller sends strings it has already
// formatted: the chart never does money arithmetic.

export type ChartDatum = {
  label: string;
  value: number;
  display: string;
  extra?: string;
};

export function BarChart(props: {
  title: string;
  data: ChartDatum[];
  empty?: string;
  total?: ReactNode;
}) {
  const max = props.data.reduce(
    (highest, datum) => Math.max(highest, Math.abs(datum.value)),
    0,
  );

  if (props.data.length === 0) {
    return <p className="notice notice-empty">{props.empty ?? "No data."}</p>;
  }

  return (
    <>
      {props.total ? (
        <div className="total chart-total">
          <span>Total</span>
          <strong>{props.total}</strong>
        </div>
      ) : null}
      <ol className="bars" aria-label={props.title}>
        {props.data.map((datum, index) => {
          const width =
            max > 0 && datum.value > 0
              ? Math.min(100, Math.max(2, (datum.value / max) * 100))
              : 0;
          return (
            <li className="bar-row" key={`${datum.label}-${index}`}>
              <span className="bar-label">{datum.label}</span>
              <span className="bar-track" aria-hidden="true">
                <span className="bar-fill" style={{ width: `${width}%` }} />
              </span>
              <span className="bar-value">
                {datum.display}
                {datum.extra ? (
                  <span className="bar-extra">{datum.extra}</span>
                ) : null}
              </span>
            </li>
          );
        })}
      </ol>
    </>
  );
}
