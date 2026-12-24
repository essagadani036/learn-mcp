import type { ReactNode } from "react";
import { formatAmount, formatCell } from "../shared";

// One table for every widget that shows rows. The server sends plain column
// definitions and JSON rows; the table only formats them as text, so a value
// that arrives from the database can never become markup.

export type TableColumnFormat = "text" | "amount" | "number" | "date";

export type TableColumn = {
  key: string;
  header: string;
  numeric?: boolean;
  format?: TableColumnFormat;
};

export type TableRow = Record<string, unknown>;

function cellText(value: unknown, format: TableColumnFormat | undefined): string {
  switch (format) {
    case "amount":
      return formatAmount(value);
    case "number": {
      const number = typeof value === "number" ? value : Number(value);
      return Number.isFinite(number) ? String(number) : formatCell(value);
    }
    case "date": {
      const text = formatCell(value);
      const match = /^(\d{4}-\d{2}-\d{2})/.exec(text);
      return match ? match[1] : text;
    }
    default:
      return formatCell(value);
  }
}

export function DataTable(props: {
  caption: string;
  columns: TableColumn[];
  rows: TableRow[];
  footer?: ReactNode;
  empty?: string;
}) {
  if (props.rows.length === 0) {
    return <p className="notice notice-empty">{props.empty ?? "No rows."}</p>;
  }

  return (
    <div className="table-wrap">
      <table>
        <caption className="sr-only">{props.caption}</caption>
        <thead>
          <tr>
            {props.columns.map((column) => (
              <th
                key={column.key}
                scope="col"
                className={column.numeric ? "num" : undefined}
              >
                {column.header}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {props.rows.map((row, index) => (
            <tr key={index}>
              {props.columns.map((column) => (
                <td
                  key={column.key}
                  className={column.numeric ? "num" : undefined}
                >
                  {cellText(row[column.key], column.format)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
        {props.footer ? <tfoot>{props.footer}</tfoot> : null}
      </table>
    </div>
  );
}
