import { setDefaultTimeout } from 'bun:test';

export const TEST_TIMEOUT_MS = 2000;

// The guard test lowers the limit in a child run so it need not wait out 2000ms. It can never raise it.
const cap = Number(process.env.HLM_TEST_TIMEOUT_CAP_MS);
setDefaultTimeout(cap > 0 && cap < TEST_TIMEOUT_MS ? cap : TEST_TIMEOUT_MS);
