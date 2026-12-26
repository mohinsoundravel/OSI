# Findings format

Each specialist writes one JSON file: `runs/<run>/findings/<agent>.json`.

```json
{
  "agent": "sc1",
  "head": "<commit the review is frozen at>",
  "findings": [
    {
      "id": "short-kebab-id",
      "title": "One line, plain words",
      "severity": "critical | high | medium | low",
      "file": "poller/agents/llm.mjs",
      "line": 115,
      "quote": "an exact substring of that line",
      "evidence": "the command you ran or the file:line you read, and what it showed",
      "impact": "what goes wrong, for whom",
      "fix": "the smallest change that removes it",
      "cost": "S | M | L",
      "ledger": "existing ledger id if this is a known issue, else null"
    }
  ],
  "top3": ["finding-id", "finding-id", "finding-id"]
}
```

Rules
- At most 5 findings. Fewer, stronger findings beat many weak ones.
- Never re-file an open ledger item. File a `low` finding only if the evidence pack shows room under the cap; the script drops the rest.
- To fix an open item tonight, add `"claim": "<ledger id>"` at the top level.
- `file`, `line` and `quote` are checked by script: the quote must appear on that line or within 3 lines of it, or the finding is dropped.
- Findings with no file (repo settings, GitHub configuration) set `file` to `null` and must give a command in `evidence`.
- Never put a secret value in a finding. Name where it is; show at most the first 4 characters.
