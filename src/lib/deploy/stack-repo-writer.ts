import type { StackRepoWriter } from '@/lib/deploy/pipeline';
import { parseManifest } from '@/lib/git/manifest';
import { isAncestor, readFileFromRepo } from '@/lib/git/repo';
import { commitToStacksRepository, openStacksRepository } from '@/lib/git/stacks-repository';
import { MANIFEST, removeStackFromManifest as buildRemoveStackFromManifestPlan } from '@/lib/stacks/stack-repo-layout';

/**
 * Create a StackRepoWriter backed by the configured git repo.
 * Idempotent per stack: if the stack is already absent from the manifest and
 * its files are gone, the commit becomes a no-op.
 */
export function createStackRepoWriter(): StackRepoWriter {
  return {
    async removeStackFromManifest(stackName: string): Promise<{ commitSha: string }> {
      const commitSha = await commitToStacksRepository(buildRemoveStackFromManifestPlan(stackName));
      return { commitSha };
    },
    async hasStackOnHost(stackName: string, host: string): Promise<boolean> {
      const manifest = parseManifest(await readFileFromRepo(await openStacksRepository(), MANIFEST));
      return Object.entries(manifest.stacks).some(([name, entry]) => name === stackName && entry.host === host);
    },
    async commitContains(commitSha: string, earlierSha: string): Promise<boolean> {
      return await isAncestor(await openStacksRepository(), earlierSha, commitSha);
    },
  };
}
