/**
 * What a signed-in client is told about paid runs this server stops and keeps,
 * beside `sessionServerInfo()` (lib/auto-analyze.ts) in `server` of `GET /api/auth/me`:
 *
 * `workflowCancel`: `DELETE /api/jobs/wf-…` cancels a running workflow (routes/workflows.ts):
 * no step after the stop starts, and nothing that answers after it is stored. A client that does
 * not see it is talking to a server where a workflow cannot be stopped (the DELETE is 404) and
 * offers no stop for one.
 *
 * `suggestionRunIds`: `POST …/suggestions/analyze` takes `clientRunId` and keeps its answer
 * (lib/tool-runs.ts): the same id again gets the saved answer and the model is not paid twice.
 * A client that does not see it sends no id (an older server refuses the field).
 */
export function runServerInfo(): { workflowCancel: true; suggestionRunIds: true } {
  return { workflowCancel: true, suggestionRunIds: true };
}
