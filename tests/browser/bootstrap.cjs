// Prepare a headless Chromium that runs on this egress-restricted seat (and in the
// sdlc image) WITHOUT reaching Playwright's browser CDN, which the gateway blocks.
//
// Everything is sourced from npm, which the gateway allows: @sparticuz/chromium
// bundles the Chromium binary, its Amazon-Linux-2023 shared libraries (libnss3 et
// al.) and a base font pack inside the tarball. We extract all three, write a
// fontconfig that points Skia at the fonts (without one Skia FATALs on the first
// real text and the renderer detaches), and record the paths in .browser-env.json
// for playwright.config.cjs to feed into chromium.launch().
//
// Idempotent: safe to re-run; it only extracts what is missing.
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const { execFileSync } = require("child_process");

const chromium = require("@sparticuz/chromium").default;

// Locate the package's bundled tarballs. The package restricts "exports", so we
// walk up from its resolved entry point to the directory that holds bin/.
function findBin() {
  let dir = path.dirname(require.resolve("@sparticuz/chromium"));
  for (let i = 0; i < 8; i++) {
    if (fs.existsSync(path.join(dir, "bin", "al2023.tar.br"))) return path.join(dir, "bin");
    dir = path.dirname(dir);
  }
  throw new Error("could not locate @sparticuz/chromium/bin");
}
const BIN = findBin();
const CACHE = process.env.BENTO_BROWSER_CACHE || path.join(require("os").tmpdir(), "bento-browser");
const LIBS = path.join(CACHE, "libs");
const FONTS = path.join(CACHE, "fonts");
const FONTCONFIG = path.join(CACHE, "fontconfig");

function untarBr(brName, destDir) {
  if (fs.existsSync(destDir) && fs.readdirSync(destDir).length) return; // already extracted
  const br = path.join(BIN, brName);
  if (!fs.existsSync(br)) throw new Error("missing bundled pack: " + br);
  fs.mkdirSync(destDir, { recursive: true });
  const tarPath = path.join(CACHE, brName.replace(/\.br$/, ""));
  fs.writeFileSync(tarPath, zlib.brotliDecompressSync(fs.readFileSync(br)));
  // --no-same-owner: `sdlc test` runs as a non-root user that cannot chown to the
  // uids baked into the tarballs, which would otherwise fail the extraction.
  execFileSync("tar", ["xf", tarPath, "-C", destDir, "--no-same-owner"]);
  fs.rmSync(tarPath, { force: true });
}

function findFile(root, name) {
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const p = path.join(root, entry.name);
    if (entry.isDirectory()) {
      const hit = findFile(p, name);
      if (hit) return hit;
    } else if (entry.name === name) {
      return p;
    }
  }
  return null;
}

(async () => {
  fs.mkdirSync(CACHE, { recursive: true });
  const executablePath = await chromium.executablePath(); // extracts the Chromium binary to a tmp path
  untarBr("al2023.tar.br", LIBS);
  untarBr("fonts.tar.br", FONTS);

  const libnss = findFile(LIBS, "libnss3.so");
  if (!libnss) throw new Error("libnss3.so not found after extracting al2023 libs");
  const libdir = path.dirname(libnss);

  fs.mkdirSync(FONTCONFIG, { recursive: true });
  const fontconfigFile = path.join(FONTCONFIG, "fonts.conf");
  fs.writeFileSync(
    fontconfigFile,
    '<?xml version="1.0"?>\n<!DOCTYPE fontconfig SYSTEM "fonts.dtd">\n' +
      "<fontconfig>\n" +
      "  <dir>" + FONTS + "</dir>\n" +
      "  <cachedir>" + path.join(FONTCONFIG, "cache") + "</cachedir>\n" +
      "  <match target=\"pattern\"><test name=\"family\"><string>serif</string></test>" +
      "<edit name=\"family\" mode=\"prepend\"><string>Open Sans</string></edit></match>\n" +
      "  <match target=\"pattern\"><test name=\"family\"><string>sans-serif</string></test>" +
      "<edit name=\"family\" mode=\"prepend\"><string>Open Sans</string></edit></match>\n" +
      "</fontconfig>\n",
  );

  const env = { executablePath, libdir, fontconfigFile, fontconfigPath: FONTCONFIG };
  const out = path.join(__dirname, ".browser-env.json");
  fs.writeFileSync(out, JSON.stringify(env, null, 2));
  process.stdout.write("browser bootstrap ready: " + out + "\n");
})().catch((e) => {
  process.stderr.write("bootstrap failed: " + (e && e.stack || e) + "\n");
  process.exit(1);
});
