import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent";
import { statSync } from "node:fs";
import { writePrivateFileAtomic } from "./atomic-file";

const storage = new FileSessionStorage();

/** Stage privately off-thread. Only the size check and rename must share the
 * SDK writer's non-yielding publish lease, just as in writeTextAtomic. */
export async function publishSessionRewrite(path: string, contents: Buffer, expectedSize: number): Promise<boolean> {
  let changed = false;
  try {
    await writePrivateFileAtomic(path, contents, (temp) => {
      changed = !storage.replaceSessionFileSync(path, temp, () => statSync(path).size === expectedSize);
      if (changed) throw new Error("Session changed during staging");
    });
    return true;
  } catch (error) {
    if (!changed) throw error;
    return false;
  }
}
