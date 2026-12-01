import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import type { ExtensionCatalog, ExtensionPlugin, RunRunner, SkillListItem } from "@luma/shared";
import { NativeRpc, type NativeCommand } from "./native-rpc.js";

export const extensionId = (file: string) => `skill_${createHash("sha256").update(file.includes("://") ? file : path.resolve(file).split(path.sep).join("/")).digest("hex").slice(0, 16)}`;
type Runner = "codex" | "claude";
type Config = {
  command: (runner: Runner, workspace: string, args: string[], write?: boolean) => NativeCommand;
  profile: (runner: Runner) => string;
  host: "desktop" | "cloud";
  cacheFile: string;
};
const array = (value: any): any[] => Array.isArray(value) ? value : [];
const text = (value: any): string => typeof value === "string" ? value : "";
const message = (runner: Runner, section: string) => `${runner === "codex" ? "Codex" : "Claude"} ${section} could not load. Check the CLI version, login, and connection settings, then refresh.`;

function pluginEntries(data: any): any[] {
  if (Array.isArray(data)) return data;
  if (Array.isArray(data?.installed)) return [...data.installed, ...array(data.available)];
  return array(data?.marketplaces).flatMap(m => array(m.plugins).map(p => ({ ...p, marketplace: m.name })));
}

/** Only the installed, enabled, exact plugin version is eligible; stale cache versions stay hidden. */
export function cachedPluginRoots(data: any, profile: string): { root: string; pluginId: string; name: string }[] {
  const roots: { root: string; pluginId: string; name: string }[] = [];
  for (const plugin of pluginEntries(data)) {
    const source = plugin.source?.type ?? plugin.source?.source;
    const pluginId = plugin.id ?? plugin.pluginId;
    if (!plugin.enabled || !plugin.installed || source !== "remote" || typeof pluginId !== "string") continue;
    const components = [plugin.marketplaceName ?? plugin.marketplace, plugin.name, plugin.localVersion || plugin.version];
    if (components.some(c => typeof c !== "string" || !/^[a-zA-Z0-9_.+@-]+$/.test(c) || c === "..")) continue;
    const directory = path.join(profile, "plugins", "cache", ...components);
    try {
      const manifest = JSON.parse(fs.readFileSync(path.join(directory, ".codex-plugin", "plugin.json"), "utf8"));
      for (const entry of Array.isArray(manifest.skills) ? manifest.skills : [manifest.skills || "./skills"]) {
        if (typeof entry !== "string") continue;
        const root = path.resolve(directory, entry);
        if (!root.startsWith(directory + path.sep) || !fs.statSync(root).isDirectory()) continue;
        roots.push({ root, pluginId, name: plugin.name });
      }
    } catch { /* An unmaterialized remote plugin is listed but not fabricated as a usable skill. */ }
  }
  return roots;
}

function jsonCommand(command: NativeCommand, requireJson = true, timeout = 30_000): Promise<any> {
  return new Promise((resolve, reject) => execFile(command.executable, command.args, { cwd: command.cwd, env: command.env, timeout, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
    if (error) { reject(new Error("The native command failed. Check the CLI version, login, and marketplace configuration.")); return; }
    try { resolve(JSON.parse(stdout)); } catch {
      try { resolve(JSON.parse(stdout.trim().split("\n").at(-1) || "")); } catch { if (!requireJson) resolve({}); else reject(new Error("The native command returned an unsupported response.")); }
    }
  }));
}

export function parsePlugins(data: any, runner: Runner): ExtensionPlugin[] {
  const entries = pluginEntries(data);
  return entries.filter(p => p && typeof (p.id || p.pluginId) === "string").map(p => ({
    id: p.id || p.pluginId, name: text(p.name) || (p.id || p.pluginId).split("@")[0], description: text(p.description) || text(p.interface?.shortDescription),
    version: text(p.localVersion) || text(p.version) || undefined,
    installed: runner === "claude" ? p.installed !== false : p.installed === true,
    enabled: p.enabled === true, scope: text(p.scope) || "user", marketplace: text(p.marketplaceName || p.marketplace) || undefined,
  }));
}

function skill(runner: Runner, value: any): SkillListItem | null {
  if (!text(value?.name) || !text(value?.path)) return null;
  return { id: extensionId(value.path), name: value.name, description: text(value.description), path: value.path,
    source: value.pluginId ? `Plugin · ${value.pluginId}` : runner, scope: text(value.scope) || "user", runner,
    kind: "skill", enabled: value.enabled !== false, callable: value.enabled !== false, pluginId: value.pluginId || null };
}

export function parseApps(data: any, runner: Runner): SkillListItem[] {
  return array(data?.data ?? data?.apps ?? data?.mcpServers ?? data).filter(a => a && (a.id || a.name)).map(a => {
    const id = text(a.id) || text(a.name);
    const isMcp = !a.id;
    const enabled = isMcp ? a.status !== "disabled" : a.isEnabled ?? a.enabled ?? true;
    const callable = isMcp ? a.status === "connected" : a.callable ?? (enabled && a.isAccessible === true);
    const ref = isMcp ? `mcp://${encodeURIComponent(id)}` : `app://${id}`;
    return { id: extensionId(ref), path: ref, name: text(a.name) || text(a.runtimeName) || id,
      description: text(a.description) || (isMcp ? `MCP · ${text(a.status) || "configured"}` : callable ? "Connected app" : "Connection required"),
      runner, kind: "app" as const, enabled: !!enabled, callable: isMcp && a.status === "configured" ? undefined : !!callable, source: isMcp ? "MCP" : "App", scope: "account",
      connectionUrl: /^https?:\/\//.test(text(a.installUrl)) ? a.installUrl : undefined };
  });
}

/** No user prompt is sent: the stream control handshake returns the command catalog. */
async function claudeSnapshot(command: NativeCommand): Promise<{ commands: any[]; servers: any[] }> {
  const rpc = new NativeRpc(command);
  try {
    return await new Promise((resolve, reject) => {
      let commands: any[] = []; let polls = 0;
      const timer = setTimeout(() => reject(new Error("Claude command discovery timed out.")), 25_000);
      const finish = (servers: any[]) => { clearTimeout(timer); resolve({ commands, servers }); };
      rpc.child.once("error", () => { clearTimeout(timer); reject(new Error("Claude CLI could not start.")); });
      rpc.child.once("exit", () => { clearTimeout(timer); reject(new Error("Claude CLI exited during discovery.")); });
      rpc.onMessage = m => {
        if (m.type !== "control_response") return;
        const response = m.response;
        if (response?.request_id === "luma_extensions") {
          if (response.subtype !== "success") { clearTimeout(timer); reject(new Error("Claude rejected command discovery.")); return; }
          const snapshot = response.response || {};
          commands = array(snapshot.commands ?? snapshot.slash_commands).map(c => typeof c === "string" ? { name: c } : c);
          rpc.send({ type: "control_request", request_id: "luma_mcp", request: { subtype: "mcp_status" } });
        } else if (response?.request_id === "luma_mcp") {
          const servers = array(response.response?.mcpServers);
          if (servers.some(s => s.status === "pending") && polls++ < 8) setTimeout(() => rpc.send({ type: "control_request", request_id: "luma_mcp", request: { subtype: "mcp_status" } }), 750);
          else finish(servers);
        }
      };
      rpc.send({ type: "control_request", request_id: "luma_extensions", request: { subtype: "initialize", hooks: {} } });
    });
  } finally { rpc.close(); }
}

export class ExtensionService {
  private cache = new Map<string, ExtensionCatalog>();
  private pending = new Map<string, Promise<ExtensionCatalog>>();
  private oauth = new Map<string, NativeRpc>();
  constructor(private config: Config) {
    try {
      for (const value of array(JSON.parse(fs.readFileSync(config.cacheFile, "utf8")))) {
        if (value?.profile === config.profile(value.runner) && value?.workspace && Array.isArray(value.skills)) this.cache.set(this.key(value.runner, value.workspace), value);
      }
    } catch { /* Catalogs are rebuilt automatically. */ }
  }
  private key(runner: RunRunner, workspace: string): string { return `${runner}:${this.config.profile(runner === "claude" ? "claude" : "codex")}:${path.resolve(workspace)}`; }
  peek(runner: RunRunner, workspace: string): ExtensionCatalog | undefined { return this.cache.get(this.key(runner, workspace)); }
  async get(runner: Runner, workspace: string, force = false, available = false): Promise<ExtensionCatalog> {
    const key = this.key(runner, workspace) + (available ? ":available" : "");
    if (!force && !available) { const cached = this.peek(runner, workspace); if (cached && Date.now() - cached.updatedAt < 60_000) return cached; }
    if (this.pending.has(key)) return this.pending.get(key)!;
    const request = this.load(runner, workspace, available, force).then(catalog => {
      if (!available) {
        this.cache.set(this.key(runner, workspace), catalog);
        if (this.cache.size > 40) this.cache.delete(this.cache.keys().next().value!);
        fs.mkdirSync(path.dirname(this.config.cacheFile), { recursive: true });
        const tmp = `${this.config.cacheFile}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify([...this.cache.values()]), { mode: 0o600 }); fs.renameSync(tmp, this.config.cacheFile);
      }
      return catalog;
    }).finally(() => this.pending.delete(key));
    this.pending.set(key, request); return request;
  }
  private async load(runner: Runner, workspace: string, available: boolean, force: boolean): Promise<ExtensionCatalog> {
    const result: ExtensionCatalog = { runner, host: this.config.host, profile: this.config.profile(runner), workspace,
      skills: [], apps: [], plugins: [], updatedAt: Date.now(), errors: [] };
    const args = ["plugin", "list", "--json", ...(available ? ["--available"] : [])];
    if (runner === "codex") {
      const rpc = new NativeRpc(this.config.command(runner, workspace, ["app-server"]));
      try {
        await rpc.initialize();
        const installedPlugins = rpc.request("plugin/installed", { cwds: [workspace] }, 8000)
          .then(data => {
            if (!Array.isArray(data?.marketplaces)) throw new Error("Invalid installed plugin response");
            if (array(data.marketplaceLoadErrors).length) result.errors.push(message(runner, "some plugin marketplaces"));
            return data;
          })
          .catch(() => jsonCommand(this.config.command(runner, workspace, ["plugin", "list", "--json"]), true, 5000))
          .catch(() => { result.errors.push(message(runner, "plugins")); return undefined; });
        const browsePlugins = available ? jsonCommand(this.config.command(runner, workspace, args), true, 8000)
          .catch(() => { result.errors.push(message(runner, "plugin directory")); return undefined; }) : undefined;

        await Promise.all([
          (async () => {
            const pluginData = await installedPlugins;
            const extraRoots = cachedPluginRoots(pluginData, result.profile);
            if (extraRoots.length) {
              const paths = extraRoots.map(root => root.root);
              try {
                await rpc.request("skills/extraRoots/set", { extraRoots: paths }, 5000);
                result.extraSkillRoots = paths;
              } catch { result.errors.push(message(runner, "plugin skills")); }
            }
            const data = await rpc.request("skills/list", { cwds: [workspace], forceReload: true }, 8000);
            for (const row of array(data?.data)) {
              for (const entry of array(row.skills)) {
                const owner = extraRoots.find(root => text(entry.path).startsWith(root.root + path.sep));
                const name = text(entry.name);
                const item = skill(runner, owner ? {
                  ...entry, name: name.startsWith(`${owner.name}:`) ? name : `${owner.name}:${name}`, pluginId: owner.pluginId,
                } : entry);
                if (item) result.skills.push(item);
              }
              if (array(row.errors).length) result.errors.push("Some Codex skill files could not load. Check their SKILL.md metadata.");
            }
          })().catch(() => result.errors.push(message(runner, "skills"))),
          (async () => {
            const installed = await installedPlugins;
            const directory = await browsePlugins;
            const rows = [...parsePlugins(directory, runner), ...parsePlugins(installed, runner)];
            result.plugins = [...new Map(rows.map(plugin => [plugin.id, plugin])).values()];
          })(),
          this.loadCodexApps(rpc, force, result),
        ]);
      } catch { result.errors.push(message(runner, "extensions")); } finally { rpc.close(); }
    } else {
      const plugins = jsonCommand(this.config.command(runner, workspace, args))
        .then(data => { result.plugins = parsePlugins(data, runner); })
        .catch(() => result.errors.push(message(runner, "plugins")));
      try {
        const data = await claudeSnapshot(this.config.command(runner, workspace, ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--no-session-persistence", "--settings", '{"disableAllHooks":true}']));
        result.skills = data.commands.filter(c => text(c?.name)).map(c => {
          const name = c.name.replace(/^\//, ""); const ref = `command://${encodeURIComponent(name)}`;
          return { id: extensionId(ref), path: ref, name, description: text(c.description), command: `/${name}`, kind: "command", enabled: true, callable: true, source: name.includes(":") ? "Plugin command" : "Claude", scope: "session", runner };
        });
        result.apps = parseApps(data.servers, runner);
      } catch { result.errors.push(message(runner, "commands and apps")); }
      await plugins;
    }
    result.updatedAt = Date.now();
    return result;
  }
  private async loadCodexApps(rpc: NativeRpc, force: boolean, result: ExtensionCatalog): Promise<void> {
    const installed = rpc.request("app/installed", { forceRefresh: force }, 5000)
      .catch(() => force ? rpc.request("app/installed", { forceRefresh: false }, 3000) : undefined)
      .catch(() => undefined);
    const mcp = rpc.request("mcpServerStatus/list", { limit: 100, detail: "toolsAndAuthOnly" }, 5000).then(data =>
      parseApps(array(data?.data).map(server => ({
        ...server, status: server.runtimeStatus || (server.authStatus === "notLoggedIn" ? "needs-auth" : Object.keys(server.tools || {}).length ? "connected" : "configured"),
      })), "codex"),
    ).catch(async () => {
      const servers = await jsonCommand(this.config.command("codex", result.workspace, ["mcp", "list", "--json"]), true, 3000);
      return parseApps(array(servers).map(server => ({
        name: server.name,
        status: server.enabled === false ? "disabled" : server.auth_status === "not_logged_in" ? "needs-auth" : "configured",
      })), "codex");
    }).catch(() => {
      result.errors.push(message("codex", "MCP servers"));
      return [];
    });

    // The installed snapshot is local. The remote directory is only needed for
    // an explicit refresh or if this CLI cannot provide installed apps.
    const snapshot = await installed;
    const byPath = new Map<string, SkillListItem>();
    if (force || !Array.isArray(snapshot?.apps)) {
      try {
        let cursor: string | null = null;
        const cursors = new Set<string>();
        for (let page = 0; page < 20; page++) {
          const data = await rpc.request("app/list", { cursor, limit: 100, forceRefetch: false }, 5000);
          for (const app of parseApps(data, "codex")) byPath.set(app.path, app);
          cursor = data.nextCursor;
          if (!cursor || cursors.has(cursor)) break;
          cursors.add(cursor);
        }
      } catch {
        if (!Array.isArray(snapshot?.apps)) result.errors.push(message("codex", "apps"));
      }
    }
    for (const app of parseApps(snapshot, "codex")) {
      const directoryEntry = byPath.get(app.path);
      byPath.set(app.path, { ...directoryEntry, ...app, connectionUrl: app.connectionUrl || directoryEntry?.connectionUrl });
    }
    result.apps = [...await mcp, ...byPath.values()];
  }
  async action(runner: Runner, workspace: string, action: string, id: string): Promise<void | { url: string }> {
    const catalog = await this.get(runner, workspace);
    const plugin = catalog.plugins.find(p => p.id === id);
    const item = [...catalog.skills, ...catalog.apps].find(p => p.id === id);
    if (action === "install-skill") {
      const source = fs.realpathSync(id);
      const name = path.basename(source);
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,100}$/.test(name) || !fs.statSync(path.join(source, "SKILL.md")).isFile()) throw new Error("Choose a skill folder containing SKILL.md.");
      const target = path.join(this.config.profile(runner), "skills", name);
      if (fs.existsSync(target)) throw new Error("A skill with this folder name is already installed.");
      const check = (directory: string) => {
        for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
          const file = path.join(directory, entry.name); const actual = fs.realpathSync(file);
          if (!actual.startsWith(source + path.sep)) throw new Error("The skill contains a link outside its folder.");
          if (entry.isDirectory()) check(file);
          else if (!entry.isFile()) throw new Error("Skill folders must contain regular files and folders.");
        }
      };
      check(source); fs.mkdirSync(path.dirname(target), { recursive: true }); fs.cpSync(source, target, { recursive: true, errorOnExist: true, force: false });
    } else if (action === "marketplace-add") {
      if (!(id.startsWith("https://") || path.isAbsolute(id)) || id.length > 1000) throw new Error("Enter an HTTPS repository URL or an absolute marketplace folder path.");
      if (id.startsWith("https://")) { const url = new URL(id); if (url.username || url.password) throw new Error("Use a repository URL without embedded credentials."); }
      await jsonCommand(this.config.command(runner, workspace, ["plugin", "marketplace", "add", id, "--json"], true), false);
    } else if (["install", "remove", "update", "enable", "disable"].includes(action)) {
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_.:@/-]{0,240}$/.test(id)) throw new Error("Use a plugin name such as name@marketplace.");
      if (action !== "install" && !plugin?.installed) throw new Error("This plugin is not installed in this runner profile.");
      if (runner === "claude") {
        await jsonCommand(this.config.command(runner, workspace, ["plugin", action === "remove" ? "uninstall" : action, id, ...(action === "install" || action === "remove" ? ["--json"] : [])], true), false);
      } else if (action === "install" || action === "remove") {
        await jsonCommand(this.config.command(runner, workspace, ["plugin", action === "install" ? "add" : "remove", id, "--json"], true));
      } else if (action === "update") {
        if (plugin?.marketplace) await jsonCommand(this.config.command(runner, workspace, ["plugin", "marketplace", "upgrade", plugin.marketplace, "--json"], true), false);
        await jsonCommand(this.config.command(runner, workspace, ["plugin", "add", id, "--json"], true), false);
      } else {
        await this.codexRequest(workspace, "config/value/write", { keyPath: `plugins.${JSON.stringify(id)}.enabled`, value: action === "enable", mergeStrategy: "replace" });
      }
    } else if (action === "skill-enable" || action === "skill-disable") {
      if (runner !== "codex" || !item || item.kind !== "skill") throw new Error("This runner manages this skill through its native settings.");
      await this.codexRequest(workspace, "skills/config/write", { path: item.path, enabled: action === "skill-enable" });
    } else if (action === "connect") {
      if (!item || item.kind !== "app") throw new Error("This app is not in the current catalog.");
      if (item.connectionUrl) return { url: item.connectionUrl };
      if (runner === "claude") return { url: "https://claude.ai/customize/connectors" };
      if (!item.path.startsWith("mcp://")) return { url: "https://chatgpt.com/apps" };
      const key = `${runner}:${workspace}:${id}`;
      this.oauth.get(key)?.close();
      const rpc = new NativeRpc(this.config.command("codex", workspace, ["app-server"], true));
      this.oauth.set(key, rpc);
      const finish = () => { if (this.oauth.get(key) === rpc) this.oauth.delete(key); this.cache.delete(this.key(runner, workspace)); rpc.close(); };
      const timer = setTimeout(finish, 300_000).unref();
      rpc.onMessage = m => { if (m.method === "mcpServer/oauthLogin/completed") { clearTimeout(timer); finish(); } };
      try {
        await rpc.initialize();
        const response = await rpc.request("mcpServer/oauth/login", { name: decodeURIComponent(item.path.slice(6)) });
        if (!/^https?:\/\//.test(response?.authorizationUrl)) throw new Error("This connection did not return an authorization URL.");
        return { url: response.authorizationUrl };
      } catch (error) { clearTimeout(timer); finish(); throw error; }
    } else if (action === "app-enable" || action === "app-disable") {
      if (runner !== "codex" || !item?.path.startsWith("app://")) throw new Error("Manage this connection through its native account settings.");
      await this.codexRequest(workspace, "config/value/write", { keyPath: `apps.${JSON.stringify(item.path.slice(6))}.enabled`, value: action === "app-enable", mergeStrategy: "replace" });
    } else throw new Error("Unsupported extension action.");
    this.cache.delete(this.key(runner, workspace));
  }
  private async codexRequest(workspace: string, method: string, params: unknown): Promise<any> {
    const rpc = new NativeRpc(this.config.command("codex", workspace, ["app-server"], true));
    try { await rpc.initialize(); return await rpc.request(method, params); } finally { rpc.close(); }
  }
}
