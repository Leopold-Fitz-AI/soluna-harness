---
name: soluna-debug
description: Use when a Soluna worker, verification gate, or review repeatedly fails and a bounded evidence-driven repair packet is needed.
---

# Soluna Debug

Read the persisted run and failure evidence. Identify the earliest causal failure, create the smallest repair packet, retain original invariants and file ownership, and rerun the exact failing verification before broader checks. Escalate only after the configured Luna retry budget is exhausted.
