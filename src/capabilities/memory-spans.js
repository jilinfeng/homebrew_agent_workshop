// Each eligible source is already a single, screened statement. Use its S/M
// reference as the address. No offsets or regenerated text from the model.
export function statement(text) {
  return text
    .normalize("NFKC")
    .trim()
    .replace(/[。.!！]$/u, "")
    .replace(/^(?:请记住,? *)?(?:以后|今后|长期)?,? */u, "");
}

const clause =
  /^(工作日|周末|线上|线下|国内|国际|室内|室外|本地|云端)?([\p{Script=Han}]{2,16}?)(必须|务必|一定要|一定得|只能|只允许|优先|首选|尽可能|尽量|最好|默认|偏好|需要|应当)([\p{Script=Han}]{2,32})$/u;
const verb =
  /^(标明|标注|标出|注明|记录|写明|写上|列出|列明|填写|填上|附带|附有|附上|包含|提供|配备|配有|配上|装有|带有|采用|使用|选用|选择|保留|保存|保持|维持|放在|摆在|佩戴|加盖|盖|戴|有|用|吃)(.{2,})$/u;

export function locateParts(text) {
  const parts = clause.exec(statement(text));
  if (!parts) return;
  const [, scope = "", name, modal, predicate] = parts;
  const split = verb.exec(predicate);
  return [scope, name, modal, split?.[1] ?? "", split?.[2] ?? predicate];
}

// Whole terms only. A shared family never proves that the actions match.
const families = [
  ["书桌", "写字台"],
  ["照相机", "相机"],
  ["雨具", "挡雨用具"],
  ["名片", "名刺"],
  ["月报", "月度报告"],
  ["周报", "周度报告"],
  ["年报", "年度报告"],
  ["出勤表", "考勤单", "考勤表"],
  ["发言稿", "讲话文稿"],
  ["复印件", "影印本"],
  ["晚餐", "晚饭"],
  ["早餐", "早饭"],
  ["午餐", "午饭"],
  ["购物单", "购物清单"],
];
const aliases = new Map(families.flatMap((group) => group.map((name) => [name, group])));
export const spanNames = (name) => aliases.get(name) ?? [name];

// Direction is from the old subject to the proposed one. These relations
// may prevent a write, never authorize one. No substring-based synonymy.
const parents = new Map([
  ["羊毛衫", "毛衣"],
  ["球鞋", "运动鞋"],
  ["水杯", "饮水器皿"],
  ["书桌", "桌子"],
  ["设计图", "制图成果"],
  ["轿车", "汽车"],
  ["双肩包", "背包"],
  ["保温杯", "水杯"],
  ["折叠伞", "雨伞"],
]);
const related = [
  ["摘要", "提纲"],
  ["购物单", "采购清单"],
  ["表单", "名单"],
  ["背囊", "双肩包"],
  ["图纸", "工程绘图"],
  ["课表", "课程安排"],
  ["通知", "公告"],
  ["骑车", "骑行"],
  ["安全帽", "头盔"],
  ["公章", "单位印鉴"],
  ["职务", "职称"],
  ["姓名", "姓氏"],
  ["原件", "复印件"],
];

export function termRelation(old, next) {
  const a = spanNames(old)[0],
    b = spanNames(next)[0];
  if (a === b) return "equivalent";
  if (parents.get(a) === b) return "broader";
  if (parents.get(b) === a) return "narrower";
  if (a.includes(b) || b.includes(a) || related.some((group) => group.includes(a) && group.includes(b)))
    return "related";
  return "unknown";
}
