---
name: finops-recommendation-policy
description: Which cost-saving recommendations the agent may propose, the evidence each needs, and what every recommendation must state. Recommendations are proposals a person approves; the agent changes nothing.
version: "1.0"
---

# Recommendation policy

The agent proposes; a person decides; nothing is executed by the agent. Savings come from `estimate_savings`, never from the model.

## Types

| Type | Propose when | Evidence it needs | Never |
|---|---|---|---|
| `stop_idle` | A machine has been idle every day for at least the configured days and still costs at least the minimum per day | `find_idle_resources` (idle since, daily cost), `get_utilization` | Stop a production machine: production is rightsized or scheduled, never stopped |
| `rightsize` | A machine's p95 CPU stayed under the threshold on every day of the window, and a smaller machine type exists | `find_rightsizing`, `get_utilization` | Propose more than one size down at a time |
| `schedule_hours` | A machine is busy on weekdays and idle at weekends | `find_weekend_idle` | Schedule production |

Buying a commitment is advice only: mention it in caveats when on-demand spend on steady machines is large, but never as a recommendation.

## Every recommendation states

- the resource, its project and its owner (team), or that it has none;
- what is proposed and why, with evidence references;
- the monthly saving and how `estimate_savings` worked it out;
- how to undo it (start the machine again, resize back, remove the schedule).
