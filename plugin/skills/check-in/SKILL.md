---
name: check-in
description: The lead's periodic check-in for a repo using Foreman - revive agents stopped by a usage limit or an error, nudge stalled ones, fill free slots from the backlog, merge housekeeping. Use when a message says "check-in (heartbeat)" or the user asks for a check-in.
---

# Check-in

The heartbeat session sends "check-in (heartbeat)" at :17 and :47. Keep it short. The heartbeat only sends it when `needs_lead.py` printed `NOTIFY <reasons>`; the reasons are in the message. Act on each, and end with one line to the owner: what they must know (a delivered increment, a decision, a problem), or "Nothing for you."

1. Run `python3 <toolsDir>/lead_status.py` (toolsDir from `.claude/foreman.json`). Its `SLOTS` line gives agents used of the limit, FREE, ready and to-brief counts and the next item; `PRS` the open-PR gate when one is set; with lanes it shows each lane against its cap, `OVER`, and `LOW` when too few briefs are ready. Do not run `needs_lead.py` yourself: it keeps the heartbeat's episode state, and a second run swallows the next wake.
2. **Dead or stopped agents** (`<name> done|stopped|no session ... with no report filed since it started`): revive with `/foreman:revive`. A usage limit ends a session; after the reset a resume continues it. Judge by the job state and the transcript tail, never by a spinner.
3. **Stalled agents** (the panel's amber card, quiet for `stallMinutes`): message by name: run long commands in the background, report where you are.
4. **Reports** that arrived: file them in `tmp/ops/reports/<task>.md`; for merges run `/foreman:merge` clean-up.
5. **Briefs low**: a `LOW` lane or a `briefs low` alert (`all` without lanes, whose minimum is the agent limit) means brief the next milestone now (`/foreman:brief`) for defined items of that lane, before anything but a merge. `pipeline empty` means nothing defined is left: tell the owner, with what you propose to define next.
6. **Free slots** (`slot free: ... next ready: <id>`): start that item now (`/foreman:start-agent`). The owner's `priority` beats `rank`; dependencies must be done; prefer work related to what is running. If the owner said priority one for something, do only that. `slot free: ... nothing ready, <m> defined to brief`: brief one and start it. While the open-PR gate is closed (`PRS ... gate closed`) start nothing new, only fix rounds.
7. **Job lines** (`tmp/logs/lead-jobs.log: DONE|FAILED <job> <summary path>`, or another `wakeOn` log): read the summary it names and act on it; a `FAILED` one is a problem to fix or report.
8. **Locks**: a lock held far past its limit with a dead owner clears itself at the next waiter; never kill a queued job yourself.
9. **Disk**: worktrees of merged branches go (`/foreman:merge`, the clean-up part). A branch is deleted only by its tip test there: a branch that moved on since the merge is kept.
10. Checkpoint if anything changed (`/foreman:checkpoint`).
