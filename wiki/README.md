# Tokamaq wiki

The wiki is a static Astro site. [Fumadocs for Astro](https://www.fumadocs.dev/docs/astro)
loads MDX through Astro content collections and hydrates the docs layout and search with React.
The Tokamaq plugin examples in the articles use Solid.

From the repository root, with the repo's Bun, Moon and proto toolchains:

```sh
bun install --frozen-lockfile
moon run wiki:dev
moon run workspace:wiki-check
moon run wiki:build
```

Open http://localhost:4321/docs/ in development. To preview the build, run
`bun run --cwd wiki start`. The workspace scripts use the Node 24 pin in
the root `.prototools`. Publish `wiki/dist/` at the origin root, including the static
`/api/search` index. No Node backend is needed for deployed pages.

## Editing the guide

Edit `content/docs/*.mdx` and order chapters in `content/docs/meta.json`.
Use a title and description in frontmatter and start sections at level two.
The opening chapters describe the v2 API in this checkout. Check examples
against `packages/sdk` and the plugin builder. Keep the released v1 examples
and migration steps in `today.mdx` until v2 ships. The design and hosting
guides are also linked from outside the site.

`src/components/Docs.tsx` owns the navigation and search. `src/styles/global.css`
sets the reading styles. Astro builds routes from `src/lib/source.ts`.
