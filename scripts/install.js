/**
 * Install this package into a PI WEB packages directory.
 *
 *   node scripts/install.js                     # $PI_WEB_DATA_DIR/packages
 *   node scripts/install.js /data/pi-web/packages
 *
 * With no argument the destination is inferred from PI_WEB_DATA_DIR, which is
 * the variable PI WEB itself uses to locate its data directory; a path argument
 * overrides it. The argument is the *packages directory*, not this package's directory
 * inside it: the destination is always `<packages>/session-search`. The source
 * tree is canonical and the installed copy is output, so this replaces the
 * destination whole — but only after proving that the destination is empty or
 * is a previous install of this same package. It never deletes a directory it
 * cannot identify, and a failed copy leaves the previous install in place.
 *
 * This package is a PI WEB server plugin only. A package that declares
 * `piWeb.plugins` is discovered by PI WEB from the package itself, so
 * installing it here and leaving it listed in Pi's `packages` is the whole
 * setup. A second copy under `$PI_WEB_DATA_DIR/plugins` is not a second
 * installation but a second *declaration* of the same plugin id, which PI WEB
 * reports as a duplicate-id conflict and skips. Hence the guard below.
 */
import { cp, lstat, mkdir, readFile, readdir, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
const packageName = manifest.name;
const pluginId = manifest.piWeb?.plugins?.[0]?.id;
if (typeof packageName !== "string" || typeof pluginId !== "string") {
  fail("the source package.json does not declare piWeb.plugins[0].id");
}

const argument = process.argv[2];
const dataDirectory = process.env["PI_WEB_DATA_DIR"]?.trim() ?? "";
const inferred = argument === undefined && dataDirectory !== "";
if (argument === undefined && !inferred) {
  console.error("install: no packages directory given, and PI_WEB_DATA_DIR is not set");
  usage();
  process.exit(2);
}

const packagesDirectory = resolve(inferred ? join(dataDirectory, "packages") : argument);
const destination = join(packagesDirectory, pluginId);

// ---- the argument must be a packages directory, and nothing else -------------

if (packagesDirectory === root) fail("that is the source tree, not a packages directory");
if (packagesDirectory.startsWith(`${root}/`)) fail("refusing to install inside the source tree");
if (await isFile(packagesDirectory)) fail(`${packagesDirectory} is a file, not a directory`);
if (await isOurs(packagesDirectory)) {
  fail(`${packagesDirectory} is a copy of this plugin, not the packages directory that contains it`);
}
if (!(await isDirectory(packagesDirectory))) {
  fail(inferred
    ? `${packagesDirectory} does not exist (inferred from PI_WEB_DATA_DIR); pass the packages directory that contains session-search`
    : `${packagesDirectory} does not exist; pass the packages directory that contains session-search`);
}
if (basename(packagesDirectory) === pluginId) {
  fail(`${packagesDirectory} is already named ${pluginId}; pass its parent directory instead`);
}
if (basename(packagesDirectory) === "plugins") {
  fail(`${packagesDirectory} is a PI WEB plugins directory; install here only if the package is NOT also listed in Pi's packages, or the same plugin id is declared twice`);
}
if (await isDirectory(join(packagesDirectory, "plugins"))) {
  fail(`${packagesDirectory} looks like the PI WEB data directory; pass a packages subdirectory, such as its "packages"`);
}

// ---- the destination must be absent, empty, or a previous install of ours ---

const existing = await lstatOrUndefined(destination);
if (existing !== undefined) {
  if (existing.isSymbolicLink()) {
    fail(`${destination} is a symlink; replace it deliberately, then run this again`);
  }
  if (!existing.isDirectory()) fail(`${destination} exists and is not a directory`);
  const entries = await readdir(destination);
  if (entries.length > 0 && !(await isOurs(destination))) {
    fail(`${destination} is not empty and is not an install of ${packageName}; refusing to delete it`);
  }
}

// ---- stage, then swap: a failed copy leaves the previous install intact -----

const staging = join(packagesDirectory, `.${pluginId}.incoming`);
const previous = join(packagesDirectory, `.${pluginId}.previous`);
await rm(staging, { recursive: true, force: true });
try {
  await cp(root, staging, {
    recursive: true,
    filter: (source) => {
      const name = basename(source);
      return name !== ".git" && name !== "node_modules";
    },
  });
  await rm(previous, { recursive: true, force: true });
  if (existing !== undefined) await rename(destination, previous);
  await rename(staging, destination);
  await rm(previous, { recursive: true, force: true });
} catch (error) {
  // Put the old copy back if the swap got as far as moving it aside.
  await rm(staging, { recursive: true, force: true }).catch(() => {});
  if (await isDirectory(previous)) await rename(previous, destination).catch(() => {});
  fail(`install failed: ${error instanceof Error ? error.message : String(error)}`);
}

console.log(`installed ${packageName} to ${destination}`);
await seedSettings();
console.log("restart the session daemon, then reload the browser page");

/**
 * Copy `settings.example.json` into the plugin's data directory on a fresh
 * install, so names, colours and tag patterns are visible and editable without
 * reading the source. Never over an existing file: a settings file is the
 * user's, and an upgrade is not the moment to replace it. A failure here is
 * reported and does not fail the install — the plugin runs on defaults.
 */
async function seedSettings() {
  if (dataDirectory === "") return;
  const settingsPath = join(resolve(dataDirectory), "plugin-data", pluginId, "settings.json");
  try {
    if ((await lstatOrUndefined(join(root, "settings.example.json"))) === undefined) return;
    if ((await lstatOrUndefined(settingsPath)) !== undefined) {
      console.log(`kept the existing ${settingsPath}`);
      return;
    }
    await mkdir(dirname(settingsPath), { recursive: true });
    await cp(join(root, "settings.example.json"), settingsPath);
    console.log(`wrote ${settingsPath} from settings.example.json`);
  } catch (error) {
    console.log(`could not write ${settingsPath}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function isOurs(directory) {
  try {
    const candidate = JSON.parse(await readFile(join(directory, "package.json"), "utf8"));
    return candidate.name === packageName
      && Array.isArray(candidate.piWeb?.plugins)
      && candidate.piWeb.plugins.some((plugin) => plugin?.id === pluginId);
  } catch {
    return false;
  }
}

async function isDirectory(path) {
  const info = await stat(path).catch(() => undefined);
  return info?.isDirectory() === true;
}

async function isFile(path) {
  const info = await stat(path).catch(() => undefined);
  return info?.isFile() === true;
}

async function lstatOrUndefined(path) {
  return await lstat(path).catch(() => undefined);
}

function usage() {
  console.error("usage: node scripts/install.js [packages-directory]");
  console.error(`       installs to <packages-directory>/${pluginId}`);
  console.error("       default: $PI_WEB_DATA_DIR/packages");
  console.error(`       source: ${root}`);
}

function fail(message) {
  console.error(`install: ${message}`);
  process.exit(1);
}
