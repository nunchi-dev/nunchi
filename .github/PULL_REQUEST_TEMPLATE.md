## Summary

<!-- What changes and why. Link the issue, signal proposal or track proposal. -->

## Checklist

- [ ] Title follows Conventional Commits (`type(scope): subject`); it becomes the squash commit
- [ ] Commits are signed off (`git commit -s`); AI-assisted changes were reviewed before sign-off
      (under the bootstrap delegation the integrator adds the maintainer's sign-off to the squash
      commit; see CONTRIBUTING.md)
- [ ] Contract changes (`registry/`, `schemas/`, `docs/specs/`): labelled `contract`, examples and
      TypeScript, Go and Python types updated, `pnpm registry:validate && pnpm codegen` run
- [ ] Signal changes: `registry/signals.yaml` updated and its `version` bumped if the raw shape changed
- [ ] Tests added or updated (unit, golden fixture or replay test as appropriate)
- [ ] Raw values are stored losslessly; derived values are recomputable (ADR 0002)
- [ ] No evasion or third-party spoofing functionality (ADR 0004)
- [ ] SDK changes follow the side-effect checklist (plan §7.5)
- [ ] Docs updated
