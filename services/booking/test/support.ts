import { CreateTableCommand, DeleteTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import { makeDocClient, type Doc } from '@seatlock/shared/ddb';
import { gaPk, seatPk } from '@seatlock/shared/keys';
import { localTableInput } from '@seatlock/shared/table';
import type { BookingDeps } from '../src/holds.js';

/** DynamoDB Local endpoint; integration tests are skipped when unset. */
export const DDB_ENDPOINT = process.env.DDB_ENDPOINT;

export const REGION = 'ap-south-1';

export async function makeTestTable(): Promise<{
  ddb: Doc;
  table: string;
  drop: () => Promise<void>;
}> {
  const table = `seatlock_test_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
  const raw = new DynamoDBClient({
    endpoint: DDB_ENDPOINT,
    region: 'local',
    credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
  });
  await raw.send(new CreateTableCommand(localTableInput(table)));
  return {
    ddb: makeDocClient({ endpoint: DDB_ENDPOINT! }),
    table,
    drop: async () => {
      await raw.send(new DeleteTableCommand({ TableName: table })).catch(() => undefined);
    },
  };
}

/** A controllable clock for expiry tests. */
export function testDeps(ddb: Doc, table: string, startMs = Date.UTC(2026, 10, 26, 10, 0, 0)) {
  let now = startMs;
  const deps: BookingDeps = {
    ddb,
    table,
    region: REGION,
    now: () => now,
    holdTtlMs: 5 * 60_000,
  };
  return {
    deps,
    advance: (ms: number) => {
      now += ms;
    },
    get now() {
      return now;
    },
  };
}

export interface SeatRow {
  block: string;
  seat: string;
  status: string;
  holdId?: string;
}

/** Latest-epoch state of every seat in the given blocks. */
export async function readSeats(ddb: Doc, table: string, eventId: string, blocks: string[]) {
  const rows: SeatRow[] = [];
  for (const block of blocks) {
    const r = await ddb.send(
      new QueryCommand({
        TableName: table,
        KeyConditionExpression: 'pk = :pk',
        ExpressionAttributeValues: { ':pk': seatPk(eventId, block) },
        ConsistentRead: true,
      }),
    );
    const latest = new Map<string, Record<string, unknown>>();
    for (const it of r.Items ?? []) {
      const seat = /^SEAT#([^#]+)#E#/.exec(it.sk as string)![1]!;
      const prev = latest.get(seat);
      if (!prev || (prev.sk as string) < (it.sk as string)) latest.set(seat, it);
    }
    for (const [seat, it] of latest) {
      rows.push({
        block,
        seat,
        status: it.status as string,
        ...(it.hold_id ? { holdId: it.hold_id as string } : {}),
      });
    }
  }
  return rows;
}

export async function readGaRemaining(ddb: Doc, table: string, eventId: string): Promise<number> {
  const r = await ddb.send(
    new QueryCommand({
      TableName: table,
      KeyConditionExpression: 'pk = :pk',
      ExpressionAttributeValues: { ':pk': gaPk(eventId) },
      ConsistentRead: true,
    }),
  );
  return (r.Items ?? []).reduce((n, it) => n + (it.remaining as number), 0);
}
