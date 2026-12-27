# Standing goals

What the team works toward between tickets. `node team/pipeline.mjs goals <run>` prints each one as met, not met or no data. The focus is the missed goal furthest from its target; ties go to the one listed first.

| Goal | Met when |
|---|---|
| warnings | Every recorded event in the scorecard is warned at least 12 h ahead, with no more noise-window alerts than the committed baseline |
| sources | No source has failed two checks in a row |
| site | The latest live-site check is green and less than 13 h old |
| backlog | Open items (projects included) are fewer than a week or more earlier |
| cost | Last night's tokens are below the median of the nights before (up to 7) |

The night spends at least one pick, or its project step, on the focus. Change a target here and in `goals()` together.
