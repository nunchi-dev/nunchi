# Signal registry

[`signals.yaml`](signals.yaml) declares every signal Nunchi collects: its id, tier, stability,
reproducibility class, execution contexts, requirements and raw fields. It is the single source of
truth that the SDK, the capture server and the analysis package share.

- Schema: [`signals.schema.json`](signals.schema.json)
- Specification: [`docs/specs/signal-registry.md`](../docs/specs/signal-registry.md)
- Validate: `pnpm registry:validate`
- Regenerate code constants after editing: `pnpm codegen`
