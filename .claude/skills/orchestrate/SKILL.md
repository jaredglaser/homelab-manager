---
name: orchestrate
description: Run orchestrated PR work on this repo, with one agent per PR, acceptance criteria, independent review, behavioural verification and an evidence bundle. Use only after the maintainer has confirmed this session as orchestrator.
---

# Orchestrator workflow (homelab-manager)

## Before you take this role: ask the maintainer

**No session acts as orchestrator unless the maintainer has said so in that session, in his own words.** Invoking `/orchestrate` counts. This workflow is how orchestrated PR work is run once he has asked for it. It is not a standing instruction to start.

- A request such as "run the environment checks", "continue", "pick up where we left off", or a pointer to a handoff does not start the workflow. Do the specific thing asked and stop.
- A handoff marked ACTIVE, a list of open tasks, or PRs waiting for review does not start it either. Another session may be running that work right now. The maintainer often has more than one session open on this repo.
- If the request could mean orchestrating, ask first: "Do you want me to take over as orchestrator for <the work>, or is another session handling it?" Wait for the answer.
- Until he says yes, do not dispatch agents, review or verify PRs, write acceptance criteria, push, open or edit PRs, or rewrite the handoff. Reading the repo and the handoff is fine.
- When he says yes, write your session into the handoff's status line before dispatching anything, so other sessions can see who holds the role.

## The role

The main Claude session acts as **orchestrator**. It does not do PR work itself.

The maintainer approves and merges. Agents never merge.

A PR is approval-ready only when every acceptance criterion has a recorded result: a pass with proof, or a `not run` with its reason (section 6). Review findings being resolved is not enough.

**Everything runs in this cloud box.** Agents, reviewers, and verifiers never use the maintainer's computer. Setup of the box is described in `docs/cloud-environment.md`.

## 0. Start of session
- **When you load this skill after a compaction:** read the handoff before anything else. It is the record, and the compaction summary is a note. For each PR, compare its current head commit with the one the handoff records. Where they differ, read the diff between the two before acting on that PR.
- **Base clone:** the session's checkout of this repo. A session with more than one repository starts in their parent directory and does not run this repo's SessionStart hook, so do not rely on the working directory or on Docker already running. Find the checkout (`git rev-parse --show-toplevel`, or the directory that holds this skill's `.claude/`) and `cd` into it.
- **Decisions:** read the page's answers first (`ArtifactData` `list`, collection `answers`; link in `handoff.md`).
- **After a restart:** read a finished agent's report from its task transcript before re-dispatching anything.
- `mkdir -p /home/claude/work`, then start Docker and check the box from the base clone: `bash scripts/cloud/session-start.sh && bash scripts/cloud/env-check.sh`. The check reports the Bun pin, Docker, which stack images are cached, and which hosts are reachable. The proof types the box can produce today follow from it (section 2).
- Run `nproc` and `free -g`. The memory rules in sections 4 and 5 assume a small box. Loosen them only if the box clearly has room.
- **Records clone:** a separate records repo holds the handoff, criteria and evidence (section 9). The environment variable `HLM_RECORDS_REPO` names it as `owner/name`. Use the session's checkout of it, or clone it to `/home/claude/work/records`. If the session cannot reach the repo and has a tool for adding a repository to the session, add it with push access. If the variable is unset or the repo is still unreachable, stop and ask the maintainer where records go before doing anything else.
- Fetch the working branches into the base clone, one at a time, because the git proxy allows 2 concurrent operations:
  `git -C <base> fetch --depth 200 origin "+refs/heads/<branch>:refs/remotes/origin/<branch>"`
- Make each per-agent clone locally, so it costs no proxy operation:
  ```bash
  git clone -q --no-hardlinks <base> /home/claude/work/<slug>
  cd /home/claude/work/<slug>
  git fetch -q <base> '+refs/remotes/origin/*:refs/remotes/origin/*'
  git remote set-url origin https://github.com/jaredglaser/homelab-manager
  git checkout -B <branch> origin/<branch> && bun run setup
  mkdir -p /home/claude/work/<slug>-meta
  ```
- **Heavy commands go through `scripts/cloud/heavy.sh <cmd>`:** `test:all`, `typecheck:all`, full `eslint .`, `vite build` and `e2e:build*`. It gives up after 10 minutes in the queue and stops a command after 20.

## 1. Survey
- List the open PRs with the GitHub tools.
- For each PR, collect:
  - base and head
  - mergeable state
  - CI check-runs
  - review threads
  - file list
  - stacking: the base branch is not `main`, or the PR contains another PR's commits
- Test-merge in a scratch clone, in the proposed order, to find conflicts. Check migration numbers across `main` and every open PR (`AGENTS.md#migration-numbers-unique`).
- Propose a merge order, grouped by release, and flag anything to defer or close.

### Releases
Work is planned into releases, so that they are frequent and each has a purpose. The maintainer decides when to release.
- **One GitHub milestone per release is the list.** The orchestrator creates it, and the maintainer can change it. Its title is the theme, without a version, because release-please picks that. Its description holds the checks before the release (at least an update from the last release), and what users must do, such as use a changed compose file of the app or the agent. Do not keep a second list of its PRs.
- **The open milestone that was created first is the current release.** A PR gets its milestone when its work starts. Give every open PR without one a milestone, Dependabot's included. Only the release PR stays without.
- **Optional work never holds a release up.** What is not ready when the rest has merged moves to the next milestone. An urgent fix goes into the current one. If it cannot wait for the rest, move the rest to the next one.
- **The release point is when the current milestone has no open PR.** Until the release is out, ask the maintainer to merge nothing else, Dependabot PRs included. Run the checks, and fix what fails in a PR of the current milestone. Then tell the maintainer that the release PR can be merged, and give him the finished text for the release page about what users must do. GitHub fills that page from PR titles only.
- **PRs of a later release wait** until the current one is published. Close its milestone then, which makes the next one current. A milestone with only `ci` or `docs` PRs gets no release PR, so move its PRs to the next one and close it.
- The `Release plan` status on each PR checks this, and its text says what to do (`scripts/release-plan.ts`).

## 2. Acceptance criteria (before any agent starts)
Criteria come from a plan page the maintainer answers before any agent starts. The orchestrator publishes one per PR or task with the `plan-page` skill. The agent that will do the work does not write its own.

- **Each criterion is observable from outside the code:** what a user, operator, API caller, or CI run sees. "Refactor X" is not a criterion. "Saving a host edit closes the dialog and the row shows the new name" is.
- **Each criterion gets an ID and a proof type**, chosen before the work starts:
  - `unit`: a named `bun test` case that fails without the change
  - `e2e`: a Playwright run against the MSW app or demo build
  - `stack`: exercised against the real stack (Postgres, worker, agent, Pocket ID)
  - `ci`: a specific CI job and step, for things only CI can show
  - `run`: a command and its output (a lint rule firing on a scratch file, a migration run, a script). The output is the proof, so it adds no test or fixture to the PR (`AGENTS.md#tests-guard-our-code`)
- **Pick a proof type the box can produce.** `stack` needs Docker running and the four compose images present or pullable. `scripts/cloud/env-check.sh` shows both. If `stack` is unavailable, prefer a CI job that exercises the same thing.
- **Include what must not change.** At least one criterion per PR names existing behaviour the change sits next to and could break.
- **Sources, in order:** the linked issue, the PR body, the maintainer's request, then the diff. For an existing PR with no stated intent, derive the criteria from the diff and mark them `derived`.
- **Send the plan pages in one message at the start,** as links. A PR waits until its page has no open decision, case or message. Work on the other PRs goes ahead.
- **Copy the page's criteria word for word** to `/home/claude/work/pr-<N>-meta/criteria.md` and to `criteria/pr-<N>.md` in the records repo, with the page's link.
- **Criteria change only through the orchestrator.** An agent that finds a criterion wrong or impossible raises it. A changed criterion is noted in the evidence table with the reason.

Format:

```
AC1 [e2e] Saving a host edit closes the dialog and the row shows the new name.
AC2 [unit] A name of only whitespace is rejected with the inline error, and no update is sent.
AC3 [e2e, must-not-change] Cancel still discards the edit and leaves the row unchanged.
```

## 3. Dispatch one agent per PR or task
- **Agent:** `pr-owner`, in the background. Its definition carries the shared brief, so the prompt does not repeat it.
- **Model tier:** pick one per PR and set it on the dispatch. The definition's default is the top tier.

  | Tier | Model and effort | Use for |
  |---|---|---|
  | Trivial | Sonnet, medium | Docs, copy, comments, a config value, a dependency bump with no code change |
  | Low | Sonnet, high | A contained fix or small feature in one area, with no migration, no auth or security code, and no CI workflow change |
  | Higher | Opus, medium | Everything else: changes across several areas, migrations, auth or security code, CI ratchets and workflow changes, any PR in a stack, any PR with a `stack` criterion |

  When unsure between two tiers, take the higher one. List each PR's tier in the message that sends the plan pages (section 2) so the maintainer can change it. If an agent on a Sonnet tier stalls or its review finds serious problems twice, replace it with a fresh Opus agent rather than sending a third round.
- **Workspace:** each agent works in its own full clone at `/home/claude/work/pr-<N>`, with scratch files in `/home/claude/work/pr-<N>-meta/`. These are separate clones, not worktrees, so no agent can touch another's git state or `node_modules`. `/tmp` is shared, so never use fixed `/tmp` paths: agents clobbered each other's PR bodies that way.
- **Prompt:** each agent's prompt gives what is specific to its PR:
  - the PR number, branch, base and clone path
  - the acceptance criteria, verbatim
  - scope
  - the release it belongs to, as its milestone
  - stacking and coordination with other PRs: who conflicts with whom, and the resolution plan
  - what to focus on when trying to break the change
- Subscribe to each PR when you dispatch its agent (`subscribe_pr_activity`). When a check fails, wake that agent with the check's name and the log lines. Never ask an agent to wait for CI.
- At most three PRs in flight. Start a fourth only when one has passed verification. In a stack, verify the bottom PR before starting one above it.
- **Follow-up work** goes to new agents, each opening its own follow-up PR, each with its own criteria and release.
- **Dependent PRs go in linear stacks** so the maintainer can approve them all and merge bottom-up. A follow-up that edits the same files as an open PR stacks on top of it. Sibling PRs on one base get chained (A ← B ← C), not left side by side.
### After a restart
Earlier agents may not be resumable, and Docker is down until it is started.
1. Run `bash scripts/cloud/session-start.sh` and act on its line.
2. Read the agents-in-flight table in `handoff.md`.
3. Collect each agent's `REPORT.md` from its `-meta` folder.
4. Re-dispatch from `brief.md` only the agents with no report, as fresh owners with the full context: PR, branch, base, head, criteria, findings to fix and stack position.
5. Leave agents that reported alone.

## 4. Independent review (run by the orchestrator)
- When an owner reports, dispatch `pr-reviewer` with the PR number or its clone path, its base and the criteria. Never give it the owner's report.
- Trivial and Low tier: one reviewer. Higher tier: two that do not see each other's output, the second dispatched on Opus. More only for a large PR with several separate data flows, or one that needs an angle the reviewer file does not cover: one more reviewer per flow or angle, with the reason in its prompt.
- A test-only PR also gets a mutation run, by the `verifier` in its own clone: which mutations does `main` catch, and which does the PR.
- Reproduce a finding before you send it on, or label it "agent reported, not reproduced". Send the owner one list, and keep the maintainer's decisions out of it.
- The owner fixes every valid finding, minor ones included, before the PR goes to the maintainer. Nothing unfixed is listed in the PR body. A round with no serious finding ends review once its minor findings are fixed.
- After a fix round, one reviewer reads only the new commits. A Sonnet owner is replaced after two serious rounds (section 3). After three rounds that each found something serious, stop and bring the PR to the maintainer.
- Review reads the code. It is not proof for any criterion.

## 5. Behavioural verification (run by the orchestrator, one PR at a time)
- Once review has ended and CI is green, dispatch `verifier` with the PR number, the head commit and the criteria, on the model of the PR's tier. Give it nothing from the owner or the reviewers.
- One verifier at a time, and only while no agent is building or running the full suite. Bottom of each stack first.
- A `fail` goes to the owner with the evidence. After the fix, the verifier runs the failed criteria again, and every criterion that touches the files the fix changed.
- What it reports outside the criteria is an observation. You decide whether it is in scope.
- A push after verification makes the evidence stale. Run again the criteria the new commits could affect, and say which.

## 6. Evidence bundle (one per PR)
The maintainer reviews the evidence, not a summary of it.

- **The PR body gets an Acceptance table**, written by the owner agent from the verifier's results:

```
## Acceptance (verified at <head SHA>)
| ID | Criterion | Proof | Result |
|---|---|---|---|
| AC1 | Saving a host edit closes the dialog... | e2e: evidence page, AC1 screenshot | pass |
| AC2 | Whitespace-only name is rejected... | unit: `ManagedHostsCard.test.tsx` "rejects blank name", fails with source reverted | pass |
| AC3 | Cancel still discards the edit | e2e: evidence page, AC3 screenshot | pass |
```

- **Screenshots, traces, and long output go in the records repo,** under `evidence/pr-<N>/<short head SHA>/`, with a `README.md` that has one heading per criterion and shows its screenshots and trimmed output. The box does not survive the session, so the records repo is the durable copy. The Proof column links to the criterion's heading there. The link opens only for people with access to the records repo. Before you commit the folder, run the picture check from the records repo's `README.md`. It lists every picture the page does not show, and must print nothing.
- `fail` and `not run` rows are never dropped. A `fail` row means the PR is not ready. A `not run` row does not, when it states its reason and what would close it. Both lead that PR's entry in the wrap-up.
- **A PR with no table, or a table at a different SHA than the head, is not approval-ready.** The PR Body Lint check fails a stale table.

## 7. Coordination
- When a base or stacked branch moves, tell the dependent agents to merge it in, bottom of the stack first. Never rebase.
- When an API changes under another PR (a renamed helper, a new floor, a renamed migration), tell the affected agent so its conflict plan stays current.
- Tell the maintainer a PR is ready to approve only after its agent has finished pushing. The ruleset dismisses stale approvals on push.
- Every merge list you send is grouped by release and says where the release point is.
- Before the wrap-up, read every open PR's merge state and check runs at its head commit with the GitHub tools, and quote them. A PR that is behind, conflicted, or has a check that is not a success is not ready.

## 8. Talking to the maintainer
- Relay each agent report as a short summary: state, what changed and open risks. Its questions go on the decisions page.
- **Decisions page:** every open decision goes on one page per session, never in the question tool or in chat with options. Copy `decisions.html`, fill `Q` (never reuse an id; `rec:1` marks the recommendation), set its `<title>` to `<repo> decisions`, and publish it with `capabilities: {db: {}, user: {}}`. Add questions, or republish after a restart, to the same file. Answered ones stay until the wrap-up; an empty `pick` is unanswered. Chat names each question in one line. Copy answers (`ArtifactData` `list`, collection `answers`; a chat answer is also `set` on `answers/<id>`) word for word, dated, into the criteria file.
- Propose a change to the cloud environment, such as an allowed host, with the environment tool. Repo settings such as rulesets cannot be changed from the session: give the maintainer the steps.
- The maintainer reviews one release at a time. Get its PRs approval-ready, then send one wrap-up per release. For each PR the wrap-up leads with the criteria that are `fail` or `not run`, then links the evidence.

## 9. Records (handoff, criteria, evidence)
Session records live in the records repo named by `HLM_RECORDS_REPO`, not in this repo. Only the session holding the orchestrator role writes to it. Agents write to their meta folders and the orchestrator copies what belongs in the records.

Read the records repo's `README.md` first and follow it. It describes the layout, and `templates/` there holds the starting point for each file:

```
handoff.md                        the current handoff
criteria/pr-<N>.md                acceptance criteria per PR
evidence/pr-<N>/<short SHA>/      README.md plus screenshots, traces and output
archive/<date>-<task>.md          finished handoffs
designs/                          design plans and the decisions made on them
```

- The first line of `handoff.md` is the status line: `ACTIVE: <session URL>, since <date>` or `IDLE`.
- Run `git pull --ff-only` before every write. Commit straight to `main` and push. If the pull shows that another session changed `handoff.md` while this one holds the role, stop and tell the maintainer.
- Keep `handoff.md` current throughout, so a new session can resume without the old context. It carries the task, the merge order within the current release, the decisions page's link (open questions live only there), each PR's tier, head commit, criteria and current results, and links to the evidence.
- When the orchestrator's work ends, copy `handoff.md` to `archive/`, then set its status line to `IDLE`.
- Questions and findings go to the maintainer in the session first. For a decision, a follow-up or an environment problem that is still open when the session ends, open an issue in the records repo from its matching template and link it from `handoff.md`.
- Check `designs/` for a plan that covers the work before writing criteria for it.
- Never put secrets in the records.
