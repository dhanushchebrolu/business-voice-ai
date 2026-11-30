// For the preflight's tests: this checkout's release files held in memory, with its manifest
// written, so that a copy can be tampered with. Nothing in the checkout is ever changed.
import { fileURLToPath } from "node:url";
import { folderRepo, MANIFEST, manifestOf, withText } from "./release-manifest.mjs";

export const ROOT = fileURLToPath(new URL("../../", import.meta.url));

const real = folderRepo(ROOT);
const base = new Map(real.files.map((f) => [f, real.bytes(f)]));
const asRepo = (files) => withText([...files.keys()], (path) => files.get(path) ?? null);
const pin = (files) => {
  files.delete(MANIFEST);
  files.set(MANIFEST, Buffer.from(JSON.stringify({ files: manifestOf(asRepo(files)) })));
};
pin(base);

/**
 * The release with some files tampered with. An edit is the new text, a function of the old
 * text, or null to delete the file. `repin` also rewrites the manifest, as someone who changed
 * both would: what is still refused then is refused by the check of that file's meaning.
 */
export function release(edits = {}, { repin = false } = {}) {
  const files = new Map(base);
  for (const [path, edit] of Object.entries(edits)) {
    if (edit === null) {
      if (!files.delete(path)) throw new Error(`nothing to delete: ${path}`);
      continue;
    }
    const old = files.get(path)?.toString("utf8").replaceAll("\r\n", "\n");
    const text = typeof edit === "function" ? edit(old) : edit;
    if (text === old) throw new Error(`the edit changes nothing: ${path}`);
    files.set(path, Buffer.from(text));
  }
  if (repin) pin(files);
  return asRepo(files);
}

/** Edits that fail loudly when what they tamper with is not there. */
export const swap = (from, to) => (text) => {
  if (!text?.includes(from)) throw new Error(`not found: ${from}`);
  return text.replace(from, () => to);
};
export const append = (more) => (text) => `${text}\n${more}\n`;
