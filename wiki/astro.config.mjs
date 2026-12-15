import { defineConfig } from "astro/config";
import tailwindcss from "@tailwindcss/vite";
import fumadocs from "@fumadocs/astro";

export default defineConfig({
  integrations: [fumadocs({ components: "./src/components/mdx.tsx" })],
  vite: { plugins: [tailwindcss()] },
  redirects: { "/": "/docs/" },
  devToolbar: { enabled: false },
});
