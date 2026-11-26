import type { CreateTableCommandInput } from '@aws-sdk/client-dynamodb';

/**
 * Physical schema of the single `seatlock` table. The CDK data stack and the
 * DynamoDB Local test table are both built from these names.
 */
export const TABLE_NAME = 'seatlock';
export const GSI1 = 'gsi1';
export const ATTR = {
  pk: 'pk',
  sk: 'sk',
  gsi1pk: 'gsi1pk',
  gsi1sk: 'gsi1sk',
  ttl: 'ttl',
} as const;

/** Same shape as the deployed table, for DynamoDB Local in tests. */
export function localTableInput(tableName: string): CreateTableCommandInput {
  return {
    TableName: tableName,
    BillingMode: 'PAY_PER_REQUEST',
    AttributeDefinitions: [
      { AttributeName: ATTR.pk, AttributeType: 'S' },
      { AttributeName: ATTR.sk, AttributeType: 'S' },
      { AttributeName: ATTR.gsi1pk, AttributeType: 'S' },
      { AttributeName: ATTR.gsi1sk, AttributeType: 'N' },
    ],
    KeySchema: [
      { AttributeName: ATTR.pk, KeyType: 'HASH' },
      { AttributeName: ATTR.sk, KeyType: 'RANGE' },
    ],
    GlobalSecondaryIndexes: [
      {
        IndexName: GSI1,
        KeySchema: [
          { AttributeName: ATTR.gsi1pk, KeyType: 'HASH' },
          { AttributeName: ATTR.gsi1sk, KeyType: 'RANGE' },
        ],
        Projection: { ProjectionType: 'KEYS_ONLY' },
      },
    ],
  };
}
