import test from "node:test";
import assert from "node:assert/strict";
import { memorySelection } from "../src/capabilities/memory-runtime.js";
import { searchMemories } from "../src/capabilities/memory.js";

// Held out from the fix. Each pair mentions the same object. Even an
// exceptionally high vector score must not override an impersonal question.
const pairs = [
  ["字幕", "字幕统一为简体中文", "字幕统一为什么语言", "字幕为什么有时不同步"],
  ["底色", "底色用淡蓝色", "底色应该选为什么颜色", "底色为什么影响可读性"],
  ["病历表", "病历表导出为PDF", "病历表应该转换为什么格式", "病历表为什么需要签名"],
  ["音轨", "音轨另存为WAV", "音轨另存为什么类型", "音轨为什么有杂音"],
  ["消息队列", "消息队列采用先进先出", "消息队列应设定为什么顺序", "消息队列为什么会积压"],
  ["里程", "里程用英里显示", "里程显示为什么单位", "里程为什么可以估算费用"],
  ["通知铃声", "通知铃声改用钢琴声", "通知铃声改为什么", "通知铃声为什么突然变轻了"],
  ["归档目录", "归档目录命名为旧资料", "归档目录应命名为什么", "归档目录为什么能压缩"],
  ["复核结果", "复核结果标记为已检查", "复核结果要标记为什么", "复核结果为什么要签字"],
  ["图表背景", "图表背景设置为白色", "图表背景设置为什么色调", "图表背景为什么会变黑"],
];
test("value and explanation questions sharing the same object stay distinct", () => {
  for (const [title, content, value, explanation] of pairs) {
    const item = { title, content, id: "one", kind: "preference", revision: 1 };
    for (const scores of [undefined, new Map([[item.id, 0.99]])]) {
      assert.equal(memorySelection([item], value, scores).refs[0]?.id, item.id, value);
      assert.deepEqual(memorySelection([item], explanation, scores).refs, [], explanation);
      assert.deepEqual(searchMemories([item], explanation, false, scores), [item]);
    }
  }
});
