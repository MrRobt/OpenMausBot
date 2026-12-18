// Purity is the contract: no IO, no store reads, no adapter calls. Callers gather state, call admit(), and apply the decision.

/**
 * admission.ts —— OpenMausBot 的「入队准入决策」纯函数模块。
 *
 * <p>核心契约（写代码前务必记住）：**纯函数、零副作用**——不读磁盘、不查数据库、
 * 不调模型/适配器。调用方先收集状态（AdmissionState）与消息属性（AdmissionMessage），
 * 调用 {@link admit} 拿决策（steer / queue / start / refuse），再自己执行。
 * 这样可以把"该不该开始/插话/排队"的策略完整地放在一个文件里做穷举单测。
 *
 * <p>返回的四种动作：
 * <ul>
 *   <li>{@code start}：立刻开一轮新的模型回合；</li>
 *   <li>{@code steer}：把这条消息注入正在运行的回合（引导模型改变当前行为）；</li>
 *   <li>{@code queue}：排队等待（可带阻塞原因 reason / blockedBy）；</li>
 *   <li>{@code refuse}：明确拒绝（用于对外契约 guarded、无人值守 unattended、同伴 peer 等场景）。</li>
 * </ul>
 *
 * <p>为什么要有这么多 surface（入口场景）：同一个 Bot 可能被"人对人聊天、群聊房间、
 * 定时任务、Webhook、Bot API、同伴委派"等多种方式唤起，它们的排队/拒绝语义完全不同，
 * 不能用同一套规则，所以按 surface 分派。
 */

import type { FollowUp } from "../shared/follow-up.ts";

/** 发起一次消息的入口场景；每种场景对应一套独立的准入规则。 */
export type AdmissionSurface =
  | "direct-busy" // 1:1 send to a thread whose turn is live: steer-first
  | "direct" // 1:1 send on a settled thread: start now or park
  | "room" // room send while the channel works: always queue
  | "room-steer" // manual steer of a queued room message: head only
  | "guarded" // guarded external send: refuse when anything is busy
  | "unattended" // routines/webhooks: busy means a missed run
  | "peer" // delegations and resume drains: slot-aware admission
  | "opened-thread" // a bot's self-opened thread: queue behind a slot
  | "incident"; // a report to the Chief's incidents thread: never refused

/** 排队/拒绝时给出的原因码，供前端与日志展示。 */
export type AdmissionQueueReason = "capacity" | "group-turn";

export type AdmissionRefusalCode = "guarded_busy" | "queue-head-only" | "busy" | "missing";

export const DRAIN_COALESCE_WINDOW_MS = 120_000;

/** Room turns read only the room-context window's last N messages, so a bigger group would append lines the responder never sees. */
export const DRAIN_COALESCE_MAX_ITEMS = 30;

/** The first item always drains, so an empty identity never strands a queue. */
/**
 * 合并"队列头部可被一起排空"的消息。
 *
 * <p>规则：永远至少排出第一条（避免队列被一个空 identity 卡死）；
 * 后续消息只有在 identity 相同、且与前一条的入队时间差落在
 * {@link DRAIN_COALESCE_WINDOW_MS} 窗口内（且时间不倒退）时才并入；遇到第一条不满足即停止。
 * 这样既能把短时间内连续发的同一话题合并处理，又不会把很久以前的消息误合并。
 *
 * @param maxItems 可选上限；例如群聊里受 room-context 窗口限制最多合并 30 条
 */
export function drainCoalesceHead<T>(
  items: readonly T[],
  identityOf: (item: T) => string,
  queuedAtOf: (item: T) => number,
  maxItems?: number,
): T[] {
  const head: T[] = [];
  let previousIdentity: string | undefined;
  let previousAt: number | undefined;
  for (const item of items) {
    if (maxItems !== undefined && head.length >= maxItems) break;
    const identity = identityOf(item);
    const at = queuedAtOf(item);
    // gap 负数（时钟回拨/乱序）视为不满足合并条件
    const gap = at - (previousAt ?? at);
    if (head.length === 0 || (identity === previousIdentity && gap >= 0 && gap <= DRAIN_COALESCE_WINDOW_MS)) {
      head.push(item);
    } else {
      break;
    }
    previousIdentity = identity;
    previousAt = at;
  }
  return head;
}

/**
 * 一条待准入消息的属性（由调用方从消息体/引擎能力/用户所选补全）。
 * 全部可选：缺省值按"最保守"的方向解释（例如 engineCanSteer 缺省视为不能 steer）。
 */
export interface AdmissionMessage {
  carriesImages?: boolean;
  engineCanSteerImages?: boolean;
  /** Steering into a turn waiting on a person's surface choice would race the choice. */
  pendingComputerSelection?: boolean;
  engineCanSteer?: boolean;
  /** What the person chose for a message sent while the turn runs; absent means steer where the turn can take it. */
  followUp?: FollowUp;
  /** Room queues drain one item per turn, so only the head may jump into the live speaker's turn. */
  isQueueHead?: boolean;
  speakerPresent?: boolean;
  /** A room line meant for another bot never folds into the speaker's turn. */
  speakerAddressed?: boolean;
}

/**
 * 当前运行态快照（由调用方在调用 admit 前一次性收集，admit 本身不查任何状态）。
 * 不同 surface 只读取其中部分字段；field 的注释写明它对应的业务含义。
 */
export interface AdmissionState {
  botPresent?: boolean;
  /** Broader than threadBusy: guarded sends refuse on it, ordinary sends do not. */
  botBusy?: boolean;
  threadBusy?: boolean;
  atCapacity?: boolean;
  groupTurn?: boolean;
  parksBehindCoordination?: boolean;
  roomWorking?: boolean;
  threadWorking?: boolean;
}

/** 四种准入动作及各自附带的元信息（排队原因、被什么阻塞、用户显式选择）。 */
export type AdmissionSteerBlock = "images" | "addressee";

export type AdmissionDecision =
  | { action: "steer" }
  | { action: "queue"; reason?: AdmissionQueueReason; blockedBy?: AdmissionSteerBlock; chose?: Exclude<FollowUp, "steer"> }
  | { action: "start" }
  | { action: "refuse"; code: AdmissionRefusalCode };

function imagesBlockSteer(message: AdmissionMessage): boolean {
  return message.carriesImages === true && message.engineCanSteerImages !== true;
}

/** Whether a live room turn holds this work back. A person's own send (sent now, or queued earlier) waits only for a
 * room turn on its own thread; every other kind of work waits for any room turn of the bot. */
export function roomTurnHolds(roomTurn: { threadId: string } | null | undefined, threadId: string, personSend: boolean): boolean {
  return Boolean(roomTurn) && (!personSend || roomTurn!.threadId === threadId);
}

/**
 * 准入决策主函数：根据"入口场景 + 消息属性 + 当前运行态"返回唯一动作。
 *
 * <p>读法建议：先看 surface 分派，再对照每个 case 里的 if 顺序——
 * **判断顺序本身就是优先级**（如 direct 里 capacity 优先于 group-turn，
 * direct-busy 里 restart 优先于一切）。调整顺序会改变产品行为，务必同步改测试。
 */
export function admit(
  surface: AdmissionSurface,
  message: AdmissionMessage = {},
  state: AdmissionState = {},
): AdmissionDecision {
  switch (surface) {
    // 人对人（1:1）且目标线程已有回合在跑：优先"插话(steer)"，不能插则排队
    case "direct-busy": {
      // Restart waits for the Stop it asks for. A chosen queue counts only where the turn could take steering: one that
      // cannot queues anyway, as it always has (person-first may still stop it for the person's message).
      if (message.followUp === "restart") return { action: "queue", chose: "restart" };
      if (message.engineCanSteer === true && message.followUp === "queue") return { action: "queue", chose: "queue" };
      if (message.engineCanSteer !== true || message.pendingComputerSelection) return { action: "queue" };
      if (imagesBlockSteer(message)) return { action: "queue", blockedBy: "images" };
      return { action: "steer" };
    }
    // 1:1 且线程空闲：只要还有容量就立刻开始，否则排队并标明原因（容量优先于群聊回合）
    case "direct": {
      // groupTurn here is roomTurnHolds(): a room turn on another thread does not hold a person's own thread.
      if (state.atCapacity || state.threadBusy || state.groupTurn || state.parksBehindCoordination) {
        // Capacity outranks a room turn in the receipt because the person can fix it.
        const reason = state.atCapacity ? "capacity" : state.groupTurn ? "group-turn" : undefined;
        return { action: "queue", reason };
      }
      return { action: "start" };
    }
    // 群聊房间：有人在跑就一律排队（不做 steer，避免多人对话互相打断）
    case "room":
      return (state.threadWorking ?? state.roomWorking) ? { action: "queue" } : { action: "start" };
    // 手动把排队中的群聊消息"插"进当前发言者的回合：只允许队首、且当前必须有人在说
    case "room-steer": {
      if (!message.speakerPresent || message.engineCanSteer !== true) {
        return { action: "queue" };
      }
      if (message.speakerAddressed === false) return { action: "queue", blockedBy: "addressee" };
      if (imagesBlockSteer(message)) return { action: "queue", blockedBy: "images" };
      if (!message.isQueueHead) {
        return { action: "refuse", code: "queue-head-only" };
      }
      return { action: "steer" };
    }
    // 受保护的外部发送（对外契约）：忙就拒绝，绝不排队/插话/带过期权限启动
    case "guarded": {
      // A guarded send is an external contract: never queued, never steered, never started under stale permissions.
      if (state.botBusy || state.threadBusy || state.atCapacity || state.parksBehindCoordination || state.groupTurn) {
        return { action: "refuse", code: "guarded_busy" };
      }
      return { action: "start" };
    }
    // 无人值守（定时任务/Webhook）：忙等于这次运行被错过，直接拒绝并返回原因
    case "unattended": {
      if (state.botPresent === false) return { action: "refuse", code: "missing" };
      if (state.atCapacity || state.groupTurn) return { action: "refuse", code: "busy" };
      return { action: "start" };
    }
    // 同伴委派/恢复排空：按槽位（slot）判定，忙则拒绝
    case "peer": {
      if (state.threadBusy || state.atCapacity || state.groupTurn) return { action: "refuse", code: "busy" };
      return { action: "start" };
    }
    // Bot 自己新开的线程：容量不足/群聊回合时排队，否则立即开始
    case "opened-thread": {
      if (state.atCapacity || state.groupTurn) {
        return { action: "queue", reason: state.atCapacity ? "capacity" : "group-turn" };
      }
      return { action: "start" };
    }
    // 事故上报（Chief 的 incidents 线程）：永不拒绝（拒了等于丢报告）、不插话，必要时排队
    case "incident": {
      // Never refused (a refused report is a lost one), never parked behind handed-on work, never steered.
      if (state.atCapacity || state.threadBusy || state.groupTurn) {
        return { action: "queue", reason: state.atCapacity ? "capacity" : state.groupTurn ? "group-turn" : undefined };
      }
      return { action: "start" };
    }
  }
}
