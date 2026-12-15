import { chmod, copyFile } from "node:fs/promises";
import { join } from "node:path";

if (process.platform === "darwin") {
  const source = new URL("../dist/hikoo-ax-helper", import.meta.url);
  const destination = join(process.cwd(), "dist", "hikoo-ax-helper");
  await copyFile(source, destination);
  await chmod(destination, 0o755);
}
