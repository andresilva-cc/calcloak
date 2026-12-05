# Calcloak docs

Read in this order:

1. **[Self-hosting guide](../SELF_HOSTING.md)**: run your own instance, locally or deployed, including the Google and Microsoft OAuth setup.
2. **[How it's built](./how-its-built.md)**: a guided tour of the system, the sync engine's safety mechanisms, the privacy model and lessons learned.
3. **[Architecture](./architecture.md)**: the design record: tech choices and alternatives, data model, API, sync algorithm, deployment, auth and i18n.
4. **[Scenarios](./scenarios/README.md)**: the catalog of sync edge cases the engine is expected to handle, with the decision behind each. Tests reference these IDs.
5. **Operating an instance**:
   - [Runbooks](./guides/runbooks/): [backup](./guides/runbooks/db-backup.md), [restore](./guides/runbooks/db-restore.md), [rollback](./guides/runbooks/rollback.md), [disaster scenarios](./guides/runbooks/dr-scenarios.md).
   - [SLOs](./observability/slo.md): suggested service levels and the metrics behind them.
   - [Scaling roadmap](./scaling-roadmap.md): where a large instance hits its limits.
6. **[Design system](./design-system.md)**: tokens, components, copy voice and logo usage for the web app and site. Logo files are in [logos/](./logos/).

Contributing: see [CONTRIBUTING.md](../CONTRIBUTING.md).
