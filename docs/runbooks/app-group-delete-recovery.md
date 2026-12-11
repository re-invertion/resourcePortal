# App Group deletion recovery

App Group deletion is asynchronous. `DELETE /tenants/:tenantId/app-groups/:appGroupId`
marks the group `Deleting` and creates one `APP_GROUP_DELETE` operation with the
idempotency key `app-group-delete:<appGroupId>`. A `Success` audit entry means the
request was accepted, not that the group is already gone.

## Diagnose a group stuck in `Deleting`

1. Read the group and its operation history:
   ```
   GET /tenants/:tenantId/app-groups/:appGroupId
   GET /tenants/:tenantId/operations?resourceType=AppGroup&resourceId=:appGroupId
   GET /tenants/:tenantId/operations/:operationId/events
   ```
   The resource-scoped list is not limited to the latest global 100 operations.
2. Check `status`, `attempt`, `maxAttempts`, `leaseOwner`, `leaseExpiresAt`,
   `errorCode` and `errorMessage`.
3. If the operation is `Pending` without a live lease, the worker has not claimed
   it yet or the queue is stalled.
4. If it is `Running` with an expired lease, the worker died. The worker leases
   expire and the operation is reclaimed automatically.
5. If it is `Failed`/`RollbackFailed`, read the error. Typical retryable errors are
   runtime cleanup (`AppGroupRuntimeCleanupFailed`) and GPU verification
   (`AppGroupGpuRuntimeCleanupIncomplete`).

## Recover

1. Re-issue the same `DELETE` after the blocker is cleared. The endpoint reuses
   an active operation and revives a terminal one in place, writing an
   `OperationRequeued` event with the previous status. No duplicate `Operation`
   row is created.
2. Alternatively, an operator with `operation.retry` may call
   `POST /tenants/:tenantId/operations/:operationId/retry`.
3. If the operation is missing entirely, re-issue `DELETE`; it creates the
   idempotent operation again.
4. Watch the group until it disappears and the operation reaches `Succeeded`.

The worker deletes group-owned config/variable/secret attachments before the
App Group cascade, so a historical `P2003 ConfigAttachment_configId_fkey` no
longer strands the deletion. Persistent volumes, shared configs/secrets and
domains are not removed by this path.

## Do not

- Do not delete database rows or volumes manually as a substitute for the
  operation path.
- Do not force-free a GPU; GPU capacity is released only after every Swarm node
  confirms that the GPU-backed workloads are gone.
- Do not mark the operation `Succeeded` by hand.
