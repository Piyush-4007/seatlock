import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { deriveKey } from './webhook.js';

const client = new SecretsManagerClient({});
const cache = new Map<string, { value: string; at: number }>();
const TTL_MS = 5 * 60_000;

/** Reads a secret string, cached per Lambda container for 5 minutes. */
export async function getSecret(secretId: string): Promise<string> {
  const hit = cache.get(secretId);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value;
  const r = await client.send(new GetSecretValueCommand({ SecretId: secretId }));
  if (!r.SecretString) throw new Error(`secret ${secretId} has no string value`);
  cache.set(secretId, { value: r.SecretString, at: Date.now() });
  return r.SecretString;
}

export interface GatewayKeys {
  /** Merchant -> gateway API key. */
  apiKey: string;
  /** Gateway -> merchant webhook signing secret. */
  webhookSecret: string;
}

/** Both keys are derived from one root secret, so one Secrets Manager secret serves both. */
export function gatewayKeysFromRoot(root: string): GatewayKeys {
  return {
    apiKey: deriveKey(root, 'mockgw-api-key'),
    webhookSecret: deriveKey(root, 'mockgw-webhook'),
  };
}

export async function gatewayKeys(secretId: string): Promise<GatewayKeys> {
  return gatewayKeysFromRoot(await getSecret(secretId));
}
