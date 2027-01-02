import type * as DatabaseClient from '@/lib/clients/database-client';
import type * as DatabaseConfig from '@/lib/config/database-config';
import type * as RecordModule from '@/lib/database/repositories/stacks-repository-record';
import { mockModule } from '@/lib/test/mock-module';

/** Stands in for the database row that names the stacks repository. */
export const recordedRepository = {
  id: null as string | null,
  getId: readId,
  claim: recordId,
  pushBase: null as string | null,
  readPushBase,
  savePushBase,
};

function readPushBase(): Promise<string | null> {
  return Promise.resolve(recordedRepository.pushBase);
}

async function savePushBase(commit: string | null): Promise<void> {
  recordedRepository.pushBase = commit;
  return await Promise.resolve();
}

function readId(): Promise<string | null> {
  return Promise.resolve(recordedRepository.id);
}

async function recordId(id: string): Promise<void> {
  recordedRepository.id ??= id;
  return await Promise.resolve();
}

export function resetRecordedRepository(): void {
  recordedRepository.id = null;
  recordedRepository.pushBase = null;
  recordedRepository.getId = readId;
  recordedRepository.claim = recordId;
}

export function mockStacksRepositoryRecord(): void {
  mockModule<typeof DatabaseClient>('@/lib/clients/database-client', (real) => ({
    ...real,
    databaseConnectionManager: { getClient: () => Promise.resolve({ getPool: () => ({}) }) },
  }));
  mockModule<typeof DatabaseConfig>('@/lib/config/database-config', (real) => ({
    ...real,
    loadDatabaseConfig: () => ({}),
  }));
  mockModule<typeof RecordModule>(
    '@/lib/database/repositories/stacks-repository-record',
    (real) => ({
      ...real,
      StacksRepositoryRecord: class {
        getId = () => recordedRepository.getId();
        claim = (id: string) => recordedRepository.claim(id);
        getPushBase = () => recordedRepository.readPushBase();
        setPushBase = (commit: string | null) => recordedRepository.savePushBase(commit);
      },
    }),
  );
}
