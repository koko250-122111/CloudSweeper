import { cp, mkdir, readFile, rm, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const appRoot = resolve(here, "..");
const cratesRoot = resolve(appRoot, "..", "core", "crates");

const packages = [
  {
    crate: "cs-browser",
    js: "cs_browser.js",
    wasm: "cs_browser_bg.wasm",
    dts: "cs_browser.d.ts",
  },
  {
    crate: "cs-denoise",
    js: "cs_denoise.js",
    wasm: "cs_denoise_bg.wasm",
    dts: "cs_denoise.d.ts",
  },
];

for (const pkg of packages) {
  const source = join(cratesRoot, pkg.crate, "pkg-web");
  const target = resolve(appRoot, "src", "wasm", pkg.crate);
  const required = [pkg.js, pkg.wasm, pkg.dts, "package.json"];
  for (const name of required) {
    try {
      await stat(join(source, name));
    } catch {
      throw new Error(
        `missing ${name} in ${source}\n` +
          `Run: cd core/crates/${pkg.crate} && wasm-pack build --release --no-opt --target web --out-dir pkg-web`,
      );
    }
  }

  const manifest = JSON.parse(await readFile(join(source, "package.json"), "utf8"));
  await rm(target, { recursive: true, force: true });
  await mkdir(target, { recursive: true });
  for (const name of required) {
    await cp(join(source, name), join(target, name));
  }

  const wasm = await stat(join(target, pkg.wasm));
  console.log(`synced ${pkg.crate} ${manifest.version ?? "unknown"} -> ${target}`);
  console.log(`${pkg.wasm} ${(wasm.size / 1024).toFixed(1)} KiB`);
}