import { useState, type ComponentProps } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { ChevronRight, CircleHelp } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogTitle, DialogBody, DialogFooter } from '@/components/ui/dialog';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Spinner } from '@/components/ui/spinner';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import Markdown from '@/components/shared/Markdown';
import { cn } from '@/lib/utils/cn';
import { isSafeHttpUrl } from '@/lib/url-safety';
import { checkImageUpdates, getImageChangelog } from '@/data/stacks/functions';
import { IMAGE_CHANGELOG_QUERY_KEY, IMAGE_UPDATE_INFO_QUERY_KEY } from '@/lib/constants/stacks-keys';
import { compareVersions, constraintFromTag, matchesConstraint, newerVersionOutsideTag, newerVersionsUnknown, normalizeVersion } from '@/lib/image-updates/version';
import type { ImageUpdateSummary } from '@/types/image-updates';
import type { StackContainer } from '@/types/stacks';

/** Human "checked N ago" text. The injected now keeps tests deterministic. */
export function relativeCheckedAt(iso: string, now: number = Date.now()): string {
  const seconds = Math.round((now - new Date(iso).getTime()) / 1000);
  if (seconds < 60) return 'just now';
  const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
  if (seconds < 3600) return rtf.format(-Math.round(seconds / 60), 'minute');
  if (seconds < 86400) return rtf.format(-Math.round(seconds / 3600), 'hour');
  return rtf.format(-Math.round(seconds / 86400), 'day');
}

interface ImageUpdateDialogProps {
  open: boolean;
  onClose: () => void;
  stackName: string;
  host: string;
  container: StackContainer;
  summary: ImageUpdateSummary | null;
}

type ReleaseView = 'matching' | 'all';

function splitImage(image: string): { name: string; tag: string | null; digest: string | null } {
  const [ref, digest = null] = image.split('@');
  const colon = ref.lastIndexOf(':');
  if (colon <= ref.lastIndexOf('/')) return { name: ref, tag: null, digest };
  return { name: ref.slice(0, colon), tag: ref.slice(colon + 1), digest };
}

const SHORT_DIGEST_LENGTH = 'sha256:'.length + 12;

function tagNamesVersion(tag: string | null, version: string): boolean {
  if (tag === version) return true;
  const fromTag = tag !== null ? normalizeVersion(tag) : null;
  const declared = normalizeVersion(version);
  return fromTag !== null && fromTag.patch !== null && declared !== null && compareVersions(fromTag, declared) === 0;
}

const TONE_CLASS = {
  neutral: '',
  success: 'bg-success/15 text-success',
  warning: 'bg-warning/15 text-warning',
};

function stateBadge(summary: ImageUpdateSummary | null, tag: string | null, digest: string | null): { label: string; tone: keyof typeof TONE_CLASS } {
  if (summary?.error) return { label: 'Check failed', tone: 'warning' };
  if (summary?.updateAvailable === true) {
    return { label: summary.latestMatchingTag ? `Update available: ${summary.latestMatchingTag}` : 'Update available', tone: 'success' };
  }
  if (summary === null || summary.updateAvailable === null) {
    if (digest !== null) return { label: 'Digest pin', tone: 'neutral' };
    return { label: tag === null || constraintFromTag(tag) === null ? 'Floating tag' : 'No version info', tone: 'neutral' };
  }
  const newerVersion = newerVersionOutsideTag(summary);
  if (newerVersion !== null) return { label: `Newer version: ${newerVersion}`, tone: 'neutral' };
  return { label: newerVersionsUnknown(summary) ? 'Tag up to date' : 'Up to date', tone: 'neutral' };
}

function WrappingBadge({ className, ...props }: ComponentProps<typeof Badge>) {
  return <Badge variant="secondary" className={cn('h-auto min-h-6 max-w-full shrink justify-start rounded-xl py-0.5 whitespace-normal wrap-anywhere', className)} {...props} />;
}

function ImageBadges({ summary, tag, digest }: Readonly<{ summary: ImageUpdateSummary | null; tag: string | null; digest: string | null }>) {
  const state = stateBadge(summary, tag, digest);
  const guessedFromTag = summary?.versionSource === 'tag';
  const currentVersion = guessedFromTag ? null : summary?.currentVersion;
  const wasCompared = summary !== null && !summary.error && !summary.notFromRegistry;
  const declaresNoVersion = wasCompared && !currentVersion;
  const tagIsFullVersion = tag !== null && (normalizeVersion(tag)?.patch ?? null) !== null;
  return (
    <div className="flex flex-wrap gap-1.5">
      {(tag !== null || digest === null) && <WrappingBadge>{tag ?? 'latest'}</WrappingBadge>}
      {digest !== null && <WrappingBadge>{digest.slice(0, SHORT_DIGEST_LENGTH)}</WrappingBadge>}
      {currentVersion && !tagNamesVersion(tag, currentVersion) && <WrappingBadge>Current: {currentVersion}</WrappingBadge>}
      {!tagIsFullVersion && (guessedFromTag || declaresNoVersion) && (
        <Popover>
          <PopoverTrigger
            openOnHover
            nativeButton={false}
            render={<WrappingBadge aria-label="Why the version is unknown" className="cursor-help" />}
          >
            Version unknown
            <CircleHelp />
          </PopoverTrigger>
          <PopoverContent className="max-w-xs text-xs">
            This image doesn't say which version it is.
            {guessedFromTag && (
              <>
                {' '}The check guessed from the tag name, so it may show an update you already have. Nothing is broken.
                Pinning a full version tag, like 2.11.7, makes this exact.
              </>
            )}
          </PopoverContent>
        </Popover>
      )}
      {!summary?.notFromRegistry && <WrappingBadge className={TONE_CLASS[state.tone]}>{state.label}</WrappingBadge>}
    </div>
  );
}

function nextStep(summary: ImageUpdateSummary | null, digest: string | null): string | null {
  if (summary?.notFromRegistry) return 'This image did not come from a registry, so it is not checked, and "Update images" leaves it alone.';
  if (summary?.error) return 'Press "Re-check" to try again. "Update images" pulls the image again either way.';
  if (summary === null || summary.updateAvailable === null) {
    if (digest !== null) return 'The check can\'t compare versions for a digest pin.';
    return `${summary === null ? 'The check hasn\'t compared versions yet.' : 'The check couldn\'t compare versions for this tag.'} "Update images" pulls the newest build either way.`;
  }
  if (summary.updateAvailable) {
    const toUpdate = summary.latestMatchingTag ? `To update to ${summary.latestMatchingTag}` : 'To update';
    return digest !== null
      ? `${toUpdate}, change the image in your compose file and deploy.`
      : `${toUpdate}, press "Update images" on the stack page.`;
  }
  const newerVersion = newerVersionOutsideTag(summary);
  if (newerVersion !== null) return `To update to ${newerVersion}, change the image tag in your compose file and deploy.`;
  return newerVersionsUnknown(summary) ? 'Newer versions could not be checked.' : null;
}

export default function ImageUpdateDialog({
  open,
  onClose,
  stackName,
  host,
  container,
  summary,
}: ImageUpdateDialogProps) {
  const image = splitImage(container.image);
  const currentTag = summary?.currentTag ?? image.tag;
  const constraint = currentTag !== null ? constraintFromTag(currentTag) : null;
  const [view, setView] = useState<ReleaseView | null>(null);
  const newerVersion = newerVersionOutsideTag(summary);

  const { data: changelog, isLoading, isError } = useQuery({
    queryKey: [...IMAGE_CHANGELOG_QUERY_KEY, host, stackName, container.image],
    queryFn: () => getImageChangelog({ data: { stack: stackName, host, image: container.image } }),
    enabled: open,
    refetchOnWindowFocus: false,
  });

  // Per-image re-check: runs the same check-and-persist path as the scheduled
  // refresher, then invalidates the panel query so this summary prop (and every
  // other client's panel) carries the fresh verdict.
  const queryClient = useQueryClient();
  const recheckMutation = useMutation({
    mutationFn: () =>
      checkImageUpdates({ data: { stack: stackName, host, image: container.image } }),
    onSuccess: (result) => {
      void queryClient.invalidateQueries({ queryKey: [...IMAGE_UPDATE_INFO_QUERY_KEY, host, stackName] });
      if (result.failed > 0) {
        toast.warning(`Registry check failed for ${container.image}. The panel keeps the last known state.`);
      }
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : String(err));
    },
  });

  const releases = changelog?.releases ?? [];
  // The Docker variant selects an image build, so it cannot match upstream
  // release tags; dropped from BOTH sides (some repos publish v2.11.7-alpine
  // release tags, others v2.11.7).
  const releaseConstraint = constraint !== null ? { ...constraint, variant: null } : null;
  const matchingReleases = releaseConstraint === null ? releases : releases.filter((release) => {
    const parsed = normalizeVersion(release.tagName);
    return parsed !== null && matchesConstraint({ ...parsed, variant: null }, releaseConstraint);
  });
  const canFilter = matchingReleases.length > 0 && matchingReleases.length < releases.length;
  const effectiveView: ReleaseView = view ?? (newerVersion === null ? 'matching' : 'all');
  const visibleReleases = canFilter && effectiveView === 'matching' ? matchingReleases : releases;
  const newer = newerVersion !== null ? normalizeVersion(newerVersion) : null;
  const newerReleaseIndex = newer === null ? -1 : visibleReleases.findIndex((release) => {
    const parsed = normalizeVersion(release.tagName);
    return parsed !== null && compareVersions(parsed, newer) === 0;
  });
  // With no release for the running tag, the first one in the list belongs to another version, so it stays closed.
  const openReleaseIndex = matchingReleases.length === 0 ? newerReleaseIndex : Math.max(newerReleaseIndex, 0);

  const footerText = nextStep(summary, image.digest);

  return (
    // busy stays false: closing mid-check loses nothing, and busy would lock Close for the whole registry round trip.
    <Dialog open={open} busy={false} onOpenChange={(isOpen) => { if (!isOpen) onClose(); }}>
      <DialogContent className="max-w-5xl">
        <DialogTitle className="pt-5 pb-2 text-base">{image.name}</DialogTitle>
        <div className="px-6 pb-4">
          <ImageBadges summary={summary} tag={currentTag} digest={image.digest} />
        </div>
        <DialogBody>
          {canFilter && (
            <ToggleGroup
              aria-label="Releases to show"
              className="mb-3"
              value={[effectiveView]}
              onValueChange={([next]) => { if (next === 'matching' || next === 'all') setView(next); }}
            >
              <ToggleGroupItem value="matching" className="normal-case px-3">My tag</ToggleGroupItem>
              <ToggleGroupItem value="all" className="normal-case px-3">All releases</ToggleGroupItem>
            </ToggleGroup>
          )}

          {isLoading ? (
            <div className="flex justify-center py-8">
              <Spinner />
            </div>
          ) : changelog?.error ? (
            <div className="py-4">
              <p className="text-sm">{changelog.error}</p>
              {changelog.sourceRepo && (
                <p className="text-sm text-muted-foreground mt-1">
                  Source repository: {changelog.sourceRepo}
                </p>
              )}
            </div>
          ) : isError ? (
            <p className="text-sm text-warning py-4">Failed to load release notes.</p>
          ) : visibleReleases.length === 0 ? (
            <p className="text-sm text-muted-foreground py-4">
              {changelog?.emptyStateMessage ?? 'No releases published'}
            </p>
          ) : (
            <ul className="flex flex-col gap-2">
              {visibleReleases.map((release, index) => (
                <li key={release.tagName} className="border border-border rounded overflow-hidden">
                  <Collapsible defaultOpen={index === openReleaseIndex}>
                    <CollapsibleTrigger className="group flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-accent">
                      <ChevronRight
                        size={14}
                        className="transition-transform duration-200 shrink-0 group-data-open:rotate-90"
                      />
                      <span className="text-sm">{release.tagName}</span>
                      {release.prerelease && (
                        <span className="text-[10px] rounded bg-level1 px-1 py-0.5 text-muted-foreground">
                          Pre-release
                        </span>
                      )}
                      {release.publishedAt && (
                        <span className="ml-auto text-xs text-muted-foreground">
                          {new Date(release.publishedAt).toLocaleDateString()}
                        </span>
                      )}
                    </CollapsibleTrigger>
                    <CollapsibleContent>
                      <div className="px-3 pb-3 pt-2 border-t border-border">
                        {release.name && release.name !== release.tagName && (
                          <p className="text-sm font-medium mb-1">{release.name}</p>
                        )}
                        {release.body && <Markdown source={release.body} />}
                        {release.url && isSafeHttpUrl(release.url) && (
                          <a
                            href={release.url}
                            target="_blank"
                            rel="noreferrer"
                            className="text-xs text-info underline underline-offset-2 mt-1 inline-block"
                          >
                            Release notes
                          </a>
                        )}
                      </div>
                    </CollapsibleContent>
                  </Collapsible>
                </li>
              ))}
            </ul>
          )}
        </DialogBody>
        <DialogFooter className="px-6 py-4">
          <div className="flex flex-col gap-1 max-sm:basis-full sm:flex-1">
            {footerText !== null && <p className="text-sm">{footerText}</p>}
            {!summary?.notFromRegistry && (
              <p className="text-xs text-muted-foreground">
                {summary?.checkedAt ? `Last checked ${relativeCheckedAt(summary.checkedAt)}` : 'Not checked yet'}
              </p>
            )}
          </div>
          {!summary?.notFromRegistry && (
            <Button
              requires="write"
              variant="neutral"
              className="max-sm:grow"
              disabled={recheckMutation.isPending}
              onClick={() => recheckMutation.mutate()}
            >
              {recheckMutation.isPending ? <Spinner className="size-3" /> : null}
              Re-check
            </Button>
          )}
          <Button variant="neutral" onClick={onClose}>
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}