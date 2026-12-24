// The composable widget library. Each part takes the same props whatever
// widget renders it, so the model can combine them and every screen looks
// consistent.
export { BarChart, type ChartDatum } from "./BarChart";
export { DataTable, type TableColumn, type TableRow } from "./DataTable";
export { FormActions, FormField } from "./FormField";
export { KpiCard, KpiGrid, type KpiProps, type KpiTone } from "./KpiCard";
export {
  ReportSummaryView,
  ReportView,
  statusLabel,
  type ReportSummary,
  type ReportTopEntry,
} from "./ReportView";
export {
  parseDashboard,
  type Dashboard,
  type DashboardBlock,
  type DashboardDraft,
  type DashboardEvent,
  type DashboardKpi,
} from "./dashboard";
