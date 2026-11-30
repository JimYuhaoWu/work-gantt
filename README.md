# Work Gantt

A Claude Code mod: a pane beside the chat with a Gantt chart of your projects and milestones. It is fed by what you actually did in your Claude Code sessions.

- **Timeline.** Each project gets a bar for its plan, with diamonds for milestones (red when overdue). A grey baseline line shows slip as `+Nd`, and a red line marks today.
- **Real activity.** Under each bar, small ticks show the days you worked on that project in Claude Code, and how much. Sessions are matched to projects by folder or by keywords in the session title, and you can pin any session to a project by hand.
- **Sessions tab.** Lists recent sessions per project with their last request and pull-request links, plus the `claude --resume <id>` line to reopen each one. Optionally, Claude summarizes a session on demand.
- **Weekly digest.** On demand, Claude writes a Did / Blockers / Next note per project from its recent sessions and checks it against the milestones.
- **Inbox.** Lists sessions that match no project, grouped by folder. From there you can track a folder as a new project, add it to an existing one, or hide it.
- **Staleness.** An active project with no session in 7 days gets a gold ring.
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
- ask for the weekly digest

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
      "milestones": [{ "id": "m1", "name": "Chapter 2 draft", "date": "2026-12-15" }]
    }
  ]
}
```

| Field | Meaning |
| --- | --- |
| `status` | `active`, `paused`, `blocked` or `done` |
| `exclude` | sub-folders that belong to another project |
| `keywords` | match sessions by words in their title or first prompt, for sessions started from a shared folder |
| `assign` | pins a session id to a project |
| `utcOffsetHours` | the time zone that days are counted in |

## Privacy

The mod reads your session transcripts under `~/.claude/projects` on your own machine. It only sends anything to a model when you press **Summarize** or **Weekly digest**, and then it sends the tail of the transcripts involved. Nothing else leaves your computer.

## License

MIT
