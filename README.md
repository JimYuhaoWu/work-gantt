# Work Gantt

A Claude Code mod: a pane beside the chat with a Gantt chart of your projects and milestones. It is fed by what you actually did in your Claude Code sessions.

- **Timeline.** Each project gets a bar for its plan, with diamonds for milestones (red when overdue). A grey baseline line shows slip as `+Nd`, and a red line marks today.
- **Real activity.** Under each bar, small ticks show the days you worked on that project in Claude Code, and how much. Sessions are matched to projects by folder or by keywords in the session title, and you can pin any session to a project by hand.
- **Sessions tab.** Lists recent sessions per project with their last request and pull-request links, plus the `claude --resume <id>` line to reopen each one. Optionally, Claude summarizes a session on demand.
- **Weekly digest.** On demand, Claude writes a Did / Blockers / Next note per project from its recent sessions and checks it against the milestones.
- **Inbox.** Lists sessions that match no project, grouped by folder. From there you can track a folder as a new project, add it to an existing one, or hide it.
- **Staleness.** An active project with no session in 7 days gets a gold ring.
- **Threads.** A project can have threads (sub-projects), and threads can have their own threads. Each thread has its own dates, milestones and sessions. Its parent's bracketed bar covers them all and rolls up their sessions and milestones. Use ▸/▾ to fold or unfold a project's threads.
- **Highlight.** Star the projects you care about most. A highlighted project is listed first, its threads are unfolded, and its row is drawn taller, with milestone names, a bigger activity band and a two-line summary. It also gets a card under the chart with its next milestones, every thread's progress, its latest sessions and its digest. **Show: highlighted ★ only** hides everything else.
- **Time tab.** Hours of session time per week for the last 4 to 26 weeks, stacked by project, with a table of this week, last week and the whole window for every project and thread. A session counts while it writes something at least every 15 minutes, so a long job Claude runs alone counts too; it is session time, not time at the desk. Sessions running side by side in two projects split the time, so the totals are wall-clock hours.
- **Dependencies.** A milestone can wait on other milestones, in any project (**after** in its row). Arrows join them on the chart. The pane works out the earliest day each one can happen: a prerequisite not yet done counts as no earlier than today, so a late one pushes everything after it. A milestone that can no longer keep its date gets a dashed amber diamond at its earliest day, shows in the header as at risk, and offers **Move to** that day. Moving a milestone later with **+1w** moves what waits on it, only as far as needed; nothing is moved earlier.
- **Waiting on.** Mark a project as waiting on someone ("sequencing facility", "reviewer 2"). The chart hatches it from the day the wait began to today and names who under the project. After 7 days without a chase it turns amber; **Chased today** resets the count and **Got it** ends the wait. A waiting project is not flagged as idle.
- **Weekly report.** The **Report** tab, or `/gantt report` in any chat, writes a one-page Markdown report of the last 7 days: time per project, milestones done, late and next, who you are waiting on, sessions, threads and each project's latest digest. It is saved under `~/.claude/work-gantt/reports/`, and because `/gantt report` prints it into the chat, you can ask Claude to turn it into an email or slides. **Refresh AI digests, then write** first rewrites the digest of every project with a session this week.
- **Size controls.** **A−/A+** change the text size (100–300%). **Timeline** widens the chart up to 4×, and the wider timeline scrolls sideways while the project names stay put.

## Install

At the prompt of a Claude Code terminal session:

```
/plugin install work-gantt --marketplace JimYuhaoWu/work-gantt
```

Answer `y` to add the marketplace, then pick a scope (user scope loads it in every session).

From a shell:

```
claude plugin install work-gantt --marketplace JimYuhaoWu/work-gantt
```

In the Claude desktop app, where `/plugin` does not run:
1. Click **+** next to the prompt box, then **Plugins**.
2. Choose **Add marketplace** and enter `JimYuhaoWu/work-gantt`.
3. Choose **Add plugin**.

## Use

Type `/gantt` to open the pane. The pane opens by itself when a session starts on a screen that is wide enough.

On the first run the plan is empty. Open the **Inbox** tab and choose **Track as project** on the folders you work in, or type `Name | /path/to/folder` under **New project** in the Plan tab. Select a project chip to:
- set its dates
- add milestones (`name @ YYYY-MM-DD`)
- set a baseline
- change its status
- highlight it (☆ Highlight)
- add a thread, or make it a thread of another project (**Thread of**)
- ask for the weekly digest
- mark it as waiting on someone (**Waiting on**; add `since 2026-11-20` to backdate)

## The plan file

Everything you plan lives in `~/.claude/work-gantt/plan.json`. It is plain JSON, and the pane reloads it within 15 seconds of any change. That means any Claude Code session can update a milestone for you, for example: "mark the v2 release milestone done in my work-gantt plan".

```json
{
  "version": 1,
  "utcOffsetHours": 0,
  "assign": { "<session id>": "thesis" },
  "projects": [
    {
      "id": "thesis",
      "name": "Thesis",
      "status": "active",
      "start": "2026-09-01",
      "end": "2027-03-31",
      "folders": ["/Users/me/thesis"],
      "keywords": ["thesis", "chapter"],
      "highlight": true,
      "waiting": { "on": "supervisor's comments", "since": "2026-11-25" },
      "milestones": [{ "id": "m1", "name": "Chapter 2 draft", "date": "2026-12-15" }]
    },
    {
      "id": "thesis-ch3",
      "name": "Chapter 3 experiments",
      "status": "active",
      "parent": "thesis",
      "folders": ["/Users/me/thesis/ch3"],
      "milestones": []
    }
  ]
}
```

| Field | Meaning |
| --- | --- |
| `status` | `active`, `paused`, `blocked` or `done` |
| `parent` | the id of the project this one is a thread of. Leave it out for a top-level project. A parent that does not exist, or that would form a loop, is ignored. |
| `highlight` | `true` to highlight the project |
| `waiting` | `{ "on", "since", "chased"?, "every"? }`: who it waits on, since when, when you last chased, and how many days until it is due a chase (default 7) |
| milestone `after` | the milestones it waits on: `"project-id/milestone-id"`, or a bare milestone id in the same project |
| milestone `gap` | days after the last prerequisite before it can happen (for example 60 for "manuscript two months after approval") |
| milestone `doneOn` | the day it was ticked done. The pane sets it, and also when it sees a milestone newly ticked in the file by another session. The report's "done this week" uses it. |
| `exclude` | sub-folders that belong to another project |
| `keywords` | match sessions by words in their title or first prompt, for sessions started from a shared folder. When a thread and its parent both match, the thread wins, as does the deepest matching folder. |
| `assign` | pins a session id to a project |
| `utcOffsetHours` | the time zone that days are counted in |

## Privacy

The mod reads your session transcripts under `~/.claude/projects` on your own machine. It only sends anything to a model when you press **Summarize**, **Weekly digest** or **Refresh AI digests, then write**, and then it sends the tail of the transcripts involved. Session time and the weekly report are worked out on your machine. Nothing else leaves your computer.

## License

MIT
