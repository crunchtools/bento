// Playwright config for the Bento flow suite. The browser comes from bootstrap.cjs
// (see .browser-env.json); the server under test comes from BENTO_BASE_URL, which
// the pytest bridge sets to the bento-test server it starts.
const fs = require("fs");
const path = require("path");

const envFile = path.join(__dirname, ".browser-env.json");
if (!fs.existsSync(envFile)) {
  throw new Error("run `node bootstrap.cjs` first — .browser-env.json is missing");
}
const b = JSON.parse(fs.readFileSync(envFile, "utf8"));
const baseURL = process.env.BENTO_BASE_URL || "http://127.0.0.1:8777";

module.exports = {
  testDir: __dirname,
  testMatch: /(flows|gmail)\.spec\.cjs$/,
  // Generous timeouts: the suite shares a loaded, egress-restricted fleet host with
  // other seats, so a poll that is comfortable in isolation is marginal under
  // contention. Headroom here, not flaky gates.
  timeout: 120_000,
  expect: { timeout: 20_000 },
  fullyParallel: false,
  workers: 2, // one per spec file: only flows.spec uses the server, so the two do not meet
  reporter: [["list"]],
  use: {
    baseURL,
    launchOptions: {
      executablePath: b.executablePath,
      // No --single-process: @sparticuz defaults to it, but Playwright is unstable
      // with it (the context closes between tests). The other flags keep headless
      // Chromium happy in a rootless container.
      args: ["--no-sandbox", "--disable-gpu", "--no-zygote", "--disable-dev-shm-usage"],
      env: {
        ...process.env,
        LD_LIBRARY_PATH: b.libdir + (process.env.LD_LIBRARY_PATH ? ":" + process.env.LD_LIBRARY_PATH : ""),
        FONTCONFIG_FILE: b.fontconfigFile,
        FONTCONFIG_PATH: b.fontconfigPath,
      },
    },
  },
};
