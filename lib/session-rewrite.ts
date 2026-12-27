import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent";
import { readFileSync, statSync } from "node:fs";
import { writePrivateFileAtomic } from "./atomic-file";

const storage = new FileSessionStorage();

/** Stage off-thread, then revalidate both the parent and the child under
 * the SDK writer's non-yielding publish lease, including same-size rewrites. */
export async function publishSessionRewrite(path: string, contents: Buffer, before: Buffer, checkParent: () => void): Promise<boolean> {
  let changed = false;
  try {
    await writePrivateFileAtomic(path, contents, (temp) => {
      changed = !storage.replaceSessionFileSync(path, temp, () => {
        checkParent();
        return statSync(path).size === before.length && readFileSync(path).equals(before);
      });
      if (changed) throw new Error("Session changed during staging");
    });
    return true;
  } catch (error) {
    if (!changed) throw error;
    return false;
  }
}
