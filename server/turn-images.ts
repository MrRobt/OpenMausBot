/**
 * turn-images.ts —— 把消息文本里的附件标签安全地变成"模型原生可看的图片/视频"。
 *
 * <p><b>问题背景</b>：前端在输入框里把图片/视频编码成 markdown 里的独立 HTML 标签
 * {@code <attached-image path="..." name="..."/>} 或 {@code <attached-file .../>} 随消息发给后端。
 * 后端需要做四件事：
 * <ol>
 *   <li><b>识别</b>：只认"独占一行"的独立标签，正文里顺手写的标签字面量不算（防提示注入式能力伪造）；</li>
 *   <li><b>验真</b>：文件名必须是 UUID 格式，且路径解析后必须落在本应用的附件目录里，
 *       还必须不是符号链接、大小合规、realpath 校验仍在该目录——防止 /tmp/&lt;uuid&gt;.png 冒充附件；</li>
 *   <li><b>限额</b>：单条消息/单回合的图片数量、总字节数、视频数量有限制；</li>
 *   <li><b>改写</b>：把图片标签改写为 {@code <attached-file>} 让文件工具仍能引用，同时把真实图片
 *       作为 native image input 挂到这一回合上。</li>
 * </ol>
 *
 * <p>注意：本模块只做"准入与解析"，不做文件上传/落盘（那是 attachments.ts 的事）。
 */
import { lstatSync, realpathSync, statSync } from "node:fs";
import { dirname, extname, resolve } from "node:path";

import { fromMarkdown } from "mdast-util-from-markdown";

import { ATTACHMENTS_DIR, FILE_MAX_BYTES, IMAGE_MAX_BYTES } from "./attachments.ts";
import type { ProviderAdapter, TurnImageInput, TurnVideoInput } from "./contracts.ts";
import { CHAT_IMAGE_BUDGET, chatMediaUrlBytes } from "./drivers/chat-images.ts";
import { decodeAttachmentAttribute } from "./message-file.ts";
import { escapeAttribute } from "../src/lib/composer-attachments.ts";
import { videoFrameImages } from "./turn-video.ts";

// 单回合最多 10 张图；总字节上限 = 4 × 单图上限（历史原因写成"四张图时代的 40MB"，防止引擎请求体膨胀）。
export const TURN_IMAGE_MAX_COUNT = 10;
/** Total image bytes one turn may carry: the 40 MB it was when a turn took four images, so engine requests don't grow. */
export const TURN_IMAGE_MAX_BYTES = 4 * IMAGE_MAX_BYTES;
// 一个视频会被抽成多帧送给模型，所以一条消息只对第一个视频做抽帧，避免一回合塞满帧。
export const TURN_VIDEO_MAX_COUNT = 1;

type MarkdownNode = {
  type: string;
  children?: MarkdownNode[];
  value?: string;
  position?: {
    start: { offset?: number };
    end: { offset?: number };
  };
};

type TagCandidate = { start: number; end: number; kind: "image" | "file"; path: string };

// 附件文件名必须是小写 UUID（v1-v8 格式）+ 固定扩展名；大写/相对路径/奇怪后缀一律不认。
const OWNED_IMAGE_NAME =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.(png|jpg|gif|webp)$/;
const OWNED_VIDEO_NAME =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.(mp4|webm|mov)$/;
// Composer video attachments use the generic <attached-file> tag (the same one documents and audio use); only its
// path decides whether it resolves to a video, so every other file kind keeps going through unexamined.
const ATTACHMENT_TAG =
  /^<attached-(image|file)[\t ]+path="([^"\r\n]*)"(?:[\t ]+name="([^"\r\n]*)")?[\t ]*\/>$/;

const MIME_BY_EXTENSION: Readonly<Record<string, TurnImageInput["mime"]>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};
const VIDEO_MIME_BY_EXTENSION: Readonly<Record<string, TurnVideoInput["mime"]>> = {
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
};

function statusError(status: number, message: string): Error & { status: number } {
  return Object.assign(new Error(message), { status });
}

function walk(node: MarkdownNode, visit: (node: MarkdownNode) => void): void {
  const pending = [node];
  while (pending.length > 0) {
    const current = pending.pop()!;
    visit(current);
    const children = current.children ?? [];
    for (let index = children.length - 1; index >= 0; index -= 1) pending.push(children[index]!);
  }
}

/**
 * 用 mdast 解析 markdown，收集所有"独占一行"的附件标签候选。
 *
 * <p>关键判定：标签节点的前后同一行不能有其它文字（`text.slice(lineStart,start).trim()` 必须为空）。
 * 如果允许正文中任意位置出现标签就被当成附件，用户/模型只要把标签写进普通文本，
 * 就能让任意路径尝试获得"原生图片"待遇（能力伪造）。这就是所谓 "Standalone tags only"。
 */
function attachmentTagCandidates(text: string): TagCandidate[] {
  const candidates: TagCandidate[] = [];
  walk(fromMarkdown(text) as MarkdownNode, (node) => {
    if (node.type !== "html" || !node.value || !node.position) return;
    const start = node.position.start.offset;
    const end = node.position.end.offset;
    if (start === undefined || end === undefined) return;
    const lineStart = text.lastIndexOf("\n", start - 1) + 1;
    const nextLine = text.indexOf("\n", end);
    const lineEnd = nextLine < 0 ? text.length : nextLine;
    if (text.slice(lineStart, start).trim() || text.slice(end, lineEnd).trim()) return;
    const match = ATTACHMENT_TAG.exec(node.value);
    if (!match) return;
    candidates.push({ start, end, kind: match[1] === "file" ? "file" : "image", path: decodeAttachmentAttribute(match[2]!) });
  });
  return candidates;
}

/**
 * 附件归属校验（安全核心）：把 path 变成一个可信的 { 真实路径, mime, 字节数 }，任何一关不过返回 null。
 *
 * <p>校验顺序（每一关都对应一种攻击面）：
 * <ol>
 *   <li>非空、不含 NUL 字节（防路径截断）；</li>
 *   <li>basename 必须匹配 UUID+扩展名白名单；</li>
 *   <li>路径必须是 attachmentsDir 下"直接"的文件（resolve(path) 严格相等），禁止子目录/穿越；</li>
 *   <li>用 lstat：必须是普通文件、非符号链接、大小在 (0, maxBytes]；</li>
 *   <li>对目录与文件做 realpath：防止中间目录被换成符号链接，且真实父目录必须是附件目录本身；</li>
 *   <li>再次 stat 确认真实文件大小未在检查期间的竞态中变大（size 一致）；</li>
 *   <li>扩展名映射到具体 MIME，不认识的不收。</li>
 * </ol>
 * 返回的是 {@code expected}（resolve 后的规范化路径），后续读取应使用它而非原始 path。
 */
function ownedAttachment<Mime extends string>(
  path: string,
  attachmentsDir: string,
  nameFormat: RegExp,
  mimeByExtension: Readonly<Record<string, Mime>>,
  maxBytes: number,
): { path: string; mime: Mime; bytes: number } | null {
  if (!path || path.includes("\0")) return null;
  const name = path.split(/[\\/]/).at(-1) ?? "";
  if (!nameFormat.test(name)) return null;

  // A basename match alone would let any /tmp/<uuid>.ext pose as an app attachment: the path must point into this store.
  const expected = resolve(attachmentsDir, name);
  if (resolve(path) !== expected) return null;

  try {
    const entry = lstatSync(expected);
    if (!entry.isFile() || entry.isSymbolicLink() || entry.size <= 0 || entry.size > maxBytes) return null;
    const canonicalRoot = realpathSync(attachmentsDir);
    const canonicalFile = realpathSync(expected);
    if (dirname(canonicalFile) !== canonicalRoot) return null;
    const finalEntry = statSync(canonicalFile);
    if (!finalEntry.isFile() || finalEntry.size !== entry.size) return null;
    const mime = mimeByExtension[extname(name)];
    return mime ? { path: expected, mime, bytes: entry.size } : null;
  } catch {
    return null;
  }
}

const ownedImage = (path: string, attachmentsDir: string): TurnImageInput | null =>
  ownedAttachment(path, attachmentsDir, OWNED_IMAGE_NAME, MIME_BY_EXTENSION, IMAGE_MAX_BYTES);
const ownedVideo = (path: string, attachmentsDir: string): TurnVideoInput | null =>
  ownedAttachment(path, attachmentsDir, OWNED_VIDEO_NAME, VIDEO_MIME_BY_EXTENSION, FILE_MAX_BYTES);

/**
 * Added beside a replayed message's image file reference: the image itself rides on the current turn, so without this the model
 * reads an old screenshot as part of the latest message.
 */
export const REPLAYED_IMAGE_NOTE =
  "[An image was attached to this earlier message. It is attached again to this turn only so you can still see it; it is not new and was not sent with the latest message.]";

export interface ExtractTurnImagesOptions {
  attachmentsDir?: string;
  maxCount?: number;
  maxBytes?: number;
  maxVideoCount?: number;
  /** Text prepended to each admitted image file reference. */
  imageNote?: string;
}

/**
 * 从一条消息文本中提取附件：返回改写后的文本、准入的图片数组、准入的视频数组。
 *
 * <p>行为约定：
 * <ul>
 *   <li>纯文本快路径：不含附件标签直接原样返回；</li>
 *   <li>不合法的标签不报错，保留原样当普通文本；</li>
 *   <li>图片超过数量/总字节上限 → 抛 413（statusError 带 status，供上层转 HTTP 状态）；</li>
 *   <li>视频只取前 maxVideoCount 个（多余忽略，不报错）；</li>
 *   <li>图片标签被原地改写为 {@code <attached-file>}（保留 path，去掉 name？不——只替换开头），
 *       并从后往前替换以避免 offset 位移；如果给了 imageNote（如重放历史图时的说明），
 *       会把它放在标签前并用空行分隔。</li>
 * </ul>
 *
 * <p>返回值里的 {@code text} 是给模型/引擎看的文本，{@code images}/{@code videos} 是要另行附上的二进制。
 */
export function extractTurnImages(
  text: string,
  options: ExtractTurnImagesOptions = {},
): { text: string; images: TurnImageInput[]; videos: TurnVideoInput[] } {
  if (!text.includes("<attached-image") && !text.includes("<attached-file")) return { text, images: [], videos: [] };

  const attachmentsDir = options.attachmentsDir ?? ATTACHMENTS_DIR;
  const maxCount = options.maxCount ?? TURN_IMAGE_MAX_COUNT;
  const maxBytes = options.maxBytes ?? TURN_IMAGE_MAX_BYTES;
  const maxVideoCount = options.maxVideoCount ?? TURN_VIDEO_MAX_COUNT;
  const candidates = attachmentTagCandidates(text);

  const admittedImages = candidates
    .filter((tag) => tag.kind === "image")
    .map((tag) => ({ tag, image: ownedImage(tag.path, attachmentsDir) }))
    .filter((item): item is { tag: TagCandidate; image: TurnImageInput } => item.image !== null);
  if (admittedImages.length > maxCount) {
    throw statusError(413, `Send no more than ${maxCount} images at a time`);
  }
  const aggregateBytes = admittedImages.reduce((total, item) => total + item.image.bytes, 0);
  if (aggregateBytes > maxBytes) {
    throw statusError(413, `Attached images exceed ${Math.floor(maxBytes / (1024 * 1024))} MB total`);
  }

  const videos = candidates
    .filter((tag) => tag.kind === "file")
    .map((tag) => ownedVideo(tag.path, attachmentsDir))
    .filter((video): video is TurnVideoInput => video !== null)
    .slice(0, maxVideoCount);

  let providerText = text;
  const imageTags = [...admittedImages].sort((a, b) => b.tag.start - a.tag.start);
  for (const { tag, image } of imageTags) {
    const fileTag = text.slice(tag.start, tag.end).replace(
      /^<attached-image[\t ]+path="[^"\r\n]*"/,
      () => `<attached-file path="${escapeAttribute(image.path)}"`,
    );
    const reference = options.imageNote ? `${options.imageNote}\n\n${fileTag}` : fileTag;
    providerText = providerText.slice(0, tag.start) + reference + providerText.slice(tag.end);
  }

  return { text: providerText, images: admittedImages.map((item) => item.image), videos };
}

const mediaUrlBytes = (media: readonly { mime: string; bytes: number }[]) => media.reduce((total, item) => total + chatMediaUrlBytes(item), 0);

/**
 * 从视频列表里挑出"可以原样作为 native video clip 发送"的子集。
 *
 * <p>三条约束同时满足才收：引擎支持 nativeImageInput 且配置了 nativeVideoBytes 限额；
 * 累计 clip 原始字节不超该限额；按 URL 编码后的估算体积加上本回合已有图片后不超 CHAT_IMAGE_BUDGET。
 * 同一路径只送一次（去重）。
 * 注意：名为 "clips"，但返回的是过滤后的视频数组；没被选中的视频后续仍会被抽帧（见 videoFramesWithin）。
 */
export function nativeClips(videos: readonly TurnVideoInput[], engine: Pick<ProviderAdapter["capabilities"], "nativeImageInput" | "nativeVideoBytes">,
  images: readonly TurnImageInput[] = []): TurnVideoInput[] {
  const limit = engine.nativeImageInput ? engine.nativeVideoBytes ?? 0 : 0;
  let clipBytes = 0, encoded = mediaUrlBytes(images);
  const paths = new Set<string>();
  return videos.filter((clip) => {
    const url = chatMediaUrlBytes(clip);
    if (paths.has(clip.path) || clipBytes + clip.bytes > limit || encoded + url > CHAT_IMAGE_BUDGET) return false;
    paths.add(clip.path);
    clipBytes += clip.bytes;
    encoded += url;
    return true;
  });
}

/**
 * 对"没被当成 clip 原样发送"的视频抽帧，并只保留还能塞进预算的帧。
 *
 * <p>参数语义：{@code earlier} 是本回合在调用前已有的图片数（剩余可加帧数 = 上限 - earlier）；
 * {@code sent} 是已作为 clip 发送的视频（不要重复抽）；{@code alongside} 是预算里已占用的图片。
 * 先按张数截断（videoFrameImages 内部），再按 CHAT_IMAGE_BUDGET 逐帧累加筛选。
 */
export async function videoFramesWithin(earlier: number, videos: readonly TurnVideoInput[], sent: readonly TurnVideoInput[] = [],
  alongside: readonly TurnImageInput[] = []): Promise<TurnImageInput[]> {
  const sentPaths = new Set(sent.map((clip) => clip.path));
  const frames = await videoFrameImages(videos.filter((video) => !sentPaths.has(video.path)), TURN_IMAGE_MAX_COUNT - earlier);
  let room = CHAT_IMAGE_BUDGET - mediaUrlBytes([...sent, ...alongside]);
  return frames.filter((frame) => {
    const url = chatMediaUrlBytes(frame);
    if (url > room) return false;
    room -= url;
    return true;
  });
}

/**
 * 一次性处理"突发多条消息"（burst，如用户连发几条）的全部媒体：
 * 先把所有行的视频统一做一次 clip 选择（对全部图片算预算），再逐行补抽帧并拼接图片。
 * 这样避免"前一行图片少、后一行图片多"时，clip 的选择因行而异导致同一视频重复发送或超预算。
 */
export async function turnMedia(lines: readonly { images: readonly TurnImageInput[]; videos: readonly TurnVideoInput[] }[],
  engine: Pick<ProviderAdapter["capabilities"], "nativeImageInput" | "nativeVideoBytes">): Promise<{ images: TurnImageInput[]; videos: TurnVideoInput[] }> {
  const pictures = lines.flatMap((line) => line.images);
  const videos = nativeClips(lines.flatMap((line) => line.videos), engine, pictures);
  const images: TurnImageInput[] = [], frames: TurnImageInput[] = [];
  for (const line of lines) {
    const sampled = await videoFramesWithin(pictures.length + frames.length, line.videos, videos, [...pictures, ...frames]);
    frames.push(...sampled);
    images.push(...line.images, ...sampled);
  }
  return { images, videos };
}

/**
 * 处理"steer（插话）"场景的多段文本：全部解析成功且总数/总字节不超限才返回结果，否则返回 null。
 *
 * <p>为什么是"全有或全无"：插话是注入正在运行的回合，若只注入一半会造成用户可见的图片缺失，
 * 所以失败时让调用方整体退回"排队"而不是部分生效。
 */
export function extractSteerImages(
  texts: readonly string[],
  options: ExtractTurnImagesOptions = {},
): { texts: string[]; images: TurnImageInput[] } | null {
  const maxCount = options.maxCount ?? TURN_IMAGE_MAX_COUNT;
  const maxBytes = options.maxBytes ?? TURN_IMAGE_MAX_BYTES;
  const resolved: string[] = [];
  const images: TurnImageInput[] = [];
  try {
    for (const text of texts) {
      const item = extractTurnImages(text, options);
      resolved.push(item.text);
      images.push(...item.images);
    }
  } catch {
    return null;
  }
  if (images.length > maxCount) return null;
  if (images.reduce((total, image) => total + image.bytes, 0) > maxBytes) return null;
  return { texts: resolved, images };
}

/**
 * 把历史消息里出现过的图片"重放"到当前回合（让模型在当前轮仍能看到之前发过的截图）。
 *
 * <p>策略（为什么从后往前）：回忆最近的历史图片更重要，且数量/字节/媒体预算都有限。
 * 从最后一条往最早扫描、只处理 role=user 的消息；每命中一条就消耗对应配额；
 * 一旦下一整条放不下（数量/字节/预算任一超限）就 break —— 不再尝试更早的消息（保证"最近的先保留"）。
 * 每条被重放的图片文本会带上 {@link REPLAYED_IMAGE_NOTE} 说明，防止模型误以为这是新发来的图片。
 */
export function extractReplayImages<T extends { role: "user" | "assistant"; text: string }>(
  transcript: readonly T[],
  current: readonly TurnImageInput[],
  options: ExtractTurnImagesOptions = {},
  clips: readonly TurnVideoInput[] = [],
): { transcript: T[]; images: TurnImageInput[] } {
  let maxCount = (options.maxCount ?? TURN_IMAGE_MAX_COUNT) - current.length;
  let maxBytes = (options.maxBytes ?? TURN_IMAGE_MAX_BYTES) - current.reduce((total, image) => total + image.bytes, 0);
  let room = clips.length ? CHAT_IMAGE_BUDGET - mediaUrlBytes([...clips, ...current]) : Infinity;
  const replayed = [...transcript];
  const images: TurnImageInput[] = [];
  for (let index = replayed.length - 1; index >= 0 && maxCount > 0; index -= 1) {
    const entry = replayed[index]!;
    if (entry.role !== "user") continue;
    const item = extractTurnImages(entry.text, { ...options, maxCount: Infinity, maxBytes: Infinity, imageNote: REPLAYED_IMAGE_NOTE });
    if (!item.images.length) continue;
    const bytes = item.images.reduce((total, image) => total + image.bytes, 0);
    const encoded = mediaUrlBytes(item.images);
    if (item.images.length > maxCount || bytes > maxBytes || encoded > room) break;
    replayed[index] = { ...entry, text: item.text };
    images.unshift(...item.images);
    maxCount -= item.images.length;
    maxBytes -= bytes;
    room -= encoded;
  }
  return { transcript: replayed, images };
}
