import { createHash } from 'node:crypto';

export function readMessage(event, { botOpenId }) {
  const { sender, message } = event;
  const user = sender?.sender_id?.open_id;
  if (sender?.sender_type !== 'user' || !user || !message?.message_id || !message.chat_id) return;

  const { chat_type: chatType, message_type: type } = message;
  if (chatType !== 'p2p' && chatType !== 'group') return;
  const mentions = Array.isArray(message.mentions) ? message.mentions : [];
  const botKeys = new Set(mentions.filter((item) => botOpenId && item?.id?.open_id === botOpenId).map((item) => item.key));
  if (chatType === 'group' && botKeys.size === 0) return;

  let text;
  if (type === 'text') {
    try {
      const content = JSON.parse(message.content);
      if (typeof content?.text !== 'string') return;
      text = content.text.replace(/@_user_\d+/g, (key) => botKeys.has(key) ? '' : key).trim();
    } catch {
      return;
    }
  }
  const tenant = sender.tenant_key ?? event.tenant_key ?? '';
  return {
    user,
    messageId: message.message_id,
    jobId: JSON.stringify([tenant, message.message_id]),
    scope: JSON.stringify([tenant, message.chat_id, user]),
    text,
  };
}

export async function lookupBotOpenId(client) {
  const result = await client.request({ method: 'GET', url: '/open-apis/bot/v3/info', timeout: 10000 });
  if (result?.code !== 0 || !result.bot?.open_id) throw new Error('无法获取机器人 open_id。');
  return result.bot.open_id;
}

export function createReplySender(client) {
  return async (job, text, part) => {
    const uuid = createHash('sha256').update(JSON.stringify([job.job_id, part])).digest('hex').slice(0, 48);
    const result = await client.request({
      method: 'POST',
      url: `/open-apis/im/v1/messages/${encodeURIComponent(job.message_id)}/reply`,
      timeout: 10000,
      data: { msg_type: 'text', content: JSON.stringify({ text }), uuid },
    });
    if (result?.code !== 0) {
      throw Object.assign(new Error('飞书回复请求失败。'), { code: result?.code });
    }
  };
}

export function splitReply(text) {
  const maxBytes = 6000;
  const parts = [];
  let part = '';
  let bytes = 0;
  for (const character of text) {
    const length = Buffer.byteLength(character);
    if (bytes + length > maxBytes) {
      parts.push(part);
      if (parts.length === 7) {
        parts.push('回复过长，后续内容已省略。可以请 Agent 分段继续。');
        return parts;
      }
      part = '';
      bytes = 0;
    }
    part += character;
    bytes += length;
  }
  if (part) parts.push(part);
  return parts;
}
