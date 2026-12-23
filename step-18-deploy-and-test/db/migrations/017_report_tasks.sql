-- 017: Tasks on top of the sales report Workflow
--
-- Step 14 exposes each report as an MCP task. The task ID is the Workflow
-- instance ID (the report_id), so any copy of the stateless Worker can answer
-- for it: the state lives in this row plus the Workflow instance, never in
-- memory.
--
-- pending_input holds the one outstanding input request (an elicitation form)
-- the task is waiting on, so tasks/get can show it and tasks/update can answer
-- it. cancelled_at marks a task the user cancelled, so its task status stays
-- "cancelled" even after the Workflow is terminated.

alter table reports add column if not exists pending_input jsonb;
alter table reports add column if not exists input_answered_by text;
alter table reports add column if not exists cancelled_at timestamptz;

create index if not exists reports_status_idx on reports (org_id, status);
