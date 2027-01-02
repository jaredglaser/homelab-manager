# Contributing

Help is welcome, even if you only found a typo.

| You want to | Go here |
|---|---|
| Ask a question | [Discussions](https://github.com/jaredglaser/homelab-manager/discussions) |
| Report a bug | [New bug report](https://github.com/jaredglaser/homelab-manager/issues/new?template=bug.yml) |
| Report a security problem | [SECURITY.md](SECURITY.md) |
| Fix something small | Open a pull request |
| Add a feature or change how something works | [Suggest the idea](https://github.com/jaredglaser/homelab-manager/issues/new?template=idea.yml) first, so you don't build something that doesn't fit |

## Run the app

You can work on the interface without a database or Docker. Install [Git](https://git-scm.com), [Bun](https://bun.sh) in the version that [`.bun-version`](.bun-version) names, and [Node.js](https://nodejs.org) 22.12 or newer. Then start the app with sample data:

```bash
git clone https://github.com/jaredglaser/homelab-manager.git
cd homelab-manager
bun run setup
bun run dev:demo
```

Open http://localhost:3000. The page reloads when you save a file.

To change the server, the worker or the agent, follow the [development guide](docs/development.md). It starts the whole app, with a database, an agent and a login server.

[Architecture](docs/architecture.md) explains how the parts work together, and [AGENTS.md](AGENTS.md) holds the rules for the code.

## Open a pull request

1. Keep it to one change. Add a test if the app behaves differently afterwards.
2. Run the checks:

   ```bash
   bun run lint
   bun run typecheck:all
   bun run test:all
   ```

3. Start the title with the kind of change, such as `fix(docker): show the name of a renamed container`. The title becomes a line in the release notes.

   | Start | For |
   |---|---|
   | `feat:` | Something new for users |
   | `fix:` | A bug that users noticed |
   | `perf:` | Something that got faster |
   | `docs:` | Documentation only |
   | `refactor:`, `test:`, `build:`, `ci:`, `chore:` | Changes that users don't notice |

   The part in parentheses names the area and is optional. If users must do something when they update, put a `!` before the colon, as in `feat(agent)!: ...`.

4. If the change is visible, add a picture from before and after.
5. If you used AI, say what for. Read and test its work yourself before you open the pull request.

The maintainer reviews every pull request and decides what gets merged. Merged work is published under the [Apache License 2.0](LICENSE).
