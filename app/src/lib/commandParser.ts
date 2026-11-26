/*!
 * CloudSweeper · 点云清道夫 — 2026 Qoder 高校创造力大赛参赛作品
 * © 2026 CloudSweeper. All rights reserved.
 * 本代码包含本项目特有的算法逻辑，未经作者书面授权，禁止用于任何比赛、商业产品或参赛作品抄袭。
 * Build mark: CS-2026-QODER-ORIGINAL-V1
 */
export type CommandAction =
  | { kind: "clean"; keys: string[]; label: string; detail: string }
  | { kind: "locate"; keys: string[]; label: string; detail: string }
  | { kind: "keep"; keys: string[]; label: string; detail: string }
  | { kind: "cleanAll"; label: string; detail: string }
  | { kind: "keepMain"; label: string; detail: string }
  | { kind: "height"; above: boolean; meters: number; label: string; detail: string }
  | { kind: "undo"; label: string; detail: string }
  | { kind: "reset"; label: string; detail: string }
  | { kind: "rescan"; label: string; detail: string }
  | { kind: "unknown"; label: string; detail: string };

export interface CommandPlan {
  action: CommandAction;
  label: string;
  detail: string;
  indices: Uint32Array | null;
  count: number;
  currentAlive: number;
  canExecute: boolean;
  warning?: string;
}

export interface CommandResult {
  label: string;
  count: number;
}

const KEY_LABEL: Record<string, string> = {
  flyer: "稀疏离群点",
  layer: "离地异常层",
  mixed: "复合证据",
  "floor-0": "高度层（HAG）1",
  "floor-1": "高度层（HAG）2",
  "floor-2": "高度层（HAG）3",
};

const CN_DIGIT: Record<string, number> = {
  零: 0,
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
  十: 10,
};

function normalize(input: string): string {
  return input
    .replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/[．。]/g, ".")
    .replace(/[，,、；;]/g, " ")
    .replace(/[ｍＭ]/g, "m")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function toNumber(raw: string): number | null {
  if (/^\d+(?:\.\d+)?$/.test(raw)) return Number(raw);
  if (raw.length === 1) return CN_DIGIT[raw] ?? null;
  if (raw.startsWith("十")) return 10 + (CN_DIGIT[raw[1]] ?? 0);
  if (raw.endsWith("十")) return (CN_DIGIT[raw[0]] ?? 0) * 10;
  const at = raw.indexOf("十");
  if (at > 0) return (CN_DIGIT[raw[at - 1]] ?? 0) * 10 + (CN_DIGIT[raw[at + 1]] ?? 0);
  return null;
}

function unknown(detail: string): CommandAction {
  return { kind: "unknown", label: "没听懂这条指令", detail };
}

function labelFor(keys: string[]): string {
  return keys.map((k) => KEY_LABEL[k] ?? k).join("、");
}

function includesAny(text: string, pattern: RegExp): boolean {
  return pattern.test(text);
}

export function parseCommand(input: string): CommandAction {
  const text = normalize(input);
  if (!text) return unknown("先输入一句指令，例如：清理顶部结构。");

  if (/(撤销|撤回|回到上一步|上一步)/.test(text)) {
    return { kind: "undo", label: "撤销上一步", detail: "恢复最近一次删除或恢复操作。" };
  }
  if (/(还原全部|全部还原|恢复全部|重置|全部重置)/.test(text)) {
    return { kind: "reset", label: "还原全部已删除点", detail: "把所有被清理的点恢复为可见。" };
  }
  if (/(重新初筛|再初筛|继续初筛|继续找|继续识别|再识别|再找|再扫|第二轮|再来一次)/.test(text)) {
    return {
      kind: "rescan",
      label: "基于剩余点重新初筛",
      detail: "只对当前还保留且尚未归类的点重跑 ROR / EMS 证据初筛，生成新一轮候选；已删除点不会被恢复。",
    };
  }

  const wantsClean = /(删|清|去掉|移除|清除|干掉|处理|去除|拿掉|不要)/.test(text);
  const wantsLocate = /(定位|看看|查看|显示|高亮|预览|标出|找到)/.test(text);
  const wantsKeep = /(只保留|仅保留|保留|留下|只要|剩下)/.test(text);

  const keys: string[] = [];
  if (/(飞点|稀疏|孤立|噪点|噪声|离群|散点|漂浮|毛刺|零星)/.test(text)) {
    keys.push("flyer");
  }
  if (/(离地异常层|离地异常|异常层|局部异常层|悬空层)/.test(text)) {
    keys.push("layer");
  }
  if (/(复合证据|双证据|双重证据|双重异常)/.test(text)) {
    keys.push("mixed");
  }
  if (/(第一层|一层|首层|1\s*层|高度层\s*[1一]|第[一1]\s*高度层)/.test(text)) {
    keys.push("floor-0");
  }
  if (/(第二层|二层|2\s*层|高度层\s*[2二]|第[二2]\s*高度层)/.test(text)) {
    keys.push("floor-1");
  }
  if (/(第三层|三层|3\s*层|高度层\s*[3三]|第[三3]\s*高度层)/.test(text)) {
    keys.push("floor-2");
  }

  // Refuse commands that would delete the whole cloud or the floor.
  const wholeCloud =
    /(全部|所有|整片|整个)/.test(text) &&
    wantsClean &&
    !keys.length &&
    !/(候选|建议|噪声|噪点|飞点|顶部|场外|团块|主体)/.test(text) &&
    /(点|点云|数据|扫描|云)/.test(text);
  if (wholeCloud) {
    return unknown("这条指令会删除全部点，已拦截。请说清楚要删哪一类，或用“只保留主体”。");
  }
  if (
    /(地面|地板)/.test(text) &&
    wantsClean &&
    !/(以上|高于|低于|以下|地下|小团块|杂物|设备|团块)/.test(text)
  ) {
    return unknown("“删除地面”容易误删主体，已拦截。可以改用“删掉地下 0.2 米以下的点”。");
  }

  const numberPattern = "([0-9]+(?:\\.[0-9]+)?|[一二三四五六七八九十两]+)";
  const above =
    text.match(new RegExp(`(?:高于|超过|大于|以上|不低于|至少|>=?|超出|离地)\\s*(?:地面|地板)?\\s*${numberPattern}\\s*(?:米|m)`)) ??
    text.match(new RegExp(`${numberPattern}\\s*(?:米|m)\\s*(?:以上|及以上|以上的)`));
  if (above) {
    const meters = toNumber(above[1]);
    if (meters !== null && meters >= 0.05 && meters <= 200) {
      if (wantsClean || text.length < 12) {
        return {
          kind: "height",
          above: true,
          meters,
          label: `删除高于地面 ${meters} 米的点`,
          detail: "按 WASM 逐点 HAG（离地高度）判定，只处理还保留的点。可以先在三维视图里定位预览。",
        };
      }
    }
  }

  const below =
    text.match(new RegExp(`(?:低于|小于|地下|地面以下|低于地面)\\s*${numberPattern}\\s*(?:米|m)`)) ??
    text.match(new RegExp(`${numberPattern}\\s*(?:米|m)\\s*(?:以下|及以下|以下的)`));
  if (below) {
    const meters = toNumber(below[1]);
    if (meters !== null && meters > 0.01 && meters <= 200) {
      return {
        kind: "height",
        above: false,
        meters,
        label: `删除低于地面 ${meters} 米的点`,
        detail: "按 WASM 逐点 HAG 判定，适合清除地面以下的拖尾、镜面反射或地下噪声；只处理还保留的点。",
      };
    }
  }

  if (/(地下|地面以下)/.test(text) && wantsClean) {
    return {
      kind: "height",
      above: false,
      meters: 0.05,
      label: "删除地面以下的点",
      detail: "按 WASM 逐点 HAG 从地面以下 5 厘米起算，适合清理地下拖尾和反射点；可以先定位预览。",
    };
  }

  const trajectory = /(连续|轨迹|路线|走动|拖尾|拉丝|长条|线状|成片|人形|人影|人为)/.test(text);
  const explicitClass =
    /(离地异常层|异常层|飞点|稀疏|孤立|复合证据|双证据|地坪|高度层|第[一二三1-3]层|高于|低于|主体|米|m)/.test(text);
  if (trajectory && !explicitClass) {
    return unknown(
      "这句话像是在描述“连续 / 轨迹状”的噪点，当前候选只有稀疏离群、离地异常层、复合证据和 HAG 高度层，没有轨迹类，所以不会猜测删除。可以先用“手动裁剪”框选这一段；或换成“删掉稀疏飞点 / 删掉高于地面 4 米”等支持的说法。",
    );
  }

  if (keys.length && !wantsClean && !wantsLocate && !wantsKeep) {
    return {
      kind: "locate",
      keys,
      label: `先定位${labelFor(keys)}`,
      detail: "这句话更像在描述噪点位置或形态。先只做三维高亮，不删除任何点；确认范围后再执行清理。",
    };
  }

  if (wantsKeep && !keys.length && /(主体|场地|中间|中央|室内|建筑|主要结构|场地主体|扫描主体)/.test(text)) {
    return {
      kind: "keepMain",
      label: "保留主体，清理全部候选",
      detail: "删除 ROR 稀疏离群、EMS 离地异常和复合证据候选；HAG 高度层候选与未归类点不会被删除。大比例操作会二次确认。",
    };
  }

  if (wantsKeep && keys.length) {
    return {
      kind: "keep",
      keys,
      label: `只保留${labelFor(keys)}，清理其他候选`,
      detail: `保留${labelFor(keys)}，删除其他已识别候选；未归类的点不受影响。`,
    };
  }

  if (keys.length && (wantsClean || wantsLocate || text.length <= 10)) {
    const label = labelFor(keys);
    if (wantsLocate && !wantsClean) {
      return {
        kind: "locate",
        keys,
        label: `定位${label}`,
        detail: "只做三维高亮，不删除任何点。",
      };
    }
    const human = /(人|行人|工作人员|车辆|汽车)/.test(text);
    return {
      kind: "clean",
      keys,
      label: `清理${label}`,
      detail:
        `删除当前还保留的${label}。` +
        (human ? " 规则只能定位地面附近的小型团块，无法保证识别为人或车，请先定位确认。" : ""),
    };
  }

  if (wantsClean && /(全部|所有|这些|候选|建议|ai|人工智能)/.test(text)) {
    return {
      kind: "cleanAll",
      label: "清理全部候选",
      detail: "删除当前所有还保留的 ROR / EMS 候选；HAG 高度层会保留，已删除点不会重复处理，大比例操作会二次确认。",
    };
  }

  if (wantsClean && !/(高度|米|m)/.test(text) && text.length <= 8) {
    return {
      kind: "unknown",
      label: "暂不支持该指令",
      detail:
        "请使用内置类别或高度指令，例如：清理稀疏离群点 / 清理离地异常层 / 清理高度层 1 / 删掉高于地面 4 米 / 只保留主体 / 重新初筛。",
    };
  }

  if (includesAny(text, /(清理|识别|分析|看看|扫描)/)) {
    return unknown("可以说得更具体一些，例如：清理稀疏离群点、清理离地异常层、清理高度层 1、删掉高于地面 4 米、只保留主体、重新初筛。");
  }

  return unknown("可以试试：清理稀疏离群点 / 清理离地异常层 / 清理高度层 1 / 删掉高于地面 4 米 / 只保留主体 / 重新初筛。");
}