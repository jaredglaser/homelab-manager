import type { Pool } from 'pg';

export class StacksRepositoryRecord {
  constructor(private readonly pool: Pool) {}

  async getId(): Promise<string | null> {
    const result = await this.pool.query<{ id: string }>('SELECT id FROM stacks_repository');
    return result.rows.at(0)?.id ?? null;
  }

  async claim(id: string): Promise<void> {
    await this.pool.query('INSERT INTO stacks_repository (id) VALUES ($1) ON CONFLICT DO NOTHING', [id]);
  }

  /** The commit from before a git push whose deploys are not in the queue yet. */
  async getPushBase(): Promise<string | null> {
    const result = await this.pool.query<{ push_base: string | null }>('SELECT push_base FROM stacks_repository');
    return result.rows.at(0)?.push_base ?? null;
  }

  async setPushBase(commit: string | null): Promise<void> {
    await this.pool.query('UPDATE stacks_repository SET push_base = $1', [commit]);
  }
}
