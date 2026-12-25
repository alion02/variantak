# Variantak

A server and browser client for playing [Tak](https://en.wikipedia.org/wiki/Tak_(game)) and its variants. Small and framework-free.

- **Boards** from 3x3 to 9x9, with holes, komi and custom TPS starting positions.
- **Turn orders:** alternating, doubled, Thue-Morse, simultak (secret simultaneous moves) and kung-fu (real time).
- **Openings:** swap, no swap, double black stack, danish sandwich, no edge and pie.
- **Rule options**, shared or per color: reserves, clocks, carry limit, walls, placing on own stacks, roads and crossroads, board fill, flat out, torus, snak, duck, void and fog of war.
- **Play** public rooms, private challenges, local games or a sandbox, then review finished games with analysis branches.
- **No passwords:** cookie accounts that can be linked to other devices.

## Quick start

Requires Node 22.13+ (with built-in SQLite) and pnpm.

```sh
pnpm install --frozen-lockfile
pnpm dev
```

`pnpm dev` builds once and serves at <http://127.0.0.1:7414>. Set `HOST` or `PORT` to listen elsewhere. There is no file watching; restart it after a change.

For a real deployment, see [operations](docs/operations.md).

## Development

| Command | Purpose |
| --- | --- |
| `pnpm test` | Build and run the tests. |
| `pnpm check` | Type-check. |
| `pnpm lint` | Check formatting and lint rules with [Biome](https://biomejs.dev). |
| `pnpm format` | Apply formatting, import order and safe lint fixes. |
| `pnpm bench:kungfu` | Real-browser [kung-fu benchmark](docs/performance.md). |

## Documentation

| Document | Contents |
| --- | --- |
| [Playing](docs/playing.md) | Pages, controls and game settings. |
| [Variant conventions](docs/rules.md) | How edge cases in the variants are resolved. |
| [Architecture](docs/architecture.md) | Source layout, syncing, storage, link embeds, font. |
| [Operations](docs/operations.md) | Deployment, proxies, data and backups, accounts. |
| [Performance](docs/performance.md) | Network statistics and diagnosing lag. |
| [Agent guide](AGENTS.md) | Orientation and conventions for coding agents. |
| [Contributing](CONTRIBUTING.md) | Pull requests and the contributor license agreement. |

## License

Copyright (C) 2026 alion02 and contributors.

Variantak is free software under the [GNU Affero General Public License](LICENSE), version 3 or (at your option) any later version. If you run a modified version as a network service, the license requires you to offer its users your source code. It comes without any warranty.

Some material comes from other projects; see [third-party material](THIRD_PARTY.md).
