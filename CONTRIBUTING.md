# Contributing

Help is welcome, even if you only found a typo.

| You want to | Go here |
|---|---|
| Ask a question | [Discussions](https://github.com/jaredglaser/homelab-manager/discussions) |
| Report a bug | [New bug report](https://github.com/jaredglaser/homelab-manager/issues/new?template=bug.yml) |
| Report a security problem | [SECURITY.md](SECURITY.md) |
| Fix something small | Open a pull request |
| Add a feature or change how something works | [Suggest the idea](https://github.com/jaredglaser/homelab-manager/issues/new?template=idea.yml) first, to check that it fits |

## Run the app

You can work on the interface without a database or Docker. Install [Git](https://git-scm.com), [Node.js](https://nodejs.org) 22.12 or newer, and [Bun](https://bun.sh) (the version in [`.bun-version`](.bun-version)). Then start the app with sample data:

```bash
git clone https://github.com/jaredglaser/homelab-manager.git
cd homelab-manager
bun run setup
bun run dev:demo
```

Open http://localhost:3000. The page reloads when you save a file.

To work on anything other than the interface, follow the [development guide](docs/development.md). It shows how to run the whole app, with a database, an agent and a login server.

[Architecture](docs/architecture.md) explains how the parts work together, and [AGENTS.md](AGENTS.md) holds the rules for the code.

## Open a pull request

1. Keep it to one change. Add a test if the app behaves differently afterwards.
2. If you used AI, read and test its work yourself.
3. Run the checks:

   ```bash
   bun run lint
   bun run typecheck:all
   bun run test:all
   ```

4. Open the pull request with a [title that names the kind of change](#titles).
5. In the description, add pictures from before and after if the change is visible. If you used AI, say what for.

The maintainer reviews every pull request and decides what gets merged. Merged work is published under the [Apache License 2.0](LICENSE).

### Titles

Start the title with the kind of change and, if you like, the area in parentheses: `fix(docker): show the name of a renamed container`. The title becomes a line in the release notes. If users must do something when they update, add a `!` before the colon: `feat(agent)!: ...`.

| Kind | Use it for |
|---|---|
| `feat` | Something new for users |
| `fix` | A bug that users noticed |
| `perf` | Something that got faster |
| `docs` | Documentation only |
| `refactor`, `test`, `build`, `ci`, `chore` | Changes that users don't notice |
