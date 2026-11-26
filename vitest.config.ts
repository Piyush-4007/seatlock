import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: [
      'infra/test/**/*.test.ts',
      'services/*/test/**/*.test.ts',
      'mock-gateway/test/**/*.test.ts',
    ],
    // CDK synth inside tests is slow on a cold start
    testTimeout: 60_000,
  },
});
