import { z } from 'zod';
import { join } from 'node:path';

export const STACKS_REPO_NAME = 'stacks';

const GitConfigSchema = z.object({
  reposDir: z.string().trim().min(1),
  repoName: z.string().trim().min(1),
  repoPath: z.string().trim().min(1),
});

export type GitConfig = z.infer<typeof GitConfigSchema>;

/**
 * Load git management configuration from environment variables.
 *
 * @returns Validated git configuration
 */
export function loadGitConfig(): GitConfig {
  const reposDir = process.env.GIT_REPOS_DIR || '/data/repos';
  const repoPath = join(reposDir, `${STACKS_REPO_NAME}.git`);

  return GitConfigSchema.parse({ reposDir, repoName: STACKS_REPO_NAME, repoPath });
}
