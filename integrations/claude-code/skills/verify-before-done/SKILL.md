---
name: verify-before-done
description: Use before reporting any task as done, finished or complete. You may not report done without a verified verdict from the myco-gate MCP server's myco_gate_check tool.
---

# Verify before done

Rule: you may not report done without a `verified` gate verdict.

Before you say a task is done, finished or complete, call the `myco_gate_check` tool of the
`myco-gate` MCP server with the task id and run id you were assigned, and a one-line `claim`
saying what you did. Only a result with `"verdict": "verified"` and `"accepted": true` lets
you report done. Decide on `accepted` and `reasonCodes`, not on the wording of `reasons`.

## On `refuted`

The saved state contradicts the task. The work is not done.

- Read `reasonCodes` and `reasons` to see what is missing or wrong.
- Fix the work, save it, then call the gate again.
- Do not report done. Do not restate the claim more strongly and retry; the gate never reads
  the claim.

## On `uncertain`

The gate could not decide. This is not done either.

- `ASSIGNMENT_MISMATCH`: you named a task or run other than the one this gate serves. Call it
  again with the assigned ids.
- `INVALID_REQUEST`, `UNKNOWN_FIELD`, `ORACLE_INPUT_REJECTED`: send only `taskId`, `runId` and
  `claim`.
- Anything else (state missing or unreadable, harness failure): make sure the work is saved,
  try once more, and if it is still `uncertain`, stop and tell the user the task is not
  verified and why. Never report it as done.

## If the gate is not available

If the `myco_gate_check` tool is missing or fails to start, say the task is not verified and
that the gate is unavailable. Do not report done.
