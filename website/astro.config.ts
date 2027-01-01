import { defineConfig } from "astro/config";

// SITE_URL enables the canonical link and absolute social image URLs.
const site = process.env.SITE_URL;

export default defineConfig({
  ...(site && { site }),
  devToolbar: { enabled: false },
});
