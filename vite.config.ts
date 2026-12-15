import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import path from "path";
import { dropColorMixFallback } from './vite-plugin-drop-colormix-fallback.mjs';

export default defineConfig({
  server: {
    host: "::",
    port: 8080,
    allowedHosts: [".trycloudflare.com"],
    hmr: {
      overlay: false,
    },
  },
  build: {
    target: "esnext",
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: "react-vendor",
              test: /node_modules\/(react|react-dom|react-router-dom)\//,
            },
            {
              name: "data-vendor",
              test: /node_modules\/(@tanstack|@supabase)\//,
            },
            {
              name: "ui-vendor",
              test: /node_modules\/(@radix-ui|lucide-react|sonner|cmdk|vaul)\//,
            },
          ],
        },
      },
    },
  },
  plugins: [
    dropColorMixFallback(),
    react(),
    // Fetch the application shell in parallel, without executing it before auth bootstrap.
    {
      name: "apex-shell-preload",
      apply: "build",
      transformIndexHtml(html, { bundle }) {
        const links = Object.keys(bundle ?? {})
          .filter(file => /^assets\/(App|data-vendor|ui-vendor)-[\w-]+\.js$/.test(file))
          .filter(file => !html.includes(`href="/${file}"`))
          .map(file => `<link rel="modulepreload" crossorigin href="/${file}">`);
        // Resolve hashed filenames from this build, not from stale assets on disk.
        const home = Object.values(bundle ?? {}).find(chunk =>
          chunk.type === "chunk" && chunk.facadeModuleId?.endsWith("/HomepagePrototype.tsx"));
        if (home?.type === "chunk") {
          for (const file of home.viteMetadata?.importedCss ?? []) {
            links.push(`<link rel="preload" data-home-only as="style" crossorigin href="/${file}">`);
          }
          for (const file of [home.fileName, ...home.imports, ...Object.keys(bundle ?? {}).filter(f => /^assets\/utils-[\w-]+\.js$/.test(f))]) {
            if (!file.startsWith("assets/") || html.includes(`href="/${file}"`) ||
              links.some(link => link.includes(`href="/${file}"`))) continue;
            links.push(`<link rel="modulepreload" data-home-only crossorigin href="/${file}">`);
          }
        }
        return html.replace("</head>", `${links.join("\n")}\n</head>`);
      },
    } satisfies Plugin,
    // Non-render-blocking CSS: ~950ms besparing op mobiel
    {
      name: "non-blocking-css",
      transformIndexHtml(html: string): string {
        return html.replace(
          /<link rel="stylesheet" crossorigin href="([^"]+\.css)">/g,
          (_: string, href: string) =>
            `<link rel="preload" as="style" href="${href}" onload="this.onload=null;this.rel='stylesheet'">\n    <link rel="stylesheet" href="${href}" media="print" onload="this.media='all'">\n    <noscript><link rel="stylesheet" href="${href}"></noscript>`,
        );
      },
    } satisfies Plugin,
  ],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
});
