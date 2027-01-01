#!/usr/bin/env bun
// Sets the "Release plan" status on open PRs. Each milestone is one release. The open one that was
// created first is the current release. Only its PRs may merge, and the release PR waits for all of them.
// Dependabot's PRs are not part of the plan. They may merge at any time.
//
// Usage: bun scripts/release-plan.ts             (needs GH_TOKEN and GITHUB_REPOSITORY. With CHANGED_PR it
//                                                 looks at that PR and the release PR only)
//        bun scripts/release-plan.ts --dry-run   (prints the statuses, writes nothing)

import { fetchWithRetry } from './fetch-retry';

export interface Milestone {
  number: number;
  title: string;
  state: 'open' | 'closed';
}

export interface PullRequest {
  number: number;
  user: { login: string } | null;
  head: { ref: string; sha: string; repo: { full_name: string } | null };
  base: { repo: { full_name: string } };
  milestone: Milestone | null;
}

export interface Status {
  state: 'success' | 'pending' | 'failure';
  description: string;
}

export const CONTEXT = 'Release plan';
const GITHUB_MAX_DESCRIPTION = 140;

export function currentMilestone(open: Milestone[]): Milestone | null {
  return [...open].sort((a, b) => a.number - b.number).at(0) ?? null;
}

function isReleasePr(pr: PullRequest): boolean {
  const fromFork = pr.head.repo?.full_name !== pr.base.repo.full_name;
  return !fromFork && pr.head.ref.startsWith('release-please--');
}

function isFromDependabot(pr: PullRequest): boolean {
  return pr.user?.login === 'dependabot[bot]';
}

export function statusOf(pr: PullRequest, prs: PullRequest[], current: Milestone | null): Status {
  if (isFromDependabot(pr)) return { state: 'success', description: 'Dependency updates need no milestone.' };
  if (isReleasePr(pr)) {
    const planned = prs.filter((p) => !isReleasePr(p) && !isFromDependabot(p));
    const missing = planned.filter((p) => current && p.milestone?.number === current.number);
    if (missing.length > 0) {
      const list = missing.map((p) => `#${p.number}`).join(', ');
      return { state: 'pending', description: `Merge these first, or move them to the next milestone: ${list}` };
    }
    return { state: 'success', description: 'No PR is missing. Do the release checks, then merge.' };
  }
  if (!current) return { state: 'failure', description: 'Create a milestone for the next release and put this PR in it.' };
  if (pr.milestone?.state !== 'open') {
    return { state: 'failure', description: `Put this PR in an open milestone. The current one is "${current.title}".` };
  }
  if (pr.milestone.number !== current.number) {
    return { state: 'pending', description: `Merge this PR after the release "${current.title}". If that is out, close its milestone.` };
  }
  return { state: 'success', description: `Part of the current release, "${current.title}".` };
}

export type Request = (method: string, path: string, body?: object) => Promise<unknown>;

async function listOpen<T>(request: Request, path: string): Promise<T[]> {
  const out: T[] = [];
  for (let page = 1; ; page++) {
    const batch = (await request('GET', `${path}?state=open&per_page=100&page=${page}`)) as T[];
    out.push(...batch);
    if (batch.length < 100) return out;
  }
}

export async function setStatuses(request: Request, dryRun: boolean, changedPr?: number): Promise<string[]> {
  const current = currentMilestone(await listOpen<Milestone>(request, '/milestones'));
  const prs = await listOpen<PullRequest>(request, '/pulls');
  const lines: string[] = [];
  for (const pr of prs) {
    if (changedPr && pr.number !== changedPr && !isReleasePr(pr)) continue;
    const { state, description: text } = statusOf(pr, prs, current);
    const tooLong = text.length > GITHUB_MAX_DESCRIPTION;
    const description = tooLong ? `${text.slice(0, GITHUB_MAX_DESCRIPTION - 3)}...` : text;
    lines.push(`#${pr.number} ${state}: ${description}`);
    if (dryRun) continue;
    // GitHub takes at most 1000 statuses per commit, so an unchanged one is not written again.
    const { statuses } = (await request('GET', `/commits/${pr.head.sha}/status?per_page=100`)) as {
      statuses: Array<Status & { context: string }>;
    };
    if (statuses.some((s) => s.context === CONTEXT && s.state === state && s.description === description)) continue;
    await request('POST', `/statuses/${pr.head.sha}`, { state, description, context: CONTEXT });
  }
  return lines;
}

function githubRequest(token: string, repo: string): Request {
  return async (method, path, body) => {
    const res = await fetchWithRetry(fetch, `https://api.github.com/repos/${repo}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' },
      body: body && JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`${method} ${path} failed: HTTP ${res.status}`);
    const json: unknown = await res.json();
    return json;
  };
}

if (import.meta.main) {
  const { GH_TOKEN: token, GITHUB_REPOSITORY: repo, CHANGED_PR: changedPr } = process.env;
  if (!token || !repo) throw new Error('GH_TOKEN and GITHUB_REPOSITORY are required');
  const lines = await setStatuses(githubRequest(token, repo), process.argv[2] === '--dry-run', Number(changedPr));
  console.info(lines.join('\n'));
}
