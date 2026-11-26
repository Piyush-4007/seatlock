import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

export type Doc = DynamoDBDocumentClient;

export interface DocClientOptions {
  region?: string;
  /** DynamoDB Local endpoint, e.g. http://localhost:8000. */
  endpoint?: string;
}

export function makeDocClient(opts: DocClientOptions = {}): Doc {
  const client = new DynamoDBClient({
    ...(opts.region ? { region: opts.region } : {}),
    ...(opts.endpoint
      ? {
          endpoint: opts.endpoint,
          region: opts.region ?? 'local',
          credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
        }
      : {}),
    maxAttempts: 3,
  });
  return DynamoDBDocumentClient.from(client, {
    marshallOptions: { removeUndefinedValues: true },
  });
}

interface CancellationReason {
  Code?: string;
}

/** True for a TransactWriteItems that was cancelled (conditions or conflicts). */
export function cancellationReasons(err: unknown): string[] | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const e = err as { name?: string; CancellationReasons?: CancellationReason[] };
  if (e.name !== 'TransactionCanceledException') return undefined;
  return (e.CancellationReasons ?? []).map((r) => r.Code ?? 'None');
}

export function isConditionalCheckFailed(err: unknown): boolean {
  return (
    !!err &&
    typeof err === 'object' &&
    (err as { name?: string }).name === 'ConditionalCheckFailedException'
  );
}
