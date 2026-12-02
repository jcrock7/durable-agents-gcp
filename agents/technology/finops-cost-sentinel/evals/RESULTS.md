# FinOps Cost Sentinel: eval results

**Not run yet.** The suite is built and its scoring is tested ([`test/evals.test.ts`](../test/evals.test.ts)), but no run on real models has happened: it needs the agent deployed on k3d with Gemini through LiteLLM (`LOCAL_MODELS=flash-lite`). Run it with `scripts/local/finops-evals.sh`; a complete run on real models replaces this file and writes a run record to `runs/` for the portal's Evals page.

What has been checked without models (see the [README](../README.md#what-has-been-checked)):

- Every tool's SQL against the reference figures and the planted scenarios, as the reader and writer roles.
- Every workflow path on Temporal's time-skipping test server.
- An end-to-end run of the real activities and SQL with scripted model answers on six labelled questions (Q01, Q02, Q07, Q09, Q10, Q15): figures, reconciliation, data and billing checks, waste scans, the production rule, the injection block and the database writes.

The success measures the run will report are in the [business case](../business-case.md#prototype-scope-and-success-measures).
