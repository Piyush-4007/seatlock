# Architecture decision records

Each ADR states the decision, the alternatives it beat, and what would make us revisit it. Format: context → decision → alternatives → consequences.

| #                                                      | Decision                                                                                             | Status   |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------- | -------- |
| [0001](0001-compute-lambda.md)                         | Compute: AWS Lambda (ARM64), no always-on servers                                                    | Accepted |
| [0002](0002-data-dynamodb-mrec-escrow.md)              | Data: DynamoDB global table (MREC) + seat escrow, not MRSC / DSQL / RDS                              | Accepted |
| [0003](0003-iac-cdk-typescript.md)                     | IaC: AWS CDK in TypeScript                                                                           | Accepted |
| [0004](0004-saga-dynamodb-state-machine.md)            | Booking saga on a DynamoDB state machine; Step Functions only for refunds                            | Accepted |
| [0005](0005-region-pair.md)                            | Regions: Mumbai + Hyderabad; Singapore only for the MRSC baseline                                    | Accepted |
| [0006](0006-seat-model.md)                             | Seat model: epoch-keyed per-seat items in blocks; sharded counters for GA                            | Accepted |
| [0007](0007-account-and-deploy-identity.md)            | Dedicated AWS member account; GitHub OIDC deploys, no access keys                                    | Accepted |
| [0008](0008-payments-mock-gateway-and-self-healing.md) | Payments: mock gateway with fault injection, settle-before-release, self-healing reconciler          | Accepted |
| [0009](0009-waiting-room-and-edge.md)                  | Waiting room: sharded positions, time-based admission, edge token check (CloudFront Functions + KVS) | Accepted |
| [0010](0010-witness-and-model-checked-escrow.md)       | Third-region witness for leases; model-checked escrow (two v1 bugs found and fixed)                  | Accepted |
| [0011](0011-fence-out-of-transactions.md)              | Fence checked before each seat write, not inside the transaction (found by the Sprint 4 storms)      | Accepted |
| [0012](0012-two-phase-hand-back.md)                    | Hand a slot back in two phases, gated on replication (model rejected two simpler versions)           | Accepted |
| [0013](0013-continuous-watch-before-takeover.md)       | Count a peer's silence only while continuously watching (found by the first live region-kill drill)  | Accepted |
| [0014](0014-lease-gated-on-serving-health.md)          | Renew the lease only while the region can serve (found by region-kill drill 2)                       | Accepted |
| [0015](0015-fast-adoption-and-race-safe-hand-back.md)  | Fast block adoption, and a hand-back that can race it (found by the first skew drill)                | Accepted |
| [0016](0016-hand-back-drains-degraded-sales.md)        | Hand-back waits for the holder's own sales, not only the returned blocks (found by the model)        | Accepted |
