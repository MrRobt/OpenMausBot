/**
 * agents-turn.ts —— 决定「这一回合向 agents 服务器暴露哪些工具/能力」的规则层。
 *
 * <p><b>关键设计（理解全文的钥匙）：prompt 缓存稳定性优先。</b>
 * 模型供应商会按 prompt 前缀缓存计费，而工具定义排在 prompt 最前面。
 * 如果工具列表在两轮对话之间因"这一轮别人刚好没权限"而增删，整个对话都会按未缓存价重算。
 * 所以本文件的约定是：
 * <ul>
 *   <li>发哪些工具，只看 <b>conversation 级事实</b>（谁、在哪个线程、是否群聊、主机能力开关），
 *       这些事实只在用户改设置时变化，不会因"这一轮"而变；</li>
 *   <li>某一轮"其实不该用某工具"时，<b>不删工具</b>，而是等它真调用时再给出拒绝文案
 *       （见 {@link computerPickRefusal} / {@link roomSkillsRefusal}），
 *       由 harness 凭 {@link AgentsTurn} 里的 bearer 校验。</li>
 * </ul>
 * 改这个文件前先想清楚：你的改动会不会让同一会话两轮之间的工具清单抖动？会，就是 bug。
 */
import { AGENTS_PROXY_ENV } from "./agents-bridge-switch.ts";
import { roleToolEnv } from "./chief-level.ts";
import { TOOLS_OFF_ENV } from "../shared/tool-groups.ts";

/** 会话级（而非回合级）的事实：它们决定 agents 工具清单。用户改设置会变，单轮对话不会变。 */
export interface AgentsConversation {
  threadId: string;
  bot: NonNullable<Parameters<typeof roleToolEnv>[0]> & { id: string; computer?: string; memoryEnabled?: boolean; xResearch?: boolean; toolsOff?: readonly string[] };
  /** A room's thread: rooms refuse widgets, pages and a computer pick. */
  room: boolean;
  /** The bot works on its team's cloud computer, so it has no computer of its own to pick. */
  teamComputer: boolean;
  /** Only bots or automation drive it (`botDrivenConversation`): no turn in it is a person's own message to pick a computer for. */
  botDriven?: boolean;
  /** `x`: a research credential is held (a treg key or a plan's); `research`: research works for it too; `appHosting`:
   * the plan's included app hosting reaches this server. */
  host: { skillAuthoring: boolean; skillBurger?: boolean; sharedComputers: boolean; cloudHome: boolean; team: boolean; voiceNotes: boolean; x: boolean; research: boolean; imageGeneration: boolean; meetings?: boolean; appHosting?: boolean; localVm: boolean; board?: boolean };
}

/** 回合级权限凭据：由服务端签发、随 bearer 交给 harness，harness 在每次工具调用时核验。 */
export interface AgentsTurn {
  generation: string;
  depth: number;
  /** In a room only the first answer to a person's message, and each bot that answer @mentions, may list or write skills. */
  skillAuthoring: boolean;
  roomHandoffId?: string;
  deliversSavedFiles?: boolean;
}

// 布尔 → "1"/"0"：环境变量只能是字符串，统一用 flag() 避免 true/false 字面量不一致。
const flag = (on: boolean) => (on ? "1" : "0");

/**
 * 把"会话级事实 + 回合级权限"编码成一组环境变量，交给子进程里的 harness/agents 服务器。
 *
 * <p>设计注意：
 * <ul>
 *   <li>这里的环境变量**只依赖 conversation 与 turn**，确保同一会话多轮导出的值稳定；</li>
 *   <li>{@code OMB_COMMS_TOKEN} 由 {@code bearer(turn)} 动态生成，把回合级权限绑定到令牌上；</li>
 *   <li>{@code OMB_COMPUTER_SELECTION} 综合四个条件（非群聊、未关闭电脑、非团队共用电脑、非 bot 驱动），
 *       决定是否允许"选择电脑"；</li>
 *   <li>{@code OMB_X_RESEARCH} / {@code OMB_RESEARCH} 叠加了 bot 自身的 {@code xResearch} 开关。</li>
 * </ul>
 */
export function agentsServerEnv(conversation: AgentsConversation, turn: AgentsTurn, bearer: (turn: AgentsTurn) => string, harnessUrl: string): Record<string, string> {
  const { bot, host } = conversation;
  return {
    ...AGENTS_PROXY_ENV,
    OMB_HARNESS_URL: harnessUrl,
    OMB_BOT_ID: bot.id,
    OMB_THREAD_ID: conversation.threadId,
    OMB_COMMS_TOKEN: bearer(turn),
    OMB_SKILL_AUTHORING_ENABLED: flag(host.skillAuthoring),
    OMB_SKILL_BURGER: flag(host.skillBurger !== false),
    OMB_MEMORY_ENABLED: flag(bot.memoryEnabled !== false),
    OMB_SHARED_COMPUTERS_ENABLED: flag(host.sharedComputers),
    OMB_CLOUD_HOME: flag(host.cloudHome), OMB_TEAM_PEOPLE: flag(host.team), OMB_TEAM_BOARD: flag(host.board === true), OMB_ROOM: flag(conversation.room),
    OMB_VOICE_NOTES: flag(host.voiceNotes),
    OMB_X_RESEARCH: flag(host.x && bot.xResearch !== false),
    OMB_RESEARCH: flag(host.x && host.research && bot.xResearch !== false),
    ...roleToolEnv(bot),
    OMB_IMAGE_GENERATION: flag(host.imageGeneration),
    OMB_MEETINGS: flag(host.meetings === true && !conversation.room),
    OMB_APP_HOSTING: flag(host.appHosting === true),
    OMB_COMPUTER_SELECTION: flag(!conversation.room && bot.computer !== "off" && !conversation.teamComputer && !conversation.botDriven),
    OMB_LOCAL_VM: flag(host.localVm),
    [TOOLS_OFF_ENV]: (bot.toolsOff ?? []).join(","),
  };
}

/** 判断这个会话是否由"非人"发起（Bot 自己开线程 / Bot API / 定时任务）：这类会话没有"人选电脑"的回合。 */
export function botDrivenConversation(task: { openedBy?: unknown; botApi?: boolean; routineRunId?: string } | undefined): boolean {
  return Boolean(task && (task.openedBy || task.botApi || task.routineRunId));
}

/** 这一回合的发起来源；拒绝文案会按它区分措辞（如"这是定时任务"而不是"这是你发的消息"）。 */
export type TurnKind = "person" | "routine" | "webhook" | "api" | "handoff" | "continuation";

/**
 * 从 turn 的多个可选标记推断发起来源。
 * 判断顺序即优先级：webhook/api > 自动化(routine) > 委派(handoff) > 续跑(continuation) > person。
 * 注意：自动化来源只要不是 webhook/api 且非空，都算 routine。
 */
export function directTurnKind(turn: {
  automationSource?: string; commsDepth?: number; coordination?: unknown; peerAsk?: unknown;
  cardContinuation?: boolean; computerSelectionContinuation?: boolean; unattended?: boolean; compactOnly?: boolean;
}): TurnKind {
  if (turn.automationSource === "webhook") return "webhook";
  if (turn.automationSource === "api") return "api";
  if (turn.automationSource !== undefined) return "routine";
  if (turn.commsDepth || turn.coordination || turn.peerAsk) return "handoff";
  if (turn.cardContinuation || turn.computerSelectionContinuation || turn.unattended || turn.compactOnly) return "continuation";
  return "person";
}

const THIS_TURN: Record<Exclude<TurnKind, "person">, string> = {
  routine: "This turn is a routine run",
  webhook: "This turn was started by a webhook",
  api: "This turn came in through the Bot API",
  handoff: "This turn is a teammate's hand-off",
  continuation: "This turn continues earlier work",
};

export const COMPUTER_OFF_REFUSAL = "This bot's Works on setting is Off, so it has no computer to pick. Work without one, or ask the person to choose a place in this bot's settings.";

/** select_computer on a turn that may not pick, `kind` being what started it. */
export function computerPickRefusal(kind: TurnKind | undefined): string {
  if (kind === undefined || kind === "person") return "Picking a computer works only once per request, on a person's own message. Carry on with the computer already in use.";
  return `Picking a computer works only on a person's own message. ${THIS_TURN[kind]}, so carry on with the computer already in use.`;
}

/** skills_list or skill_manage on a room turn that is neither the first answer to a person's message nor a bot it @mentioned. */
export function roomSkillsRefusal(handoff: boolean): string {
  return `In a room, only the first bot answering a person's message, and a bot it @mentions in that answer, can list or write skills. ${handoff ? THIS_TURN.handoff : "This turn is a follow-up"}, so carry on without changing skills.`;
}

/**
 * 哪些 bot 还能改技能（room 场景的"技能写权限"分配）。
 *
 * <p>这里实现了一条产品规则：在群聊里，只有"首次回答某人消息的那个 bot"（hop=0，且只给一次）
 * 以及它在回答里 @mention 的 bot（每个只给一次）可以 list/write 技能。详见下列函数：
 * <ul>
 *   <li>{@link roomTurnMayWriteSkills}：查这个 bot 当前这一跳是否仍有写权限；</li>
 *   <li>{@link roomSkillsTurn}：把"是否能写/是否要分享/是否要占用 claim"一次算清；</li>
 *   <li>{@link handRoomSkills}：首次回答 @mention 他人时发 share，并返回一个撤销函数（回答结束后收回未用份额）；</li>
 *   <li>{@link takeRoomSkills}：回合真正开始时消费份额；未成功执行则归还，避免永久占用。</li>
 * </ul>
 */
export interface RoomSkillsClaim {
  claimed: boolean;
  mentioned?: Set<string>;
}

export function roomTurnMayWriteSkills(claim: RoomSkillsClaim, hop: number, botId: string): boolean {
  return hop === 0 ? !claim.claimed : claim.mentioned?.has(botId) === true;
}

/** What one room turn may do with skills: `writes` its own (it may, and its engine can), `hands` a share to each bot it
 * @mentions (the first answer to a person's message, even when its own engine can't write skills), and `claims` its turn: it takes the claim once
 * set up, and gives it back if it never ran, whenever it writes or hands, so no later first answer can hand shares again. */
export function roomSkillsTurn(claim: RoomSkillsClaim, hop: number, botId: string, { allowed, canWrite, personStarted }: { allowed: boolean; canWrite: boolean; personStarted: boolean }): { writes: boolean; hands: boolean; claims: boolean } {
  const may = allowed && roomTurnMayWriteSkills(claim, hop, botId);
  const writes = may && canWrite, hands = may && hop === 0 && personStarted;
  return { writes, hands, claims: writes || hands };
}

/** The first answer, holding the claim, @mentions `botIds`: each may change its own skills once on this message. Returns what
 * withdraws the shares still unused, for when that answer's mentions are done, so no later answer's mention can use them. */
export function handRoomSkills(claim: RoomSkillsClaim, botIds: readonly string[]): () => void {
  for (const botId of botIds) (claim.mentioned ??= new Set()).add(botId);
  return () => { for (const botId of botIds) claim.mentioned?.delete(botId); };
}

/** A turn that may write skills takes its share once its setup succeeded (`taken`), or gives it back when it never ran. */
export function takeRoomSkills(claim: RoomSkillsClaim, hop: number, botId: string, taken: boolean): void {
  if (hop === 0) claim.claimed = taken;
  else if (taken) claim.mentioned?.delete(botId);
  else handRoomSkills(claim, [botId]);
}
