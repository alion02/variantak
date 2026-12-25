# Agent guide

Variantak is a Tak server and browser client focused on variants: TypeScript, Node, no framework.

## Where to look

- [docs/architecture.md](docs/architecture.md): source layout, syncing, storage, link embeds.
- [docs/rules.md](docs/rules.md): variant edge cases and fog visibility. Read before changing rules or what the server sends.
- [docs/playing.md](docs/playing.md): user-facing controls and behavior.
- [docs/operations.md](docs/operations.md): build output, deployment, data.
- [docs/performance.md](docs/performance.md): kung-fu benchmark and latency diagnosis.
- [docs/original-prompt.md](docs/original-prompt.md): the initial spec. Useful for intent, not authoritative.
- [TODO.md](TODO.md): the maintainer's draft ideas, not a work queue.

## Checks

```sh
pnpm check
pnpm lint
pnpm test
```

Tests run from the compiled output in `dist/`, which `pnpm test` fills with test builds. Run `pnpm build` again before using `dist/` as a release. `pnpm dev` does not watch files.

## Invariants

- The server is authoritative. No client-side move prediction.
- Never send a client information it may not see (fog, hidden flights, unrevealed simultak choices). Send the minimum needed.
- `src/rules.ts` is shared by the server and the browser.
- Don't break existing stores: older data must keep loading.
- Never commit `data/`, store backups or anything else holding session tokens.

## Design conventions

- Few dependencies, no framework.
- Compact neo-brutalist look: thin borders, sharp corners, no default browser styling.
- Minimal, low-text UI. Don't scatter explanations around the site.
- Prefer ASCII in new text.

## Documentation

Keep the README short. Put user behavior in `docs/playing.md`, rule decisions in `docs/rules.md`, internals in `docs/architecture.md` and deployment notes in `docs/operations.md`.

## Licensing

The project is AGPL-3.0-or-later. Don't copy code or assets from projects with incompatible or unknown licenses. Record any third-party material in [THIRD_PARTY.md](THIRD_PARTY.md).
