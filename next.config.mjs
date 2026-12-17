export default {
  poweredByHeader: false,
  devIndicators: false,
  serverExternalPackages: ["@earendil-works/pi-coding-agent", "undici"],
  outputFileTracingExcludes: {
    "/*": ["./.w7-runs/**/*", "./keys/**/*", "./.p0-runs/**/*", "./.p1-data/**/*"],
  },
};
