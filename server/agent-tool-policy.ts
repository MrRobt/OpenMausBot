/**
 * agent-tool-policy.ts —— 内置 agents MCP 的「只读工具」白名单。
 *
 * <p><b>为什么必须是显式白名单，而不是按命名/注解推断</b>：
 * MCP 工具来自第三方或内置扩展，名称里带 "list_"、注解里带 readOnlyHint 都可能是伪造的。
 * 若按前缀或注解授予只读权限，一个恶意的第三方工具只要叫 list_xxx 就能拿到本地读取能力。
 * 因此只有本文件中人工审查过的名字才被认作只读；
 * 且即便在列表里，涉及会话记忆的工具仍保留"仅本 bot 范围"的自身约束（见注释）。

 * <p>被 {@link isReadOnlyAgentTool} 判为 true 的工具，会被 {@link agentToolAnnotations}
 * 标注为 MCP 的只读注解（readOnlyHint=true 等），前端/客户端可据此弱化审批提示。
 * 改动此集合视为安全变更，必须走代码审查。
 */

/** 已审查的只读本地工具名集合（冻结的语义：只能增删经审查的项，不能改成动态判断）。 */
export const READ_ONLY_AGENT_TOOL_NAMES: ReadonlySet<string> = new Set([
  "list_bots",
  "list_team_setup",
  "list_models",
  "list_shared_computers",
  "list_rooms",
  "list_threads",
  "assignment_status",
  "session_search",
  "tool_result_read",
  "trigger_info",
  "list_waits",
  "skills_list",
  "list_unread_notifications",
  "usage_limits",
  "what_changed",
  "board_list",
]);

/** 只读工具的统一 MCP 注解；冻结对象防止调用方误改。 */
export const READ_ONLY_ANNOTATIONS = Object.freeze({
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const);

/** 工具是否属于已审查的只读集合（O(1) 查表）。 */
export function isReadOnlyAgentTool(name: string): boolean {
  return READ_ONLY_AGENT_TOOL_NAMES.has(name);
}

/**
 * 返回该工具应携带的 MCP 注解；非只读工具返回 undefined（不添加任何注解，让客户端按最保守处理）。
 */
export function agentToolAnnotations(name: string): typeof READ_ONLY_ANNOTATIONS | undefined {
  return isReadOnlyAgentTool(name) ? READ_ONLY_ANNOTATIONS : undefined;
}
