---
name: brief
description: Write a self-contained brief for a background agent in a repo using Foreman, and mark the backlog item ready. Use when a feature is defined and needs a brief, or the user says write a brief, define it, or get it ready.
---

# Write a brief

A background agent starts with nothing but its brief, `CLAUDE.md` and its agent definition. The brief must stand alone. Write it to `tmp/ops/briefs/<task>.md` in the main checkout (`<task>` is the short name the agent, its worktree and its session will carry).

## Contents, in this order

1. **Header:** backlog id, the lane (when `lanes` are set; its owned paths bound the work), the agent definition and model (`<slug>-engineer` Opus for hard logic, architecture, design docs, complex merges; `<slug>-implementer` Sonnet for well-specified work; `<slug>-checker` Haiku for check-and-merge or waiting jobs), and why that tier: an Opus brief names its case (hard logic, architecture, a complex merge, a design document, data fidelity) in its first lines; review-fix rounds, docs and UI from a clear brief go to the implementer. With `designer` on, `<slug>-designer` (Opus) takes design questions and mockups. With `tracker` set, the item's tracker key (create the item first; never reuse a key seen elsewhere).
2. **The owner's words:** quoted, with the date. Then the owner's answers to the questions asked while defining it.
3. **Read first:** the files and docs, in order.
4. **State inherited:** what exists, what earlier PRs did, branches or worktrees to continue from, anything half done.
5. **Build:** what to make, as concrete as the decisions allow. OPEN questions the agent may meet, each with a proposed default it should use and report.
6. **Tests:** what proves it works; each new test must fail without the change.
7. **Git:** branch names, one PR per milestone, the full check (`<toolsDir>/fullcheck.sh`) before each merge, merge only on a clean green (`/foreman:merge` has the exact test) and when `git fetch origin` immediately before `git merge-base --is-ancestor origin/<mainBranch> <green sha>` shows it holds (with `mergeBy` set to `lead`: report the PR ready then, never merge), merge order if another PR is close.
8. **Not in scope:** what it must not touch.
9. **Report:** to the lead by name (`lead` in `.claude/foreman.json`) by SendMessage only (one message at the merge for a one-stage brief, then stop; otherwise a line per merge; with `mergeBy` set to `lead`, at PR ready instead of at the merge), a hand-back line before stopping on a usage limit, a short final report (PRs, evidence, previews for the owner saved in its worktree's `tmp/previews/`, each path named, open questions).

Machine rules (queues, no GUI windows, kill only own pids, background long commands, never wait for a scheduled run) are in the agent definitions; do not repeat them unless the task bends one. With `reviewBot` set, group ready items of one area and one tier into one brief and one PR: the review queue grows with the number of PRs, not their size.

## Then

Set the backlog item's `brief` to the path and its status to `ready` (or `defined` if it still waits on the owner). Checkpoint.
