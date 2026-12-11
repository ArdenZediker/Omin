import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const vendorDirectory = join(root, "public", "vendor");
const manifestFile = join(root, "public", "flyfish-viewer-assets.json");

if (existsSync(vendorDirectory) && existsSync(manifestFile)) {
  process.stdout.write("ensure-file-viewer-assets: assets already present\n");
} else {
  process.stdout.write("ensure-file-viewer-assets: syncing missing viewer assets\n");
  execFileSync(
    process.execPath,
    [join(root, "scripts", "sync-file-viewer-assets.mjs")],
    { stdio: "inherit" },
  );
}
