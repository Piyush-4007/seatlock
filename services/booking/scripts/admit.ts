/** Test-client helper: go through the waiting room like a real buyer and get admitted. */
export interface Admission {
  buyerId: string;
  token: string;
  position: number;
}

export async function joinAndAdmit(
  api: string,
  eventId: string,
  timeoutMs = 120_000,
): Promise<Admission> {
  const call = async (url: string, init: RequestInit) => {
    for (let i = 0; ; i++) {
      const res = await fetch(url, init).catch(() => undefined);
      if (res && res.status !== 429 && res.status < 500)
        return { status: res.status, body: (await res.json()) as Record<string, unknown> };
      if (i >= 6) throw new Error(`${url} kept failing (${res?.status ?? 'network'})`);
      await new Promise((r) => setTimeout(r, 250 * 2 ** i));
    }
  };
  const j = await call(`${api}/queue/join`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ eventId }),
  });
  if (j.status !== 201) throw new Error(`join failed ${j.status} ${JSON.stringify(j.body)}`);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const s = await call(`${api}/queue/status`, {
      headers: { 'x-queue-ticket': j.body.ticket as string },
    });
    if (s.body.state === 'ADMITTED') {
      return {
        buyerId: s.body.buyerId as string,
        token: s.body.admissionToken as string,
        position: s.body.position as number,
      };
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error('not admitted in time');
}
