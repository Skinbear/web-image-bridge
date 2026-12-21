/**
 * Prompt polishing without any API key: the web app itself is a language model, so it is asked to
 * expand the idea into a full image description and draw that, in one message.
 */
const CREATE = (idea: string) =>
  '请把下面的创意扩写成一段具体的画面描述，并直接用它生成图片（只出图，不要先回复文字或提问）。' +
  '扩写时补全：主体的外观与动作、场景、构图与镜头、光线、材质细节、艺术风格与色彩。' +
  '保留创意里的所有明确要求，不改变主题；需要出现在画面里的文字逐字照写；不添加创意里没有的文字、品牌标识或水印。\n\n' +
  `创意：${idea}`;

const EDIT = (request: string) =>
  '请按下面的要求修改参考图，并直接输出修改后的图片（只出图，不要先回复文字或提问）。' +
  '没有提到的部分（人物长相、服装、构图、文字）保持不变；要求不够具体时，采用最自然、与原图光线和风格一致的做法。\n\n' +
  `要求：${request}`;

export function polishPrompt(prompt: string, hasReferences: boolean): string {
  return (hasReferences ? EDIT : CREATE)(prompt.trim());
}
