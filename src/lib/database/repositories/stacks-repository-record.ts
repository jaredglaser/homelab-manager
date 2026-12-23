import type { Pool } from 'pg';

/** The one row that says which stacks repository this install uses. */
export class StacksRepositoryRecord {
  constructor(private readonly pool: Pool) {}

  async getId(): Promise<string | null> {
    const result = await this.pool.query<{ id: string }>('SELECT id FROM stacks_repository');
    return result.rows.at(0)?.id ?? null;
  }

  /** Records the ID unless one is recorded already. */
  async claim(id: string): Promise<void> {
    await this.pool.query('INSERT INTO stacks_repository (id) VALUES ($1) ON CONFLICT DO NOTHING', [id]);
  }
}
