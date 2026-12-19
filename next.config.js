// MY_ENV is inlined into the bundle by the `env` block below, so whatever it is
// at build time is frozen into the static export. Unset, `sharedConstants`
// derives IS_DEV === true and the deployed site would point at localhost URLs.
// Fail the build here rather than shipping that, and rather than putting a throw
// in `sharedConstants` itself where it would run in the browser.
//
// Every command in scripts.sh that runs Next sets MY_ENV inline.
const MY_ENV_MODES = ["development", "staging", "production", "test"];

if (!MY_ENV_MODES.includes(process.env.MY_ENV)) {
  throw new Error(
    `MY_ENV must be one of ${MY_ENV_MODES.join(", ")} — got ` +
      `${process.env.MY_ENV ? `"${process.env.MY_ENV}"` : "no value"}. ` +
      `Refusing to build: an unrecognized MY_ENV bakes localhost URLs into the ` +
      `static export.`,
  );
}

module.exports = {
  output: "export",
  // AGENTS.md is maintained by hand: stop `next dev` from appending to it.
  agentRules: false,
  experimental: { agentUpgrade: false },
  // Keep the dev server's files apart from production builds, so a build run
  // while `npm run ui` is up can't overwrite files the dev server holds open.
  // Next 16 also does this by default (dev output goes in a dev/ subdirectory).
  distDir: process.env.MY_ENV === "development" ? ".next-dev" : ".next",
  env: {
    MY_ENV: process.env.MY_ENV,
  },
  transpilePackages: ["@mui/x-data-grid", "@mui/x-date-pickers"],
};
