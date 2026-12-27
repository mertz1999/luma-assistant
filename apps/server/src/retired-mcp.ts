import fs from "node:fs";

/** Remove only the exact static entry that previous Luma versions installed. */
export function removeRetiredTaskServer(file: string): boolean {
  if (!fs.existsSync(file)) return false;
  const config = JSON.parse(fs.readFileSync(file, "utf8"));
  const entry = config?.mcpServers?.["luma-tasks"];
  if (entry?.url !== "${env:LUMA_TASKS_URL}" || entry?.headers?.Authorization !== "Bearer ${env:LUMA_TASKS_TOKEN}") return false;
  delete config.mcpServers["luma-tasks"];
  const temporary = `${file}.${process.pid}.retired.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(config, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(temporary, file);
  return true;
}
