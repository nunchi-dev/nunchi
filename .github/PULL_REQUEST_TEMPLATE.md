## Summary

<!-- What changes and why. Link the issue or signal proposal. -->

## Checklist

- [ ] Commits follow Conventional Commits and are signed off (`git commit -s`)
- [ ] Signal changes: `registry/signals.yaml` updated, then `pnpm registry:validate && pnpm codegen`
- [ ] Tests added or updated (unit, golden fixture or replay test as appropriate)
- [ ] Raw values are stored losslessly; derived values are recomputable (ADR 0002)
- [ ] No evasion or third-party spoofing functionality (ADR 0004)
- [ ] Docs updated
